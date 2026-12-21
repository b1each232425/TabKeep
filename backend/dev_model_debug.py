"""Local development only. Never store message content, credentials or raw exceptions."""
import asyncio
import time
from collections import deque
from threading import Lock
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, HTTPException

from services import llm, storage
from services.auth import require_owner

router = APIRouter(prefix="/debug/model", dependencies=[Depends(require_owner)])
_recent = deque(maxlen=50)
_lock = Lock()
_features = {
    "services.classifier": "标签分组", "services.summarizer": "网页摘要",
    "services.sticky_theme": "便签主题", "services.manga_vision": "漫画识别",
    "services.history_recall.models": "浏览记录检索", "routers.chatgpt": "桌面翻译",
    "services.news.daily": "智能日报", "services.news.daily_history": "日报进展追踪",
    "services.news.interest": "兴趣分析", "services.news.monitors": "网页监控",
    "services.news.clusters": "资讯聚类", "services.news.agent": "资讯分析",
    "services.news.translation": "资讯翻译", "services.knowledge.qa": "知识库问答",
    "services.knowledge.query_rewrite": "检索改写", "services.knowledge.evaluation": "知识库评测",
    "probe": "连接测试",
}


def _route(config):
    if config.provider == "chatgpt":
        return dict(provider="chatgpt", model=config.chatgptModel, host="api.openai.com")
    try:
        host = urlsplit(config.baseURL).hostname or ""
    except ValueError:
        host = ""
    return dict(provider="api", model=config.model, host=host)


async def observe(config, messages, caller, *, result=None):
    row = _route(config)
    row.update(feature=_features.get(caller, "其他主模型调用"), returned=None, status="failed")
    started = time.monotonic()

    def report(name):
        if isinstance(name, str) and name.strip():
            row["returned"] = name.strip()[:128]

    try:
        request = llm.complete_request(config, messages, report)
        answer = await asyncio.wait_for(request, 45) if caller == "probe" else await request
        row["status"] = "success" if answer.strip() else "empty"
        return answer
    except asyncio.TimeoutError:
        row["status"] = "timeout"
        raise
    except asyncio.CancelledError:
        row["status"] = "cancelled"
        raise
    finally:
        row.update(at=int(time.time() * 1000), ms=round((time.monotonic() - started) * 1000))
        with _lock:
            _recent.appendleft(row)
        if result is not None:
            result.update(row)


@router.get("")
def snapshot():
    config = storage.get_model_config()
    with _lock:
        return {"active": _route(config) if config else None, "calls": list(_recent)}


@router.post("/test")
async def probe():
    config = storage.get_model_config()
    if not config:
        raise HTTPException(409, "请先启用主模型并保存设置")
    result = {}
    try:
        await observe(config, [{"role": "user", "content": "Reply only OK."}], "probe", result=result)
    except Exception:
        if not result:
            raise HTTPException(502, "无法检查主模型连接") from None
    return result
