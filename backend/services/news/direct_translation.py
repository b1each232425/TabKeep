"""复用桌面端的百度或火山翻译配置，供未配置大模型时翻译资讯。"""

import hashlib
import hmac
import json
import os
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx

from services import storage

BAIDU_ENDPOINT = "https://fanyi-api.baidu.com/api/trans/vip/translate"
VOLCENGINE_HOST = "translate.volcengineapi.com"
VOLCENGINE_VERSION = "2020-06-01"
MAX_TRANSLATION_CHUNK_BYTES = 4500


@dataclass(frozen=True)
class DirectTranslationConfig:
    provider: str
    baidu_app_id: str = ""
    baidu_secret: str = ""
    volcengine_access_key: str = ""
    volcengine_secret_key: str = ""
    volcengine_region: str = "cn-north-1"


def _config_path() -> Path:
    configured_path = os.getenv("TABKEEP_TRANSLATION_CONFIG", "").strip()
    if configured_path:
        return Path(configured_path).expanduser()
    app_local_data = os.getenv("TABKEEP_APP_LOCAL_DATA_DIR", "").strip()
    if app_local_data:
        return Path(app_local_data).expanduser() / "translate-provider-config.json"
    # 安装版数据位于 app-local-data/backend/data；开发模式可由 Tauri 显式提供路径。
    return storage.DATA_DIR.parent.parent / "translate-provider-config.json"


