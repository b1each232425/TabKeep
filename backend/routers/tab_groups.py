import asyncio
from uuid import uuid4
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, WebSocket, WebSocketDisconnect

from schemas.tab import TabData
from schemas.tab_group import (
    TabGroupArchiveList,
    TabGroupCommandResponse,
    TabGroupCommandStatus,
    TabGroupDeleteResponse,
    TabGroupRestoreRequest,
    TabGroupSnapshotRequest,
    TabGroupSnapshotResponse,
)
from services import storage, tab_groups
from services.auth import is_auth_disabled, require_api_token, valid_token, token_digest


router = APIRouter(prefix="/tab-groups", tags=["标签归档"])
_connections: dict[str, WebSocket] = {}
_sessions: dict[str, str] = {}
_ready_instances: set[str] = set()
_complete_instances: set[str] = set()
_connections_lock = asyncio.Lock()
_tools: dict[str, tuple[WebSocket, asyncio.Future]] = {}


def update_open_tabs(instance: str, session: str, token: str, tabs: list[TabData]) -> None:
    """快照跟随连接生命周期，拒绝旧会话或其他配对的迟到请求。"""
    socket = _connections.get(instance)
    if socket is None or _sessions.get(instance) != session:
        raise HTTPException(409, "浏览器连接已变化，请重新同步")
    if not is_auth_disabled() and socket.state.credential != token_digest(token):
        raise HTTPException(403, "浏览器连接与授权不匹配")
    socket.state.open_tabs = tabs


def open_tab_snapshots() -> list[list[TabData]]:
    return [ws.state.open_tabs for ws in _connections.values() if hasattr(ws.state, "open_tabs")]


async def disconnect_pair(key: str) -> None:
    async with _connections_lock:
        sockets = [ws for ws in _connections.values() if ws.state.credential == key]
    for ws in sockets:
        try:
            await ws.close(code=4401)
        except RuntimeError:
            pass


def connected_pairs() -> set[str]:
    return {ws.state.credential for ws in _connections.values()}


@router.get("/clients", dependencies=[Depends(require_api_token)])
async def clients() -> list[dict[str, str]]:
    return [{"id": key, "browser": _browser_names[key],
             "version": getattr(_connections[key].state, "extension_version", "")} for key in _ready_instances
            if key in _browser_names]


_browser_names: dict[str, str] = {}


@router.get("/open-tabs", dependencies=[Depends(require_api_token)])
async def searchable_tabs():
    return [
        {"client": client, "browser": _browser_names.get(client, ""), "id": tab.id,
         "title": tab.title, "url": tab.url}
        for client, ws in _connections.items() if client in _ready_instances
        for tab in getattr(ws.state, "open_tabs", [])
    ]


@router.post("/tools/{client}", dependencies=[Depends(require_api_token)])
async def tab_tool(client: str, body: dict):
    socket = _connections.get(client)
    if not socket or client not in _ready_instances:
        raise HTTPException(409, "请连接浏览器扩展后刷新")
    key = str(uuid4())
    future = asyncio.get_running_loop().create_future()
    _tools[key] = (socket, future)
    try:
        await socket.send_json({"type": "tab_tool", "key": key, "body": body})
        return await asyncio.wait_for(future, 45)
    except (asyncio.TimeoutError, RuntimeError, WebSocketDisconnect, OSError):
        raise HTTPException(504, "未收到浏览器确认，请刷新查看操作结果")
    finally:
        _tools.pop(key, None)


async def _send_pending(
    browser_instance_id: str,
    websocket: WebSocket,
    browser_session_id: str,
    inventory_complete: bool,
) -> None:
    for command in tab_groups.pending_commands(
        browser_instance_id,
        browser_session_id=browser_session_id,
        inventory_complete=inventory_complete,
    ):
        await websocket.send_json({"type": "command", "command": command})


@router.get("", response_model=TabGroupArchiveList, dependencies=[Depends(require_api_token)])
async def list_tab_groups() -> TabGroupArchiveList:
    async with _connections_lock:
        complete_instances = set(_complete_instances)
    items = [
        archive.model_copy(
            update={"browserReady": archive.browserInstanceId in complete_instances}
        )
        for archive in tab_groups.list_archives(include_variants=True)
    ]
    visible: list = []
    groups: dict = {}
    for item in items:
        key = (item.browser, item.title)
        if item.title != "未命名标签组" and key in groups:
            groups[key].variants.append(item)
        else:
            visible.append(item)
            groups[key] = item
    return TabGroupArchiveList(
        items=visible,
        browsers=tab_groups.list_browser_statuses(complete_instances),
    )


@router.get(
    "/commands/{command_id}",
    response_model=TabGroupCommandStatus,
    dependencies=[Depends(require_api_token)],
)
async def get_tab_group_command_status(command_id: str) -> TabGroupCommandStatus:
    status = tab_groups.get_command_status(command_id)
    if status is None:
        raise HTTPException(status_code=404, detail="标签组命令不存在")
    return TabGroupCommandStatus(**status)


