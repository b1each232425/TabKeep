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
from pathlib import Path

from logger import logger
from schemas.config import ModelConfig, NoteAdapterConfig, SyncConfigRequest, TabCategory
from schemas.knowledge import KnowledgeConfig
from schemas.summary import SummaryTemplateOptions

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

    - 文件不存在 → 静默退出(全新部署,等前端第一次 POST /config/sync)
    - JSON 损坏 / OSError → 打 warning,state 保持空
    """
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    if not CONFIG_FILE.exists():
        return
    try:
        with CONFIG_FILE.open("r", encoding="utf-8") as f:
            data = json.load(f)
        _state["modelConfig"] = data.get("modelConfig")
        _state["tabCategories"] = data.get("tabCategories", [])
        _state["noteAdapter"] = data.get("noteAdapter")
        _state["knowledgeConfig"] = data.get("knowledgeConfig")
        _state["summaryTemplate"] = data.get("summaryTemplate")
        _state["apiToken"] = data.get("apiToken")
        preferences = data.get("newsSearchPreferences")
        _state["newsSearchPreferences"] = {
            "tieba": bool(preferences.get("tieba", False)) if isinstance(preferences, dict) else False,
            "zhihu": bool(preferences.get("zhihu", False)) if isinstance(preferences, dict) else False,
            "weibo": bool(preferences.get("weibo", False)) if isinstance(preferences, dict) else False,
            "douyin": bool(preferences.get("douyin", False)) if isinstance(preferences, dict) else False,
            "bilibili": bool(preferences.get("bilibili", False)) if isinstance(preferences, dict) else False,
            "kuaishou": bool(preferences.get("kuaishou", False)) if isinstance(preferences, dict) else False,
        }
    except (json.JSONDecodeError, OSError) as e:
        logger.warning(f"config.json 损坏或读取失败 ({e}),回退到空状态")
        _state["modelConfig"] = None
        _state["tabCategories"] = []
        _state["noteAdapter"] = None
        _state["knowledgeConfig"] = None
        _state["summaryTemplate"] = None
        _state["apiToken"] = None
        _state["newsSearchPreferences"] = {
            "tieba": False,
            "zhihu": False,
            "weibo": False,
            "douyin": False,
            "bilibili": False,
            "kuaishou": False,
        }


# ─────────────────────────────────────────────────────────────
# 私有:落盘
# ─────────────────────────────────────────────────────────────
def _persist() -> None:
    """把当前 _state 写回 config.json。调用方需已持有 _lock。"""
    with CONFIG_FILE.open("w", encoding="utf-8") as f:
        json.dump(_state, f, ensure_ascii=False, indent=2)


# ─────────────────────────────────────────────────────────────
# Getter
# ─────────────────────────────────────────────────────────────
def get_model_config() -> ModelConfig | None:
    """返回当前生效的 LLM 配置(供 /classify 和 /notes/summarize 使用)。"""
    data = _state.get("modelConfig")
    return ModelConfig(**data) if data else None


def get_tab_categories() -> list[TabCategory]:
    """返回当前用户自定义的标签分类列表(供 /classify 使用)。"""
    return [TabCategory(**c) for c in _state.get("tabCategories", [])]


def get_note_adapter() -> NoteAdapterConfig | None:
    """返回当前笔记适配器配置(供 /notes/* 路由使用)。"""
    data = _state.get("noteAdapter")
    return NoteAdapterConfig(**data) if data else None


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


def set_summary_template(template: SummaryTemplateOptions) -> None:
    """保存网页摘要模板，供桌面端和浏览器扩展共用。"""
    with _lock:
        _state["summaryTemplate"] = template.model_dump()
        _persist()


def set_knowledge_config(config: KnowledgeConfig) -> None:
    """保存知识库配置。"""
    with _lock:
        _state["knowledgeConfig"] = config.model_dump()
        _persist()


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
        if "modelConfig" in sent:
            _state["modelConfig"] = req.modelConfig.model_dump() if req.modelConfig else None
        if "tabCategories" in sent:
            _state["tabCategories"] = [c.model_dump() for c in (req.tabCategories or [])]
        if "noteAdapter" in sent:
            _state["noteAdapter"] = req.noteAdapter.model_dump() if req.noteAdapter else None
        if "knowledgeConfig" in sent:
            _state["knowledgeConfig"] = req.knowledgeConfig.model_dump() if req.knowledgeConfig else None
        if "apiToken" in sent and req.apiToken:
            _state["apiToken"] = req.apiToken
        _persist()
