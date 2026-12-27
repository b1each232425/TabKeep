"""
/notes/* 路由 —— 笔记集成全部接口。

- GET  /adapters                       列 provider 选项
- GET  /config                         读当前 noteAdapter
- POST /test                           连通性测试
- GET  /notebooks                      列笔记本
- GET  /notebooks/{id}/docs            笔记本内文档树
- POST /save                           保存一条 tab 到笔记
- POST /summarize                      LLM 摘录网页正文

按职能分两段:
  1. 基础配置 / 测试 / 列表(轻)
  2. save / summarize(走真实 adapter / LLM)
"""
import asyncio
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pathlib import Path
from urllib.parse import urlsplit
from schemas.collection import CollectionPreview, CollectionSettings
from services.note.collection import GUIDES, folders, plan, recommend, preferences

from logger import logger
from schemas.config import NoteAdapterConfig
from schemas.note_discovery import Discovery
from services.note.discovery import discover
from schemas.summary import (
    SummarizeRequest,
    SummarizeResponse,
    SummaryTemplateConfigResponse,
    SummaryTemplateOptions,
)
from services import storage
from services.sticky_theme import generate_themes
from services.auth import require_api_token
from services.knowledge.service import index_saved_note
from services.note import build_note_adapter
from services.note.semantic_archive import recommend_folder
from services.note.siyuan import SiYuanAdapter
from services.note.siyuan_collection import catalog, SiyuanCatalog
from services.note.base import DocNode, NotebookInfo, SaveRequest, SaveResult
from services.summary_template import validate_summary_template

router = APIRouter(prefix="/notes", tags=["笔记集成"], dependencies=[Depends(require_api_token)])
router.post("/sticky-themes")(generate_themes)


# ─────────────────────────────────────────────────────────────
# 1. 基础信息 + 配置 + 测试 + 列表
# ─────────────────────────────────────────────────────────────
@router.get("/adapters", summary="列出可用的笔记适配器 provider")
def list_adapters() -> list[dict[str, str]]:
    """前端"笔记集成"section 用来渲染 provider 下拉。"""
    return [
        {"id": "local", "name": "本地 Markdown", "description": "写到 data/notes/ 目录,纯本地,零依赖"},
        {"id": "siyuan", "name": "思源笔记", "description": "HTTP API @ :6806,需 Token"},
        {"id": "obsidian", "name": "Obsidian / Markdown 文件夹", "description": "直接写入 vault 或普通 Markdown 文件夹"},
    ]


@router.get("/config", summary="获取当前笔记适配器配置")
def get_config() -> NoteAdapterConfig | None:
    from services.config_vault import MASK
    note = storage.get_note_adapter()
    if note and note.token:
        note.token = MASK
    return note


@router.get("/discover")
async def discover_notes() -> Discovery:
    return await discover()


@router.post("/test-draft")
async def test_draft(config: NoteAdapterConfig) -> dict[str, Any]:
    """仅验证候选配置，不改变正在使用的保存位置。"""
    if config.provider not in {"siyuan", "obsidian", "local"}:
        raise HTTPException(422, "请选择笔记类型")
    if config.provider == "siyuan":
        config.token = storage.resolve_note_token(config)
    adapter = build_note_adapter(config)
    if config.provider == "siyuan":
        try:
            books = await adapter.list_notebooks()
        except (RuntimeError, KeyError, TypeError, AttributeError) as e:
            logger.warning(f"/notes/test-draft 思源笔记本检测失败: {type(e).__name__}")
            return {"ok": False, "error": "无法读取思源笔记本，请检查服务地址和 API Token"}
        return {"ok": True, "provider": adapter.name, "notebooks": books}
    ok, error = await adapter.test_connection()
    return {"ok": ok, "provider": adapter.name, "error": error}


