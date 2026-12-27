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
    summary="分类当前窗口的标签页，未配置主题或模型时可选按域名整理",
    response_model=ClassifyResponse,
    dependencies=[Depends(require_api_token)],
)
async def classify(req: ClassifyRequest) -> ClassifyResponse:
    """
    主题分类返回各标签的分组。缺少配置时由支持本地分组的扩展按域名处理。
    模型运行失败只返回错误，避免擅自更换用户选择的分组方式。
    """
    if not req.tabs:
        return ClassifyResponse(result={})
    configured = req.categories if req.categories is not None else storage.get_tab_categories()
    categories = [c for c in configured if c.name.strip() not in ("", "其他")]
    if not categories:
        if req.domainFallback:
            return ClassifyResponse(mode="domain")
        return ClassifyResponse(result={tab.id: "其他" for tab in req.tabs})

    model_config = storage.get_model_config()
    if not model_config or not model_config.model or not model_config.baseURL or not model_config.apiKey:
        if req.domainFallback:
            return ClassifyResponse(mode="domain")
        logger.warning("classify: modelConfig 不完整")
        return ClassifyResponse(error="此功能需要配置模型API服务")

    try:
        result, raw = await classify_tabs(model_config, categories, req.tabs)
        logger.info(f"分类完成 tabs={len(req.tabs)} categories={len(categories)} results={len(result)}")
        return ClassifyResponse(result=result, raw=raw)
    except Exception as e:
        logger.error(f"classify 调用失败: {type(e).__name__} tabs={len(req.tabs)}")
        return ClassifyResponse(error=str(e))
