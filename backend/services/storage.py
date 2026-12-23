"""
全局配置 + 内存状态的中心。

按职能:
  1. 路径常量
  2. 内存状态 + 文件锁
  3. 初始化 init():从 data/config.json 读
  4. 私有 _persist():把内存状态写回 config.json
  5. getter:get_model_config / get_tab_categories / get_note_adapter / get_api_token
  6. sync_config():合并式同步,只覆盖前端实际传的字段

并发:用 threading.Lock 保护 _state 读写;uvicorn 单进程下也够用。
"""
import json
import os
import threading
import secrets
from pathlib import Path

from logger import logger
from services import config_vault
from schemas.knowledge import DEFAULT_EMBEDDING_BASE_URL
from schemas.config import ModelConfig, NoteAdapterConfig, SyncConfigRequest, TabCategory
from schemas.knowledge import KnowledgeConfig
from schemas.summary import SummaryTemplateOptions
from schemas.collection import CollectionSettings

# ─────────────────────────────────────────────────────────────
# 路径常量
# ─────────────────────────────────────────────────────────────
def resolve_data_dir() -> Path:
    configured = os.getenv("TABKEEP_DATA_DIR", "").strip()
    if configured:
        return Path(configured).expanduser()
    return Path(__file__).parent.parent / "data"


DATA_DIR = resolve_data_dir()
CONFIG_FILE = DATA_DIR / "config.json"


# ─────────────────────────────────────────────────────────────
# 模块级内存状态(单例)
# ─────────────────────────────────────────────────────────────
_lock = threading.Lock()
_state: dict = {
    "modelConfig": None,
    "tabCategories": [],
    "noteAdapter": None,
    "knowledgeConfig": None,
    "summaryTemplate": None,
    "apiToken": None,
    "newsSearchPreferences": {
        "tieba": False,
        "zhihu": False,
        "weibo": False,
        "douyin": False,
        "bilibili": False,
        "kuaishou": False,
    },
}


# ─────────────────────────────────────────────────────────────
# 启动初始化
# ─────────────────────────────────────────────────────────────
def init() -> None:
    """
    启动时调用:确保 data/ 目录存在,然后尝试从 config.json 恢复状态。

    - 文件不存在 → 交由 bootstrap_local_service 初始化
    - 配置或凭据读取失败时保留原文件并中止初始化
    """
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    if not CONFIG_FILE.exists():
        return
    try:
        with CONFIG_FILE.open("r", encoding="utf-8") as f:
            data = json.load(f)
        migrate = config_vault.restore(data)
        _state["legacyEmbeddingKey"] = data.get("legacyEmbeddingKey")
        _state["credentials"] = data.get("credentials", {})
        _state["modelConfig"] = data.get("modelConfig")
        _state["tabCategories"] = data.get("tabCategories", [])
        _state["noteAdapter"] = data.get("noteAdapter")
        _state["knowledgeConfig"] = data.get("knowledgeConfig")
        knowledge = _state["knowledgeConfig"]
        if knowledge:
            emb = knowledge.get("embedding") or {}
            if not emb.get("customEndpoint") and (emb.get("baseURL") or DEFAULT_EMBEDDING_BASE_URL).rstrip("/") != DEFAULT_EMBEDDING_BASE_URL:
                # 旧供应商的密钥和资料都不能自动发送到新地址。
                if emb.get("apiKey"):
                    _state["legacyEmbeddingKey"] = emb["apiKey"]
                emb.update(enabled=False, apiKey="")
                migrate = True
            _state["knowledgeConfig"] = KnowledgeConfig(**knowledge).model_dump()
        _state["summaryTemplate"] = data.get("summaryTemplate")
        _state["collection"] = data.get("collection")
        _state["siyuanCollection"] = data.get("siyuanCollection")
        _state["apiToken"] = data.get("apiToken")
        _state["pairedBrowsers"] = data.get("pairedBrowsers", {})
        preferences = data.get("newsSearchPreferences")
        _state["newsSearchPreferences"] = {
            "tieba": bool(preferences.get("tieba", False)) if isinstance(preferences, dict) else False,
            "zhihu": bool(preferences.get("zhihu", False)) if isinstance(preferences, dict) else False,
            "weibo": bool(preferences.get("weibo", False)) if isinstance(preferences, dict) else False,
            "douyin": bool(preferences.get("douyin", False)) if isinstance(preferences, dict) else False,
            "bilibili": bool(preferences.get("bilibili", False)) if isinstance(preferences, dict) else False,
            "kuaishou": bool(preferences.get("kuaishou", False)) if isinstance(preferences, dict) else False,
        }
        if migrate:
            config_vault.persist(CONFIG_FILE, _state, {})
    except (ValueError, OSError, RuntimeError) as error:
        # 禁止在读取失败时以空配置继续运行，避免下次同步覆盖旧文件。
        raise RuntimeError("无法读取配置或迁移 Windows 凭据，请检查本机配置与凭据管理器") from error