@router.post("/test", summary="测试当前 adapter 连通性")
async def test_connection() -> dict[str, Any]:
    """前端"测试连接"按钮直接调。返回 ok + provider + 可选 error。"""
    config = storage.get_note_adapter()
    if not config:
        logger.warning("/notes/test: 未配置 noteAdapter")
        return {"ok": False, "provider": None, "error": "未配置 noteAdapter"}
    adapter = build_note_adapter(config)
    ok, err = await adapter.test_connection()
    logger.info(f"POST /notes/test provider={adapter.name} ok={ok}")
    return {"ok": ok, "provider": adapter.name, "error": err}


@router.get("/notebooks", summary="列出笔记本")
async def get_notebooks() -> list[NotebookInfo]:
    config = storage.get_note_adapter()
    if not config:
        logger.warning("/notes/notebooks: 未配置 noteAdapter")
        return []
    adapter = build_note_adapter(config)
    logger.info(f"GET /notes/notebooks: provider={adapter.name}")
    try:
        return await adapter.list_notebooks()
    except Exception as e:
        logger.error(f"/notes/notebooks 失败 provider={adapter.name} error={type(e).__name__}")
        raise


@router.get("/notebooks/{notebook_id}/docs", summary="列出笔记本内的文档树")
async def get_notebook_docs(notebook_id: str) -> list[DocNode]:
    """弹窗里展开笔记本时调一次。SiYuan / Obsidian 会返回文档树,Local 返回空。"""
    config = storage.get_note_adapter()
    if not config:
        logger.warning("读取笔记文档树: 未配置 noteAdapter")
        return []
    adapter = build_note_adapter(config)
    if not hasattr(adapter, "list_docs"):
        logger.info(f"读取笔记文档树: provider={adapter.name} 不支持文档树,返回空")
        return []
    logger.info(f"读取笔记文档树 provider={adapter.name}")
    try:
        return await adapter.list_docs(notebook_id)
    except Exception as e:
        logger.error(f"读取笔记文档树失败 provider={adapter.name} error={type(e).__name__}")
        return []


# ─────────────────────────────────────────────────────────────
# 2. save: 走真实 adapter
# ─────────────────────────────────────────────────────────────
@router.post("/save", summary="保存单条标签到笔记系统", response_model=SaveResult)
async def save_tab(req: SaveRequest) -> SaveResult:
    """
    主入口。前端 popup / 弹窗的"确认收藏"按钮直接调这个。
    - effective_notebook: 优先用请求里的,缺省用 config.defaultNotebook
    - effective_target: 优先用请求里的,缺省用 config.defaultTargetDoc
    - content 字段复用:存全文 / 存 LLM 摘录(走同一条路径)
    """
    config = storage.get_note_adapter()
    if not config:
        logger.warning("/notes/save: 未配置 noteAdapter")
        return SaveResult(ok=False, error="请先在桌面端设置中选择笔记保存位置")

    effective_notebook = req.notebook_id or config.defaultNotebook or ""
    effective_target = req.target_doc or config.defaultTargetDoc
    effective_mode = req.mode or ("full" if req.content else "link")
    effective_req = SaveRequest(
        title=req.title,
        url=req.url,
        excerpt=req.excerpt,
        content=req.content,
        notebook_id=effective_notebook,
        target_doc=effective_target,
        collection_folder=req.collection_folder,
        manual_folder=req.manual_folder,
        mode=effective_mode,
    )
    adapter = build_note_adapter(config)
    # 请求里的模式和配置里的平台是自由文本，仅记录已知模式与实际适配器。
    log_mode = effective_mode if effective_mode in {"link", "full", "summary"} else "unknown"
    logger.info(f"POST /notes/save provider={adapter.name} mode={log_mode}")
    result = await adapter.save(effective_req)
    if result.ok:
        logger.info(f"/notes/save ok provider={adapter.name} duplicate={result.duplicate}")
        if not result.duplicate:
            await index_saved_note(effective_req, result)
            try:
                from services.news.interest import record_saved_article
                await asyncio.to_thread(record_saved_article, effective_req.url)
            except Exception:
                logger.warning("收藏已保存，未能更新资讯兴趣")
    else:
        logger.warning(f"/notes/save fail provider={adapter.name}")
    return result