@router.post(
    "/snapshot",
    response_model=TabGroupSnapshotResponse,
    dependencies=[Depends(require_api_token)],
)
async def sync_tab_groups(req: TabGroupSnapshotRequest) -> TabGroupSnapshotResponse:
    async with _connections_lock:
        current_session_id = _sessions.get(req.browserInstanceId)
        is_connected = req.browserInstanceId in _connections
    if is_connected and current_session_id != req.browserSessionId:
        raise HTTPException(status_code=409, detail="浏览器会话已更新，请重新同步标签组")
    assignments = tab_groups.sync_snapshot(req)
    return TabGroupSnapshotResponse(assignments=assignments)


@router.post(
    "/{archive_id}/restore",
    response_model=TabGroupCommandResponse,
    status_code=202,
    dependencies=[Depends(require_api_token)],
)
async def restore_tab_group(
    archive_id: str,
    req: TabGroupRestoreRequest,
) -> TabGroupCommandResponse:
    archive = tab_groups.get_archive(archive_id)
    if archive is None:
        raise HTTPException(status_code=404, detail="标签归档不存在")

    browser_instance_id = str(archive["browserInstanceId"])
    async with _connections_lock:
        websocket = _connections.get(browser_instance_id)
        current_session_id = _sessions.get(browser_instance_id, "")
        is_ready = browser_instance_id in _ready_instances
        inventory_complete = browser_instance_id in _complete_instances
    if (
        websocket is None
        or not is_ready
        or not inventory_complete
        or not tab_groups.instance_is_online(browser_instance_id)
    ):
        raise HTTPException(status_code=409, detail="来源浏览器未连接或仍在同步标签组")

    command_id = tab_groups.create_command(
        browser_instance_id=browser_instance_id,
        archive_id=archive_id,
        kind="restore",
        target=req.target,
        payload=tab_groups.archive_to_command_payload(archive),
    )
    try:
        await _send_pending(browser_instance_id, websocket, current_session_id, True)
    except (RuntimeError, WebSocketDisconnect):
        async with _connections_lock:
            if _connections.get(browser_instance_id) is websocket:
                _connections.pop(browser_instance_id, None)
                _sessions.pop(browser_instance_id, None)
                _ready_instances.discard(browser_instance_id)
                _complete_instances.discard(browser_instance_id)
        tab_groups.mark_instance_offline(browser_instance_id)
    return TabGroupCommandResponse(commandId=command_id, status="queued")


@router.post(
    "/{archive_id}/stash",
    response_model=TabGroupCommandResponse,
    status_code=202,
    dependencies=[Depends(require_api_token)],
)
async def stash_tab_group(archive_id: str) -> TabGroupCommandResponse:
    archive = tab_groups.get_archive(archive_id)
    if archive is None:
        raise HTTPException(status_code=404, detail="标签归档不存在")
    if not bool(archive["isOpen"]):
        raise HTTPException(status_code=409, detail="这个标签组已经收纳")

    browser_instance_id = str(archive["browserInstanceId"])
    async with _connections_lock:
        websocket = _connections.get(browser_instance_id)
        current_session_id = _sessions.get(browser_instance_id, "")
        is_ready = browser_instance_id in _ready_instances
        inventory_complete = browser_instance_id in _complete_instances
    if (
        websocket is None
        or not is_ready
        or not inventory_complete
        or not tab_groups.instance_is_online(browser_instance_id)
    ):
        raise HTTPException(status_code=409, detail="来源浏览器未连接或仍在同步标签组")

    command_id = tab_groups.create_command(
        browser_instance_id=browser_instance_id,
        archive_id=archive_id,
        kind="stash",
        target=None,
        payload=tab_groups.archive_to_command_payload(archive),
    )
    try:
        await _send_pending(browser_instance_id, websocket, current_session_id, True)
    except (RuntimeError, WebSocketDisconnect):
        async with _connections_lock:
            if _connections.get(browser_instance_id) is websocket:
                _connections.pop(browser_instance_id, None)
                _sessions.pop(browser_instance_id, None)
                _ready_instances.discard(browser_instance_id)
                _complete_instances.discard(browser_instance_id)
        tab_groups.mark_instance_offline(browser_instance_id)
    return TabGroupCommandResponse(commandId=command_id, status="queued")


