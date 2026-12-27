"""
FastAPI 应用入口。

文件结构按职能:
  1. imports
  2. lifespan 钩子(应用启动时初始化 storage)
  3. FastAPI app 实例 + CORS 中间件
  4. 路由注册(三个 router,各自管自己的 URL 前缀)
  5. 健康检查
  6. uvicorn 启动入口(`python main.py` 也能跑)
"""
import os
import asyncio
from pathlib import Path
from contextlib import asynccontextmanager, suppress
from collections.abc import AsyncIterator

# 在业务模块加载 NumPy 前限制 OpenBLAS 线程池，保留启动环境的显式配置。
os.environ.setdefault("OPENBLAS_NUM_THREADS", "2")

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from routers.chatgpt import router as chatgpt_router
from fastapi.staticfiles import StaticFiles

# 三个业务路由模块
from routers.tabs import router as tabs_router      # /tabs  —— 标签页同步
from routers.classify import router as classify_router  # /config + /classify —— 配置 + LLM 分类
from routers.notes import router as notes_router    # /notes/* —— 笔记集成 + 摘要
from routers.knowledge import router as knowledge_router  # /knowledge/* —— 本地知识库 + RAG
from routers.ocr import router as ocr_router          # /ocr/* —— 本地 OCR 模型
from routers.tab_groups import router as tab_groups_router  # /tab-groups —— 标签归档
from routers.read_later import router as read_later_router
from routers.workspaces import router as workspaces_router
from routers.connections import router as connections_router
from routers.history import router as history_router
from routers.history_recall import router as recall_router
from routers.news import router as news_router  # /news —— 本地资讯订阅采集

# 跨域 + 启动钩子
from services import ocr_components, storage
from services.request_log import RequestLogMiddleware
from services.history_recall import indexing as recall_index
from services.knowledge import background as knowledge_background
from services.news import collector as news_collector
from services.news import github_activity
from services.news import agent as news_agent
from services.news import automation, clusters, daily_archive, db as news_db, monitors
from services.news import topic_search, web_sessions, xiaoheihe_auth


# ─────────────────────────────────────────────────────────────
# 生命周期:启动时加载 config.json,关闭时无需清理
# ─────────────────────────────────────────────────────────────
@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    # 启动:从 data/config.json 把 modelConfig / tabCategories / noteAdapter 读进内存
    storage.init()
    # 旧组件不可用时仍可正常启动，首次识别时再由用户决定是否下载。
    with suppress(OSError, ValueError):
        await asyncio.to_thread(ocr_components.reuse_legacy_paddle)
    storage.bootstrap_local_service()
    news_db.init_db()
    await asyncio.to_thread(knowledge_background.initialize)
    automation.sync()
    recall_task = asyncio.create_task(recall_index.worker())
    monitors.init()
    watch_task = asyncio.create_task(monitors.run())
    cluster_task = asyncio.create_task(clusters.worker(), name="tabkeep-interest-clusters")
    agent_task = asyncio.create_task(news_agent.run_worker(), name="tabkeep-news-agent")
    history_task = asyncio.create_task(github_activity.run_backfill(), name="github-backfill")
    news_task = asyncio.create_task(news_collector.run_scheduler(), name="tabkeep-news-poller")
    daily_task = await daily_archive.start_worker()
    knowledge_task = asyncio.create_task(knowledge_background.worker(), name="tabkeep-knowledge")
    try:
        yield  # 应用运行中
    finally:
        knowledge_task.cancel()
        with suppress(asyncio.CancelledError):
            await knowledge_task
    daily_task.cancel()
    with suppress(asyncio.CancelledError):
        await daily_task
    recall_task.cancel()
    with suppress(asyncio.CancelledError):
        await recall_task
    watch_task.cancel()
    with suppress(asyncio.CancelledError):
        await watch_task
    cluster_task.cancel()
    with suppress(asyncio.CancelledError):
        await cluster_task
    history_task.cancel()
    with suppress(asyncio.CancelledError):
        await history_task
    news_task.cancel()
    agent_task.cancel()
    with suppress(asyncio.CancelledError):
        await news_task
    with suppress(asyncio.CancelledError):
        await agent_task
    news_collector.clear_source_locks()
    web_sessions.clear_sessions()
    await topic_search.close()
    await xiaoheihe_auth.auth_service.close()
    # 关闭:loguru 自动 flush,SQLite 由连接上下文提交


# ─────────────────────────────────────────────────────────────
# FastAPI 实例
# ─────────────────────────────────────────────────────────────
APP_VERSION = "1.3.1"
DEFAULT_BACKEND_HOST = "127.0.0.1"
DEFAULT_BACKEND_PORT = 38471


def backend_host() -> str:
    return os.getenv("TABKEEP_BACKEND_HOST", DEFAULT_BACKEND_HOST).strip() or DEFAULT_BACKEND_HOST


def backend_port() -> int:
    value = os.getenv("TABKEEP_BACKEND_PORT", str(DEFAULT_BACKEND_PORT)).strip()
    port = int(value)
    if port <= 0 or port > 65535:
        raise ValueError(f"Invalid TABKEEP_BACKEND_PORT: {value}")
    return port


app = FastAPI(title="TabKeep API", version=APP_VERSION, lifespan=lifespan)
app.add_middleware(RequestLogMiddleware)


def register_news_evaluation_router(application: FastAPI) -> bool:
    """仅为明确关闭鉴权的本机开发后端注册评估路由。"""
    evaluation_enabled = os.getenv("TABKEEP_ENABLE_NEWS_EVALUATION", "").strip() == "1"
    auth_disabled = os.getenv("TABKEEP_DISABLE_AUTH", "").strip().lower() in {"1", "true", "yes", "on"}
    if not evaluation_enabled or not auth_disabled:
        return False
    from routers.news_recommendation_evaluation import router as news_evaluation_router

    application.include_router(news_evaluation_router)
    return True

# 开发环境允许所有来源跨域;生产部署应该收紧
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# 注册业务路由(每个 router 在自己的模块里定义 prefix)
app.include_router(tabs_router)
app.include_router(classify_router)
app.include_router(chatgpt_router)
app.include_router(notes_router)
app.include_router(knowledge_router)
app.include_router(ocr_router)
app.include_router(read_later_router)
app.include_router(workspaces_router)
app.include_router(history_router)
app.include_router(connections_router)
app.include_router(recall_router)
app.include_router(tab_groups_router)
app.include_router(monitors.router)
app.include_router(monitors.worker)
app.include_router(news_router)
register_news_evaluation_router(app)
app.mount(
    "/reader",
    StaticFiles(directory=Path(__file__).parent / "web_static", html=True, check_dir=False),
    name="news-reader",
)


# ─────────────────────────────────────────────────────────────
# 健康检查
# ─────────────────────────────────────────────────────────────
@app.get("/", summary="健康检查")
def read_root() -> dict[str, str]:
    """用于检查后端是否启动。不读 storage,纯 echo。"""
    return {"message": "TabKeep API Running", "version": APP_VERSION}


# ─────────────────────────────────────────────────────────────
# 访问日志由应用处理，避免输出地址中的会话标识和查询参数。
# ─────────────────────────────────────────────────────────────
if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host=backend_host(), port=backend_port(), access_log=False)