# ─────────────────────────────────────────────────────────────
# 3. 收藏目录和整理偏好
# ─────────────────────────────────────────────────────────────
_CHANGED = "收藏位置或归档设置已更改，请重新加载后再试。"


def _collection_snapshot(revision: str | None = None) -> tuple[NoteAdapterConfig | None, CollectionSettings, str]:
    cfg, options, current = storage.collection_snapshot()
    if revision is not None and revision != current:
        raise HTTPException(409, _CHANGED)
    return cfg, options, current


async def _collection_config(
    cfg: NoteAdapterConfig | None, settings: CollectionSettings,
) -> tuple[dict, SiyuanCatalog | None]:
    vault = Path(cfg.vault).expanduser() if cfg and cfg.provider == "obsidian" and cfg.vault else None
    index = None
    if cfg and cfg.provider == "siyuan" and not cfg.defaultTargetDoc:
        try:
            index = await catalog(SiYuanAdapter(cfg))
        except (ValueError, RuntimeError) as exc:
            raise HTTPException(422, str(exc)) from exc
    choices = index.choices if index else await asyncio.to_thread(folders, vault) if vault else []
    return dict(settings=settings, kinds=list(GUIDES), siyuan=index is not None, folders=choices,
                obsidian=bool(vault and not cfg.defaultTargetDoc)), index


@router.get("/collection")
async def collection_config() -> dict:
    cfg, settings, revision = _collection_snapshot()
    config, _ = await _collection_config(cfg, settings)
    _collection_snapshot(revision)
    return dict(config, revision=revision)


@router.post("/collection")
async def update_collection(settings: CollectionSettings, revision: str | None = None) -> dict:
    cfg, _, current = _collection_snapshot(revision)
    keys = {(bool(r.domain), r.domain or r.kind) for r in settings.rules}
    if settings.enabled and len(keys) != len(settings.rules):
        raise HTTPException(422, "同一域名或同一类型的通用规则只能设置一次")
    config, index = await _collection_config(cfg, settings)
    if settings.enabled and (config["obsidian"] or index):
        if any(r.folder and r.folder not in config["folders"] for r in settings.rules):
            raise HTTPException(422, "目录已变更，请重新选择保存目录")
        try:
            if index:
                index.validate(settings)
            else:
                preferences(settings, config["folders"])
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
    try:
        config["revision"] = await asyncio.to_thread(storage.set_collection, settings, current)
        return config
    except storage.CollectionChanged as exc:
        raise HTTPException(409, _CHANGED) from exc


@router.post("/collection/preview")
async def preview_collection(req: CollectionPreview, revision: str | None = None) -> dict:
    try:
        url = urlsplit(req.url)
        if url.scheme not in ("http", "https") or not url.hostname:
            raise ValueError

    except ValueError as exc:
        raise HTTPException(422, "请输入完整的网页地址") from exc
    cfg, saved, current = _collection_snapshot(revision)
    options = req.settings or saved
    if cfg and cfg.provider == "siyuan" and not cfg.defaultTargetDoc:
        try:
            index = await catalog(SiYuanAdapter(cfg), options)
            info = await asyncio.to_thread(index.preview, options, req.title, req.url, req.content)
            _collection_snapshot(current)
            return await recommend_folder(info, options, req.title, req.content)
        except (ValueError, RuntimeError) as exc:
            raise HTTPException(422, str(exc)) from exc
    if not cfg or cfg.provider.lower() != "obsidian" or not cfg.vault or cfg.defaultTargetDoc:
        return plan(options, req.title, req.url, [])
    try:
        vault = Path(cfg.vault).expanduser()
        choices = await asyncio.to_thread(folders, vault)
        info = await asyncio.to_thread(recommend, options, req.title, req.url, req.content, choices, vault)
        info["folders"] = choices
        _collection_snapshot(current)
        return await recommend_folder(info, options, req.title, req.content)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.get("/summary-template", response_model=SummaryTemplateConfigResponse, summary="获取网页摘要模板")