@router.delete(
    "/{archive_id}",
    response_model=TabGroupDeleteResponse,
    dependencies=[Depends(require_api_token)],
)
async def delete_tab_group(archive_id: str) -> TabGroupDeleteResponse:
    deleted, status, command_id = tab_groups.delete_archive(archive_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="标签归档不存在")
    if command_id:
        browser_instance_id = tab_groups.browser_instance_id_for_command(command_id)
        if browser_instance_id:
            async with _connections_lock:
                websocket = _connections.get(browser_instance_id)
                current_session_id = _sessions.get(browser_instance_id, "")
                is_ready = browser_instance_id in _ready_instances
                inventory_complete = browser_instance_id in _complete_instances
            if websocket and is_ready:
                try:
                    await _send_pending(
                        browser_instance_id,
                        websocket,
                        current_session_id,
                        inventory_complete,
                    )
                except (RuntimeError, WebSocketDisconnect):
                    async with _connections_lock:
                        if _connections.get(browser_instance_id) is websocket:
                            _connections.pop(browser_instance_id, None)
                            _sessions.pop(browser_instance_id, None)
                            _ready_instances.discard(browser_instance_id)
                            _complete_instances.discard(browser_instance_id)
                    tab_groups.mark_instance_offline(browser_instance_id)
    return TabGroupDeleteResponse(
        deleted=True,
        status=status or "deleted",
        commandId=command_id,
    )


@router.websocket("/bridge")
async def tab_group_bridge(
    websocket: WebSocket,
    browser_instance_id: str = Query(alias="browserInstanceId", min_length=1, max_length=128),
) -> None:
    await websocket.accept()
    registered = False
    browser = "chrome"
    session_id = "unknown"
    try:
        try:
            auth = await asyncio.wait_for(websocket.receive_json(), timeout=8)
        except (asyncio.TimeoutError, ValueError):
            await websocket.close(code=4401)
            return
        if not isinstance(auth, dict) or auth.get("type") != "authenticate":
            await websocket.close(code=4401)
            return
        token = auth.get("token")
        if not is_auth_disabled() and not valid_token(token):
            await websocket.close(code=4401)
            return
        if auth.get("browserInstanceId") != browser_instance_id:
            await websocket.close(code=4400)
            return
        browser_value = auth.get("browser")
        if browser_value not in {"chrome", "edge"}:
            await websocket.close(code=4400)
            return
        browser = str(browser_value)
        session_id = str(auth.get("browserSessionId", ""))
        if not session_id or len(session_id) > 128:
            await websocket.close(code=4400)
            return

        async with _connections_lock:
            previous = _connections.get(browser_instance_id)
            reported = auth.get("extensionVersion")
            websocket.state.extension_version = reported[:32] if isinstance(reported, str) else ""
            websocket.state.credential = token_digest(token) if isinstance(token, str) else ""
            _connections[browser_instance_id] = websocket
            _browser_names[browser_instance_id] = browser
            _sessions[browser_instance_id] = session_id
            _ready_instances.discard(browser_instance_id)
            _complete_instances.discard(browser_instance_id)
        if previous and previous is not websocket:
            try:
                await previous.close(code=4001)
            except RuntimeError:
                pass
        tab_groups.set_instance_state(browser_instance_id, browser, session_id, True)
        registered = True
        await websocket.send_json({"type": "connected", "legacy": (
            not is_auth_disabled() and token == storage.get_api_token()
        )})

        while True:
            message: Any = await websocket.receive_json()
            if not is_auth_disabled() and not valid_token(token):
                await websocket.close(code=4401)
                return
            if not isinstance(message, dict):
                continue
            message_type = message.get("type")
            if message_type == "ready":
                inventory_complete = message.get("complete") is not False
                is_current_connection = False
                async with _connections_lock:
                    if _connections.get(browser_instance_id) is websocket:
                        is_current_connection = True
                        _ready_instances.add(browser_instance_id)
                        if inventory_complete:
                            _complete_instances.add(browser_instance_id)
                        else:
                            _complete_instances.discard(browser_instance_id)
                if not is_current_connection:
                    continue
                tab_groups.set_instance_inventory_complete(
                    browser_instance_id,
                    inventory_complete,
                )
                await _send_pending(
                    browser_instance_id,
                    websocket,
                    session_id,
                    inventory_complete,
                )
            elif message_type == "tab_tool_result":
                pending = _tools.get(str(message.get("key")))
                if pending and pending[0] is websocket and not pending[1].done():
                    pending[1].set_result(message.get("result"))
            elif message_type == "heartbeat":
                tab_groups.touch_instance(browser_instance_id)
                await websocket.send_json({"type": "heartbeat_ack"})
            elif message_type == "command_result":
                command_id = message.get("commandId")
                ok = message.get("ok") is True
                if isinstance(command_id, str):
                    accepted = tab_groups.complete_command(
                        command_id,
                        browser_instance_id=browser_instance_id,
                        ok=ok,
                        error=str(message.get("error", "")) or None,
                    )
                    await websocket.send_json(
                        {"type": "command_ack", "commandId": command_id, "accepted": accepted}
                    )
    except WebSocketDisconnect:
        pass
    finally:
        if registered:
            async with _connections_lock:
                if _connections.get(browser_instance_id) is websocket:
                    _connections.pop(browser_instance_id, None)
                    _sessions.pop(browser_instance_id, None)
                    _ready_instances.discard(browser_instance_id)
                    _complete_instances.discard(browser_instance_id)
                    tab_groups.mark_instance_offline(browser_instance_id)