def load_config() -> DirectTranslationConfig | None:
    """读取已有桌面翻译设置，不返回配置文件内容或密钥到接口/日志。"""
    try:
        payload = json.loads(_config_path().read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(payload, dict):
        return None
    if payload.get("credential"):
        from services.config_vault import target, vault
        try:
            blob = vault._read_blob(target("translation", payload["credential"]))
            if not blob:
                return None
            secrets = json.loads(blob)
            if not isinstance(secrets, dict):
                return None
            for key in ("baiduAppId", "baiduSecret", "volcengineAccessKey", "volcengineSecretKey"):
                payload[key] = secrets.get(key)
        except (OSError, ValueError, TypeError, RuntimeError):
            return None
    provider = str(payload.get("provider") or "").strip().lower()
    if provider == "baidu":
        config = DirectTranslationConfig(
            provider=provider,
            baidu_app_id=str(payload.get("baiduAppId") or "").strip(),
            baidu_secret=str(payload.get("baiduSecret") or "").strip(),
        )
        return config if config.baidu_app_id and config.baidu_secret else None
    if provider == "volcengine":
        config = DirectTranslationConfig(
            provider=provider,
            volcengine_access_key=str(payload.get("volcengineAccessKey") or "").strip(),
            volcengine_secret_key=str(payload.get("volcengineSecretKey") or "").strip(),
            volcengine_region=str(payload.get("volcengineRegion") or "cn-north-1").strip(),
        )
        return (
            config
            if config.volcengine_access_key and config.volcengine_secret_key and config.volcengine_region
            else None
        )
    return None


def _text_chunks(text: str) -> list[str]:
    if not text:
        return []
    chunks: list[str] = []
    current: list[str] = []
    current_bytes = 0
    for character in text:
        character_bytes = len(character.encode("utf-8"))
        if current and current_bytes + character_bytes > MAX_TRANSLATION_CHUNK_BYTES:
            chunks.append("".join(current))
            current = []
            current_bytes = 0
        current.append(character)
        current_bytes += character_bytes
    if current:
        chunks.append("".join(current))
    return chunks


async def _translate_baidu(client: httpx.AsyncClient, config: DirectTranslationConfig, text: str) -> str:
    salt = str(int(time.time() * 1000))
    signature_input = f"{config.baidu_app_id}{text}{salt}{config.baidu_secret}"
    sign = hashlib.md5(signature_input.encode("utf-8")).hexdigest()
    response = await client.post(
        BAIDU_ENDPOINT,
        data={
            "q": text,
            "from": "auto",
            "to": "zh",
            "appid": config.baidu_app_id,
            "salt": salt,
            "sign": sign,
        },
    )
    response.raise_for_status()
    payload: Any = response.json()
    if not isinstance(payload, dict):
        raise ValueError("百度翻译响应格式无效")
    if payload.get("error_code"):
        raise ValueError(f"百度翻译服务错误：{payload.get('error_code')}")
    translations = payload.get("trans_result")
    if not isinstance(translations, list):
        raise ValueError("百度翻译没有返回译文")
    translated = "\n".join(
        str(item.get("dst") or "") for item in translations if isinstance(item, dict)
    ).strip()
    if not translated:
        raise ValueError("百度翻译没有返回译文")
    return translated


def _hmac_sha256(key: bytes, value: bytes) -> bytes:
    return hmac.new(key, value, hashlib.sha256).digest()


def _volcengine_signing_key(secret: str, date: str, region: str) -> bytes:
    key_date = _hmac_sha256(secret.encode("utf-8"), date.encode("ascii"))
    key_region = _hmac_sha256(key_date, region.encode("utf-8"))
    key_service = _hmac_sha256(key_region, b"translate")
    return _hmac_sha256(key_service, b"request")


async def _translate_volcengine(
    client: httpx.AsyncClient, config: DirectTranslationConfig, text: str
) -> str:
    body_text = json.dumps(
        {"TargetLanguage": "zh", "TextList": [text]},
        ensure_ascii=False,
        separators=(",", ":"),
    )
    body_hash = hashlib.sha256(body_text.encode("utf-8")).hexdigest()
    x_date = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    date = x_date[:8]
    signed_headers = "content-type;host;x-content-sha256;x-date"
    canonical_query = f"Action=TranslateText&Version={VOLCENGINE_VERSION}"
    canonical_headers = (
        "content-type:application/json\n"
        f"host:{VOLCENGINE_HOST}\n"
        f"x-content-sha256:{body_hash}\n"
        f"x-date:{x_date}\n"
    )
    canonical_request = (
        f"POST\n/\n{canonical_query}\n{canonical_headers}\n{signed_headers}\n{body_hash}"
    )
    hashed_request = hashlib.sha256(canonical_request.encode("utf-8")).hexdigest()
    credential_scope = f"{date}/{config.volcengine_region}/translate/request"
    string_to_sign = f"HMAC-SHA256\n{x_date}\n{credential_scope}\n{hashed_request}"
    signing_key = _volcengine_signing_key(config.volcengine_secret_key, date, config.volcengine_region)
    signature = _hmac_sha256(signing_key, string_to_sign.encode("utf-8")).hex()
    authorization = (
        f"HMAC-SHA256 Credential={config.volcengine_access_key}/{credential_scope}, "
        f"SignedHeaders={signed_headers}, Signature={signature}"
    )
    response = await client.post(
        f"https://{VOLCENGINE_HOST}/?{canonical_query}",
        content=body_text.encode("utf-8"),
        headers={
            "Authorization": authorization,
            "Content-Type": "application/json",
            "Host": VOLCENGINE_HOST,
            "X-Content-Sha256": body_hash,
            "X-Date": x_date,
        },
    )
    response.raise_for_status()
    payload: Any = response.json()
    if not isinstance(payload, dict):
        raise ValueError("火山翻译响应格式无效")
    metadata = payload.get("ResponseMetadata")
    if isinstance(metadata, dict) and metadata.get("Error"):
        error = metadata["Error"]
        code = error.get("Code") if isinstance(error, dict) else "provider_error"
        raise ValueError(f"火山翻译服务错误：{code}")
    values = payload.get("TranslationList")
    translated = "\n".join(
        str(item.get("Translation") or "") for item in values if isinstance(item, dict)
    ).strip() if isinstance(values, list) else ""
    if not translated:
        raise ValueError("火山翻译没有返回译文")
    return translated


async def translate_to_simplified_chinese(
    text: str, config: DirectTranslationConfig
) -> str:
    """调用已配置的直接翻译服务，按请求字节限制拆分长文本。"""
    chunks = _text_chunks(text)
    if not chunks:
        return ""
    translated_chunks: list[str] = []
    async with httpx.AsyncClient(timeout=httpx.Timeout(15.0)) as client:
        for chunk in chunks:
            if config.provider == "baidu":
                translated_chunks.append(await _translate_baidu(client, config, chunk))
            elif config.provider == "volcengine":
                translated_chunks.append(await _translate_volcengine(client, config, chunk))
            else:
                raise ValueError("当前没有可用的直接翻译服务")
    return "".join(translated_chunks)