def get_summary_template() -> SummaryTemplateConfigResponse:
    template = storage.get_summary_template()
    return SummaryTemplateConfigResponse(
        template=template or SummaryTemplateOptions(
            include_sections=["key_excerpts", "reusable_points", "limitations"]
        ),
        configured=template is not None,
    )


@router.post("/summary-template", response_model=SummaryTemplateConfigResponse, summary="保存网页摘要模板")
def save_summary_template(template: SummaryTemplateOptions) -> SummaryTemplateConfigResponse:
    try:
        validate_summary_template(template.output_template)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    storage.set_summary_template(template)
    return SummaryTemplateConfigResponse(template=template, configured=True)


@router.post("/summary-template/preview", summary="用示例内容预览摘要排版")
def preview_summary_template(template: SummaryTemplateOptions) -> dict[str, str]:
    from services.summarizer import StructuredSummary, render_summary_markdown

    english = template.language == "en"
    sample = StructuredSummary(
        problem="How can I remember what I read?" if english else "怎样记住读过的内容？",
        summary="Recall the main idea before reviewing your notes." if english else "读完后先用自己的话回忆要点，再对照笔记查漏补缺。",
        key_excerpts=["Recall before rereading." if english else "先回忆，再重读。"],
        reusable_points=["Close the article.", "Write down three ideas."] if english else ["关掉文章。", "写下三个要点。"],
        limitations=["Check the original facts." if english else "涉及数字时，记得核对原文。"],
        review_questions=["What will you try tomorrow?" if english else "明天你会尝试哪种复习方法？"],
        images=["![Review plan](review.png)" if english else "![复习计划](review.png)"],
    )
    try:
        validate_summary_template(template.output_template)
        markdown = render_summary_markdown(
            sample, template, title="Reading notes" if english else "读完一本书，如何有效复习",
            url="https://example.com/reading",
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return {"markdown": markdown}


@router.post("/summarize", response_model=SummarizeResponse, summary="用 LLM 把网页正文总结成 markdown 摘录")
async def summarize(req: SummarizeRequest) -> SummarizeResponse:
    """
    端到端摘录:content 是前端 defuddle 提取的 markdown,这里送 LLM 拿 markdown 摘录。
    失败时 error 字段填好(不 raise 500),让前端可以回退保存全文。
    """
    logger.info("POST /notes/summarize")
    from services.summarizer import summarize_content

    cfg = storage.get_model_config()
    if not cfg or not cfg.model or not cfg.baseURL or not cfg.apiKey:
        logger.warning("/notes/summarize: modelConfig 不完整")
        return SummarizeResponse(ok=False, error="modelConfig 不完整,先在桌面端「模型 API」配置 LLM")
    if not req.content.strip():
        logger.warning("/notes/summarize: content 为空")
        return SummarizeResponse(ok=False, error="content 为空,无法摘录")
    try:
        template = req.template or storage.get_summary_template() or SummaryTemplateOptions()
        validate_summary_template(template.output_template)
        options = storage.get_collection()
        guide = ""
        if options.enabled and options.templates and not req.template:
            guide = plan(options, req.title, req.url, [])["guide"]
        md, _ = await summarize_content(cfg, req.title, req.url, req.content, template, guidance=guide)
        return SummarizeResponse(ok=True, summary_markdown=md)
    except Exception as e:
        logger.error(f"/notes/summarize 失败: {type(e).__name__}")
        return SummarizeResponse(ok=False, error=f"LLM 调用失败:{type(e).__name__}:{e}")
