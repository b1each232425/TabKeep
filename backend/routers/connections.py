"""本机配对。申请短时有效，授权列表只存扩展随机凭据的散列。"""
import secrets
import time
from fastapi import APIRouter, Depends, Header, HTTPException

from routers import tab_groups
from schemas.connections import BackgroundPolicy, CloseResult, LegacyPair, PairRequest
from services.news import db
from services import storage
from services.auth import is_auth_disabled, require_api_token, require_owner, token_digest, valid_token

router = APIRouter(prefix="/connections")
_pending: dict[str, tuple[float, str, dict[str, str]]] = {}
_last_close: dict = {}


def _expire() -> None:
    for key, (deadline, _, _) in list(_pending.items()):
        if deadline <= time.monotonic():
            del _pending[key]


@router.get("/background", dependencies=[Depends(require_owner)])
def background() -> dict:
    return db.background_status()


@router.post("/background", dependencies=[Depends(require_owner)])
def configure_background(body: BackgroundPolicy) -> dict:
    db.set_background_policy(body.mode)
    return db.background_status()


@router.post("/request")
async def request_pair(body: PairRequest, x_tabkeep_token: str = Header(),
                       origin: str | None = Header(default=None)) -> dict:
    if origin is not None and not origin.startswith("chrome-extension://"):
        raise HTTPException(403, "请从浏览器扩展发起配对")
    _expire()
    if len(x_tabkeep_token) != 64 or any(c not in "0123456789abcdef" for c in x_tabkeep_token):
        raise HTTPException(400, "请重新加载扩展")
    if valid_token(x_tabkeep_token):
        return {"connected": True}
    digest = token_digest(x_tabkeep_token)
    for _, existing, entry in _pending.values():
        if existing == digest:
            return {"code": entry["code"]}
    if len(_pending) >= 8:
        raise HTTPException(429, "配对申请过多，请两分钟后再试")
    entry = {"id": secrets.token_hex(12), "browser": body.browser,
             "code": f"{secrets.randbelow(1000000):06d}"}
    _pending[entry["id"]] = (time.monotonic() + 120, digest, entry)
    return {"code": entry["code"]}


@router.post("/upgrade", dependencies=[Depends(require_owner)])
async def upgrade(body: LegacyPair) -> dict:
    """桌面端为本机通信或旧版迁移登记独立凭据。"""
    if is_auth_disabled() or body.digest == token_digest(storage.get_api_token() or ""):
        raise HTTPException(400, "请重新配对")
    if body.digest not in storage.paired_browsers():
        storage.set_pairing(body.digest, {"id": secrets.token_hex(12), "browser": body.browser,
                                          "code": f"{secrets.randbelow(1000000):06d}"})
    # 一键连接成功后，废弃同一凭据之前的备用申请，避免撤销后仍能批准旧申请。
    for key, (_, digest, _) in list(_pending.items()):
        if digest == body.digest:
            del _pending[key]
    return {"ok": True}


@router.get("/verify", dependencies=[Depends(require_api_token)])
def verify() -> dict:
    return {"ok": True}


@router.get("", dependencies=[Depends(require_owner)])
async def connections() -> dict:
    _expire()
    connected = tab_groups.connected_pairs()
    pairs = storage.paired_browsers()
    return {"pending": [entry for _, _, entry in _pending.values()],
            "browsers": [{**entry, "online": key in connected} for key, entry in pairs.items()],
            "legacy": token_digest(storage.get_api_token() or "") in connected,
            "lastClose": _last_close or None}


@router.post("/{key}/approve", dependencies=[Depends(require_owner)])
async def approve(key: str) -> dict:
    _expire()
    if key not in _pending:
        raise HTTPException(404, "申请已过期，请在扩展中重新申请")
    _, digest, entry = _pending[key]
    storage.set_pairing(digest, entry)
    del _pending[key]
    return {"ok": True}


@router.delete("/{key}", dependencies=[Depends(require_owner)])
async def revoke(key: str) -> dict:
    _pending.pop(key, None)
    for digest, entry in storage.paired_browsers().items():
        if key == entry["id"]:
            storage.set_pairing(digest, None)
            await tab_groups.disconnect_pair(digest)
    return {"ok": True}


@router.post("/close-result", dependencies=[Depends(require_api_token)])
async def report(body: CloseResult) -> dict:
    _last_close.update(**body.model_dump(), time=int(time.time() * 1000))
    return {"ok": True}