# ─────────────────────────────────────────────────────────────
# 私有:落盘
# ─────────────────────────────────────────────────────────────
def _persist() -> None:
    """把当前 _state 写回 config.json。调用方需已持有 _lock。"""
    config_vault.persist(CONFIG_FILE, _state, _state)


def _save_changes(changes: dict) -> None:
    updated = {**_state, **changes}
    config_vault.persist(CONFIG_FILE, updated, _state)
    _state.update(updated)


def _resolve(value: str | None, old: str | None, same_endpoint: bool = True) -> str:
    if value != config_vault.MASK:
        return (value or "").strip()
    if not same_endpoint or not old:
        from fastapi import HTTPException
        raise HTTPException(400, "服务地址已更改或凭据不可用，请重新输入密钥")
    return old


def model_settings() -> dict:
    with _lock:
        model = _saved_model_config()
        return {
            "modelConfig": model.model_copy(update={"apiKey": config_vault.MASK if model.apiKey else ""}) if model else None,
            "modelCredential": _state.get("credentials", {}).get("model"),
            "tabCategories": get_tab_categories(),
        }


def _knowledge_data(config: KnowledgeConfig) -> dict:
    data = config.model_dump()
    previous = get_knowledge_config().embedding
    data["embedding"]["apiKey"] = _resolve(config.embedding.apiKey, previous.apiKey,
                                           config.embedding.baseURL == previous.baseURL)
    return data


# ─────────────────────────────────────────────────────────────
# Getter
# ─────────────────────────────────────────────────────────────
def _saved_model_config() -> ModelConfig | None:
    data = _state.get("modelConfig")
    return ModelConfig(**data) if data else None


def get_model_config() -> ModelConfig | None:
    """停用时保留设置和凭据，业务调用不再取得模型。"""
    model = _saved_model_config()
    if model and model.enabled and model.provider == "chatgpt":
        if not model.chatgptAccount or not model.chatgptModel:
            return None
        # 仅向业务层提供非敏感的就绪标记，保留原 API 配置供手动切回。
        return model.model_copy(update={"model": model.chatgptModel, "apiKey": "chatgpt-plan",
                                        "baseURL": "https://api.openai.com/v1"})
    return model if model and model.enabled else None


def get_tab_categories() -> list[TabCategory]:
    """返回当前用户自定义的标签分类列表(供 /classify 使用)。"""
    return [TabCategory(**c) for c in _state.get("tabCategories", [])]


def resolve_note_token(note: NoteAdapterConfig) -> str:
    prior = get_note_adapter()
    same = bool(prior and prior.provider == note.provider and prior.endpoint == note.endpoint)
    return _resolve(note.token, prior and prior.token, same)


def get_note_adapter() -> NoteAdapterConfig | None:
    """返回当前笔记适配器配置(供 /notes/* 路由使用)。"""
    data = _state.get("noteAdapter")
    return NoteAdapterConfig(**data) if data else None


def bootstrap_local_service() -> None:
    """先初始化本机凭据再开始监听，扩展不参与写入桌面端配置。"""
    with _lock:
        if not get_api_token():
            changes: dict = {"apiToken": secrets.token_hex(32)}
            if not CONFIG_FILE.exists():
                changes["noteAdapter"] = NoteAdapterConfig(provider="local").model_dump()
            _save_changes(changes)


def paired_browsers() -> dict[str, dict[str, str]]:
    return dict(_state.get("pairedBrowsers", {}))


def set_pairing(key: str, entry: dict[str, str] | None) -> None:
    with _lock:
        pairs = paired_browsers()
        if entry:
            pairs[key] = entry
        else:
            pairs.pop(key, None)
        _save_changes({"pairedBrowsers": pairs})


def get_api_token() -> str | None:
    """返回当前本地 API token。"""
    token = _state.get("apiToken")
    return str(token) if token else None


