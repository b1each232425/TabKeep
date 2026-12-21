"""
/config + /classify 路由。

- GET  /config         读 modelConfig + tabCategories
- POST /config/sync    合并式同步(只覆盖前端传的字段)
- POST /classify       用 LLM 把当前窗口标签归类
"""
from fastapi import APIRouter, Depends, HTTPException

from logger import logger
from schemas.classify import ClassifyRequest, ClassifyResponse
from schemas.config import SyncConfigRequest
from services import storage
from services.news import automation
from services.auth import require_api_token, require_owner
from services.classifier import classify_tabs

router = APIRouter(tags=["配置与分类"])


# ─────────────────────────────────────────────────────────────
# 配置读写
# ─────────────────────────────────────────────────────────────
@router.get("/config", summary="获取当前配置", dependencies=[Depends(require_api_token)])
def get_config() -> dict:
    return storage.model_settings()


@router.post("/config/sync", summary="更新桌面设置", dependencies=[Depends(require_owner)])
def sync_config(req: SyncConfigRequest) -> dict[str, bool]:
    """只更新传入的设置。本机连接凭据由服务初始化时生成。"""
    storage.sync_config(req)
    if req.model_fields_set & {"modelConfig", "embedding", "knowledgeConfig"}:
        automation.sync()
    return {"ok": True}


# ─────────────────────────────────────────────────────────────
# LLM 分类
# ─────────────────────────────────────────────────────────────
@router.post(
    "/classify",
    summary="用 LLM 分类当前窗口的标签页",
    response_model=ClassifyResponse,
    dependencies=[Depends(require_api_token)],
)
async def classify(req: ClassifyRequest) -> ClassifyResponse:
    """
    给一组 tab,返回 {tabId: 分类名}。
    失败时把 error 字段填好(而不是 raise 500)——前端 UI 更友好。
    """
    if not req.tabs:
        return ClassifyResponse(result={})
    configured = req.categories if req.categories is not None else storage.get_tab_categories()
    categories = [c for c in configured if c.name.strip() not in ("", "其他")]
    if not categories:
        return ClassifyResponse(result={tab.id: "其他" for tab in req.tabs})

    model_config = storage.get_model_config()
    if not model_config or not model_config.model or not model_config.baseURL or not model_config.apiKey:
        logger.warning("classify: modelConfig 不完整")
        return ClassifyResponse(error="modelConfig 不完整,先在桌面端「模型 API」配置")


    try:
        result, raw = await classify_tabs(model_config, categories, req.tabs)
        logger.info(f"分类结果: {result}")
        return ClassifyResponse(result=result, raw=raw)
    except Exception as e:
        logger.exception(f"classify 调用失败: {e}")
        return ClassifyResponse(error=str(e))
