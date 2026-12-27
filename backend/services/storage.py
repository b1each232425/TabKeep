"""
全局配置 + 内存状态的中心。

按职能:
  1. 路径常量
  2. 内存状态 + 文件锁
  3. 初始化 init():从 data/config.json 读
  4. 私有 _save_changes():配置写回成功后更新内存
  5. getter:get_model_config / get_tab_categories / get_note_adapter / get_api_token
  6. sync_config():合并式同步,只覆盖前端实际传的字段

并发:用 threading.Lock 保护 _state 读写;uvicorn 单进程下也够用。
"""
import json
import os
import threading
import secrets
from hashlib import sha256
from pathlib import Path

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
_SEARCH_PROVIDERS = ("tieba", "zhihu", "weibo", "douyin", "bilibili", "kuaishou")
_state: dict = {
    "modelConfig": None,
    "tabCategories": [],
    "noteAdapter": None,
    "knowledgeConfig": None,
    "summaryTemplate": None,
    "apiToken": None,
    "newsReaderPreferences": {},
    "newsSearchPreferences": dict.fromkeys(_SEARCH_PROVIDERS, False),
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
    with _lock:
        if not CONFIG_FILE.exists():
            return
        try:
            with CONFIG_FILE.open("r", encoding="utf-8") as f:
                data = json.load(f)
            if not isinstance(data, dict):
                raise ValueError("配置格式错误")
            _state.update(_restore_config(data))
        except (ValueError, OSError, RuntimeError) as error:
            # 禁止在读取失败时以空配置继续运行，避免下次同步覆盖旧文件。
            raise RuntimeError("无法读取配置或迁移 Windows 凭据，请检查本机配置与凭据管理器") from error


def _restore_config(data: dict) -> dict:
    """先在独立配置中恢复和迁移，全部成功后再由调用方更新运行状态。"""
    migrate = config_vault.restore(data)
    loaded = {
        "legacyEmbeddingKey": data.get("legacyEmbeddingKey"),
        "credentials": data.get("credentials", {}),
        "modelConfig": data.get("modelConfig"),
        "tabCategories": data.get("tabCategories", []),
        "noteAdapter": data.get("noteAdapter"),
        "knowledgeConfig": data.get("knowledgeConfig"),
        "summaryTemplate": data.get("summaryTemplate"),
        "collection": data.get("collection"),
        "siyuanCollection": data.get("siyuanCollection"),
        "apiToken": data.get("apiToken"),
        "pairedBrowsers": data.get("pairedBrowsers", {}),
        "newsReaderPreferences": data.get("newsReaderPreferences", {}),
        "newsSearchPreferences": _search_preferences(data.get("newsSearchPreferences")),
    }
    knowledge = loaded["knowledgeConfig"]
    if knowledge:
        emb = knowledge.get("embedding") or {}
        url = (emb.get("baseURL") or DEFAULT_EMBEDDING_BASE_URL).rstrip("/")
        if not emb.get("customEndpoint") and url != DEFAULT_EMBEDDING_BASE_URL:
            # 旧供应商的密钥和资料都不能自动发送到新地址。
            if emb.get("apiKey"):
                loaded["legacyEmbeddingKey"] = emb["apiKey"]
            knowledge = {**knowledge, "embedding": {**emb, "enabled": False, "apiKey": ""}}
            migrate = True
        loaded["knowledgeConfig"] = KnowledgeConfig(**knowledge).model_dump()
    if migrate:
        # 混合新旧格式时复用已验证的凭据引用，只为待迁移的密钥新建条目。
        config_vault.persist(CONFIG_FILE, loaded, data)
    return loaded


# ─────────────────────────────────────────────────────────────
# 私有:落盘
# ─────────────────────────────────────────────────────────────
def _save_changes(changes: dict) -> None:
    """持有 _lock 时调用，写入失败不应影响当前配置或后续无关的保存。"""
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


def get_news_reader_preferences() -> dict[str, str]:
    with _lock:
        values = _state.get("newsReaderPreferences")
        return dict(values) if isinstance(values, dict) else {}


def save_news_reader_preferences(values: dict[str, str]) -> None:
    with _lock:
        _save_changes({"newsReaderPreferences": dict(values)})


def _search_preferences(values: object) -> dict[str, bool]:
    preferences = values if isinstance(values, dict) else {}
    return {key: bool(preferences.get(key, False)) for key in _SEARCH_PROVIDERS}


def get_news_search_preferences() -> dict[str, bool]:
    """读取话题搜索的逐平台授权搜索偏好，默认均关闭。"""
    return _search_preferences(_state.get("newsSearchPreferences"))


def set_news_search_preference(provider: str, use_authenticated: bool) -> dict[str, bool]:
    """保存单个平台的授权搜索偏好，不接触登录凭据。"""
    if provider not in _SEARCH_PROVIDERS:
        raise ValueError("该平台不支持授权搜索偏好")
    with _lock:
        preferences = get_news_search_preferences()
        preferences[provider] = bool(use_authenticated)
        _save_changes({"newsSearchPreferences": preferences})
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


class CollectionChanged(RuntimeError):
    """目录检查期间，另一个操作切换了笔记库或保存了归档设置。"""


def _collection_revision(note: NoteAdapterConfig | None, options: CollectionSettings) -> str:
    # 版本仅用于检测过期编辑，凭据不参与标记，也不回传笔记库路径。
    target = note.model_dump_json(exclude={"token"}) if note else ""
    return sha256((target + "\n" + options.model_dump_json()).encode("utf-8")).hexdigest()


def collection_snapshot() -> tuple[NoteAdapterConfig | None, CollectionSettings, str]:
    with _lock:
        note, options = get_note_adapter(), get_collection()
        return note, options, _collection_revision(note, options)


def set_collection(options: CollectionSettings, expected_revision: str | None = None) -> str:
    with _lock:
        note = get_note_adapter()
        if expected_revision is not None and _collection_revision(note, get_collection()) != expected_revision:
            raise CollectionChanged
        _save_changes({_collection_key(): options.model_dump()})
        return _collection_revision(note, options)


def set_summary_template(template: SummaryTemplateOptions) -> None:
    """保存网页摘要模板，供桌面端和浏览器扩展共用。"""
    with _lock:
        _save_changes({"summaryTemplate": template.model_dump()})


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
            model = req.modelConfig.model_copy() if req.modelConfig else None
            old = _saved_model_config()
            if model:
                if old and "enabled" not in model.model_fields_set:
                    model.enabled = old.enabled
                model.apiKey = _resolve(model.apiKey, old and old.apiKey, bool(old and old.baseURL == model.baseURL))
            changes["modelConfig"] = model.model_dump() if model else None
        if "tabCategories" in sent:
            changes["tabCategories"] = [c.model_dump() for c in (req.tabCategories or [])]
        if "noteAdapter" in sent:
            note = req.noteAdapter.model_copy() if req.noteAdapter else None
            if note:
                note.token = resolve_note_token(note)
            changes["noteAdapter"] = note.model_dump() if note else None
        if req.embedding is not None:
            knowledge = req.knowledgeConfig or get_knowledge_config()
            changes["knowledgeConfig"] = _knowledge_data(knowledge.model_copy(update={"embedding": req.embedding}))
        elif "knowledgeConfig" in sent:
            changes["knowledgeConfig"] = _knowledge_data(req.knowledgeConfig) if req.knowledgeConfig else None
        _save_changes(changes)
