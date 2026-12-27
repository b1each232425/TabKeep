"""Civitai 收藏模型导入与公开模型版本读取。"""

from datetime import datetime, timezone
from typing import TypedDict

import httpx

from services.news.feed_retry import retry_read

API_BASE_URL = "https://civitai.com/api/v1"
REQUEST_TIMEOUT_SECONDS = 20.0
PAGE_SIZE = 100
MAX_FAVORITES = 2000
MAX_MODEL_IDS = 100
MAX_MODEL_DESCRIPTION_LENGTH = 500


class FavoriteModel(TypedDict):
    id: int
    name: str
    type: str
    creator: str | None
    description: str | None
    url: str
    previewImage: str | None
    latestVersionId: int | None
    latestPublishedAt: str | None
    isAvailable: bool


class Model(TypedDict):
    id: int
    name: str
    type: str
    creator: str | None
    description: str | None
    url: str
    previewImage: str | None
    isAvailable: bool
    modelVersions: list[dict[str, object]]


class CivitaiError(RuntimeError):
    """不包含 API Key 的 Civitai 请求错误。"""

    def __init__(self, message: str, status_code: int = 502) -> None:
        super().__init__(message)
        self.status_code = status_code


def _as_dict(value: object) -> dict[str, object]:
    if isinstance(value, dict):
        return value
    return {}


def _clean_token(token: str) -> str:
    clean_token = token.strip()
    if not clean_token:
        raise CivitaiError("请输入 Civitai API Key。", 422)
    if len(clean_token) > 500 or any(character.isspace() for character in clean_token):
        raise CivitaiError("Civitai API Key 格式无效。", 422)
    return clean_token


async def _request_json(
    client: httpx.AsyncClient,
    path: str,
    headers: dict[str, str] | None = None,
    params: dict[str, str | int | bool] | None = None,
) -> dict[str, object]:
    try:
        response = await retry_read(lambda: client.get(f"{API_BASE_URL}{path}", headers=headers, params=params))
    except httpx.TimeoutException as error:
        raise CivitaiError("连接 Civitai 超时，请稍后重试。", 504) from error
    except httpx.HTTPError as error:
        raise CivitaiError("暂时无法连接 Civitai，请检查网络后重试。", 502) from error

    if response.status_code == 401:
        raise CivitaiError("Civitai API Key 无效或已失效，请检查后重试。", 401)
    if response.status_code == 403:
        raise CivitaiError("Civitai 拒绝了请求，请检查账号权限后重试。", 403)
    if response.status_code == 429:
        raise CivitaiError("Civitai API 暂时限流，请稍后重试。", 429)
    if response.status_code == 404:
        raise CivitaiError("Civitai 上找不到这个模型，可能已下架。", 404)
    if response.is_error:
        raise CivitaiError(f"Civitai API 返回 HTTP {response.status_code}。", 502)

    try:
        payload = response.json()
    except ValueError as error:
        raise CivitaiError("Civitai 返回了无法识别的响应。", 502) from error
    if not isinstance(payload, dict):
        raise CivitaiError("Civitai 返回了无法识别的响应。", 502)
    return payload


def _model_from_payload(value: object) -> Model | None:
    raw_model = _as_dict(value)
    try:
        model_id = int(raw_model.get("id") or 0)
    except (TypeError, ValueError):
        return None
    name = str(raw_model.get("name") or "").strip()
    if model_id <= 0 or not name:
        return None

    description = str(raw_model.get("description") or "").strip() or None
    if description and len(description) > MAX_MODEL_DESCRIPTION_LENGTH:
        description = f"{description[:MAX_MODEL_DESCRIPTION_LENGTH].rstrip()}…"

    creator_value = _as_dict(raw_model.get("creator")).get("username")
    creator = (str(creator_value).strip() or None) if creator_value is not None else None
    versions_value = raw_model.get("modelVersions")
    versions = [
        _as_dict(version)
        for version in versions_value
        if isinstance(version, dict)
    ] if isinstance(versions_value, list) else []

    preview_image: str | None = None
    for version in versions:
        images_value = version.get("images")
        if not isinstance(images_value, list):
            continue
        for image_value in images_value:
            image_url = _as_dict(image_value).get("url")
            if isinstance(image_url, str) and image_url.strip():
                preview_image = image_url.strip()
                break
        if preview_image:
            break

    return {
        "id": model_id,
        "name": name,
        "type": str(raw_model.get("type") or "Model"),
        "creator": creator,
        "description": description,
        "url": f"https://civitai.com/models/{model_id}",
        "previewImage": preview_image,
        "isAvailable": not bool(raw_model.get("mode")),
        "modelVersions": versions,
    }


