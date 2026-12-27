"""当前在线浏览器的标签快照，仅保留在内存中。"""
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, Header

from routers import tab_groups
from schemas.tab import TabData
from services.auth import require_api_token

router = APIRouter(prefix="/tabs", tags=["标签管理"], dependencies=[Depends(require_api_token)])
_legacy: list[TabData] = []


@router.post("/", summary="接收 Extension 发送的标签数据")
async def receive_tabs(
    tabs: list[TabData],
    instance: str = "",
    session: str = "",
    x_tabkeep_token: str = Header(default=""),
) -> dict[str, int]:
    if instance or session:
        tab_groups.update_open_tabs(instance, session, x_tabkeep_token, tabs)
        _legacy.clear()
    else:
        # 兼容没有实例信息的旧扩展。
        _legacy[:] = tabs
    return {"received": len(tabs), "total": len(await get_tabs())}


@router.get("/", summary="获取所有在线浏览器的标签数据")
async def get_tabs() -> list[TabData]:
    snapshots = tab_groups.open_tab_snapshots()
    return [tab for snapshot in snapshots for tab in snapshot] if snapshots else _legacy.copy()


@router.get("/summary", summary="概览中的标签页总数和网页域名分布")
async def tab_summary() -> dict[str, int | dict[str, int]]:
    # 概览不需要页面标题、完整链接、图标。非网页标签只计入总数。
    tabs = await get_tabs()
    hosts: dict[str, int] = {}
    for tab in tabs:
        try:
            parsed = urlsplit(tab.url)
            host = (parsed.hostname or "").rstrip(".")
        except ValueError:
            continue
        if parsed.scheme in {"http", "https"} and host:
            hosts[host] = hosts.get(host, 0) + 1
    return {"total": len(tabs), "hosts": hosts}
