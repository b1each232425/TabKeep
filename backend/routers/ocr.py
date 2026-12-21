"""Local OCR model endpoints used by the Tauri desktop process."""

import asyncio
from threading import Event

from fastapi import APIRouter, Body, Depends, HTTPException, Request
from typing import Literal

from schemas.ocr import (
    ComicDetectionRequest,
    ComicDetectionResponse,
    MangaOcrRequest,
    MangaOcrResponse,
)
from services.auth import require_api_token, require_owner
from services import ocr_components
from services.comic_repair import repair_tiles
from services.comic_detector import ComicDetectorError, detect_regions
from services.manga_ocr import MangaOcrError
from services.manga_ocr import recognize_regions
from services.manga_vision import refine

router = APIRouter(
    prefix="/ocr",
    tags=["OCR"],
    dependencies=[Depends(require_api_token)],
)


@router.get("/components", dependencies=[Depends(require_owner)])
def components():
    return ocr_components.status()


@router.get("/components/{name}/terms", dependencies=[Depends(require_owner)])
def component_terms(name: Literal["paddle", "manga"]):
    return ocr_components.terms(name)


@router.post("/components/{name}", dependencies=[Depends(require_owner)])
def install_component(name: Literal["paddle", "manga"], acceptedRevision: str = Body(embed=True)):
    try:
        ocr_components.install(name, acceptedRevision)
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    return ocr_components.status()


@router.post("/comic/repairs", summary="获取漫画文字背景修复图层")
def comic_repairs(ids: list[str] = Body(max_length=64)) -> dict[str, str]:
    return repair_tiles(ids)


@router.post("/manga", response_model=MangaOcrResponse, summary="识别日语漫画文本区域")
async def recognize_manga(request: MangaOcrRequest, connection: Request) -> MangaOcrResponse:
    """Run the blocking local model in a worker thread and keep FastAPI responsive."""
    stop = Event()
    task = asyncio.create_task(asyncio.to_thread(
        recognize_regions, request.image_base64, request.regions, stop,
    ))
    try:
        while not task.done():
            await asyncio.wait({task}, timeout=0.1)
            if await connection.is_disconnected():
                stop.set()
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
                return MangaOcrResponse(ok=False, error="已取消本页识别")
        regions = task.result()
        regions, engine = await refine(request, regions)
        return MangaOcrResponse(ok=True, regions=regions, engine=engine)
    except MangaOcrError as exc:
        return MangaOcrResponse(ok=False, error=str(exc))
    finally:
        stop.set()
        if not task.done():
            task.cancel()


@router.post(
    "/comic/detect",
    response_model=ComicDetectionResponse,
    summary="检测漫画文字与气泡区域",
)
async def detect_comic_regions(request: ComicDetectionRequest) -> ComicDetectionResponse:
    """Run RT-DETR in a worker thread because ONNX inference is blocking."""
    try:
        regions = await asyncio.to_thread(
            detect_regions,
            request.image_base64,
            request.source_lang,
        )
        return ComicDetectionResponse(ok=True, regions=regions)
    except ComicDetectorError as exc:
        return ComicDetectionResponse(ok=False, error=str(exc))