def _favorite_model(model: Model) -> FavoriteModel:
    latest_published_at, latest_version_id = latest_version_mark(model)

    return {
        "id": model["id"],
        "name": model["name"],
        "type": model["type"],
        "creator": model["creator"],
        "description": model["description"],
        "url": model["url"],
        "previewImage": model["previewImage"],
        "latestVersionId": latest_version_id,
        "latestPublishedAt": latest_published_at,
        "isAvailable": model["isAvailable"],
    }


def version_mark(version: dict[str, object]) -> tuple[str | None, int | None]:
    """规范化版本的发布日期和 ID，供排序及增量检查使用。"""
    published_value = version.get("publishedAt") or version.get("createdAt")
    published_at = str(published_value).strip() if published_value else None
    try:
        version_id = int(version.get("id") or 0) or None
    except (TypeError, ValueError):
        version_id = None
    return published_at, version_id


def version_sort_key(version: dict[str, object]) -> tuple[float, int]:
    """按 UTC 发布时间排序；发布日期相同时用版本 ID 稳定排序。"""
    published_at, version_id = version_mark(version)
    timestamp = 0.0
    if published_at:
        try:
            parsed = datetime.fromisoformat(published_at.replace("Z", "+00:00"))
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            timestamp = parsed.astimezone(timezone.utc).timestamp()
        except ValueError:
            timestamp = 0.0
    return timestamp, version_id or 0


def is_public_version(version: dict[str, object]) -> bool:
    """只将已发布且公开可见的版本加入资讯流。"""
    status = str(version.get("status") or "published").casefold()
    availability = str(version.get("availability") or "public").casefold()
    return status == "published" and availability == "public"


def latest_version_mark(model: Model) -> tuple[str | None, int | None]:
    """读取模型当前最新的已发布版本游标。"""
    published_versions = [version for version in model["modelVersions"] if is_public_version(version)]
    if not published_versions:
        return None, None
    latest = max(published_versions, key=version_sort_key)
    return version_mark(latest)


async def list_favorite_models(token: str) -> tuple[str, list[FavoriteModel], bool]:
    """验证临时 API Key，并分页读取当前账号收藏的公开模型。"""
    clean_token = _clean_token(token)
    headers = {"Authorization": f"Bearer {clean_token}", "Accept": "application/json"}
    favorites: list[FavoriteModel] = []
    seen_ids: set[int] = set()
    cursor: str | None = None
    seen_cursors: set[str] = set()
    username = ""
    truncated = False

    async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT_SECONDS, follow_redirects=False) as client:
        account = await _request_json(client, "/me", headers=headers)
        username = str(account.get("username") or account.get("name") or "").strip()

        while True:
            params: dict[str, str | int | bool] = {"limit": PAGE_SIZE, "favorites": True}
            if cursor:
                params["cursor"] = cursor
            payload = await _request_json(client, "/models", headers=headers, params=params)
            items = payload.get("items")
            if not isinstance(items, list):
                raise CivitaiError("Civitai 没有返回收藏模型列表。", 502)
            for value in items:
                model = _model_from_payload(value)
                if model is None or model["id"] in seen_ids:
                    continue
                favorites.append(_favorite_model(model))
                seen_ids.add(model["id"])
                if len(favorites) >= MAX_FAVORITES:
                    break

            metadata = _as_dict(payload.get("metadata"))
            next_cursor = metadata.get("nextCursor")
            if len(favorites) >= MAX_FAVORITES:
                truncated = bool(next_cursor)
                break
            if not isinstance(next_cursor, str) or not next_cursor:
                break
            if next_cursor in seen_cursors:
                raise CivitaiError("Civitai 收藏列表分页没有继续，请稍后重试。", 502)
            seen_cursors.add(next_cursor)
            cursor = next_cursor

    return username, favorites, truncated


async def get_models_by_ids(model_ids: list[int]) -> list[Model]:
    """批量获取模型详情和公开版本，不需要保存或发送用户 API Key。"""
    if not model_ids:
        return []
    if len(model_ids) > MAX_MODEL_IDS or any(model_id <= 0 for model_id in model_ids):
        raise CivitaiError("模型列表格式无效。", 422)

    async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT_SECONDS, follow_redirects=False) as client:
        payload = await _request_json(
            client,
            "/models",
            params={"ids": ",".join(str(model_id) for model_id in model_ids), "limit": len(model_ids)},
        )

    items = payload.get("items")
    if not isinstance(items, list):
        raise CivitaiError("Civitai 没有返回模型详情。", 502)
    models = [model for value in items if (model := _model_from_payload(value)) is not None]
    return models


async def get_model(model_id: int) -> Model:
    """读取单个公开模型及其版本列表。"""
    if model_id <= 0:
        raise CivitaiError("模型 ID 无效。", 422)
    async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT_SECONDS, follow_redirects=False) as client:
        payload = await _request_json(client, f"/models/{model_id}")
    model = _model_from_payload(payload)
    if model is None:
        raise CivitaiError("Civitai 返回的模型详情不完整。", 502)
    return model