def get_news_search_preferences() -> dict[str, bool]:
    """读取话题搜索的逐平台授权搜索偏好，默认均关闭。"""
    preferences = _state.get("newsSearchPreferences")
    if not isinstance(preferences, dict):
        return {
            "tieba": False,
            "zhihu": False,
            "weibo": False,
            "douyin": False,
            "bilibili": False,
            "kuaishou": False,
        }
    return {
        "tieba": bool(preferences.get("tieba", False)),
        "zhihu": bool(preferences.get("zhihu", False)),
        "weibo": bool(preferences.get("weibo", False)),
        "douyin": bool(preferences.get("douyin", False)),
        "bilibili": bool(preferences.get("bilibili", False)),
        "kuaishou": bool(preferences.get("kuaishou", False)),
    }


def set_news_search_preference(provider: str, use_authenticated: bool) -> dict[str, bool]:
    """保存单个平台的授权搜索偏好，不接触登录凭据。"""
    if provider not in {"tieba", "zhihu", "weibo", "douyin", "bilibili", "kuaishou"}:
        raise ValueError("该平台不支持授权搜索偏好")
    with _lock:
        preferences = get_news_search_preferences()
        preferences[provider] = bool(use_authenticated)
        _state["newsSearchPreferences"] = preferences
        _persist()
        return dict(preferences)


def get_knowledge_config() -> KnowledgeConfig:
    """返回知识库配置。未配置时返回默认值。"""
    data = _state.get("knowledgeConfig")
    return KnowledgeConfig(**data) if data else KnowledgeConfig()


def get_summary_template() -> SummaryTemplateOptions | None:
    """返回网页摘要模板配置；未配置时由调用方决定默认值。"""
    data = _state.get("summaryTemplate")
    return SummaryTemplateOptions(**data) if data else None


def _collection_key() -> str:
    note = _state.get("noteAdapter") or {}
    return "siyuanCollection" if note.get("provider") == "siyuan" else "collection"


def get_collection() -> CollectionSettings:
    return CollectionSettings.model_validate(_state.get(_collection_key()) or {})


def set_collection(options: CollectionSettings) -> None:
    with _lock:
        _state[_collection_key()] = options.model_dump()
        _persist()


def set_summary_template(template: SummaryTemplateOptions) -> None:
    """保存网页摘要模板，供桌面端和浏览器扩展共用。"""
    with _lock:
        _state["summaryTemplate"] = template.model_dump()
        _persist()


def set_knowledge_config(config: KnowledgeConfig) -> None:
    """保存知识库配置。"""
    with _lock:
        _save_changes({"knowledgeConfig": _knowledge_data(config)})


# ─────────────────────────────────────────────────────────────
# 同步入口
# ─────────────────────────────────────────────────────────────
def sync_config(req: SyncConfigRequest) -> None:
    """
    合并式同步:前端每次只发它修改过的字段,未发送的字段保持后端原值。

    用 Pydantic 的 `model_fields_set` 区分"未传"vs"传了空"——
    前端不传某个字段时,即使 schema 有默认值也不会出现在 fields_set 里,后端就不覆盖。
    解决"保存 modelConfig 时把 tabCategories 清空"的 bug。
    """
    with _lock:
        sent = req.model_fields_set
        changes = {}
        if "modelConfig" in sent:
            model = req.modelConfig
            old = _saved_model_config()
            if model:
                if old and "enabled" not in model.model_fields_set:
                    model.enabled = old.enabled
                model.apiKey = _resolve(model.apiKey, old and old.apiKey, bool(old and old.baseURL == model.baseURL))
            changes["modelConfig"] = model.model_dump() if model else None
        if "tabCategories" in sent:
            changes["tabCategories"] = [c.model_dump() for c in (req.tabCategories or [])]
        if "noteAdapter" in sent:
            note = req.noteAdapter
            if note:
                note.token = resolve_note_token(note)
            changes["noteAdapter"] = note.model_dump() if note else None
        if "knowledgeConfig" in sent:
            changes["knowledgeConfig"] = _knowledge_data(req.knowledgeConfig) if req.knowledgeConfig else None
        if req.embedding is not None:
            knowledge = get_knowledge_config()
            knowledge.embedding = req.embedding
            changes["knowledgeConfig"] = _knowledge_data(knowledge)
        _save_changes(changes)
