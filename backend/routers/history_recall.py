from fastapi import APIRouter, Depends, HTTPException

from schemas.history_sessions import SessionArchive, SessionDetail, SessionPage, SessionSelection
from schemas.tab_group import TabGroupTab
from services import tab_groups
from services.history_recall import sessions

from schemas.history_recall import Context, Grants, Results, Search
from services.auth import require_api_token
from services.history_recall import models, service

router = APIRouter(prefix="/history/recall", dependencies=[Depends(require_api_token)])
router.post("/search", response_model=Results)(service.search)
router.post("/context")(service.context)
router.post("/collection")(service.collection)
router.get("/status")(service.status)
router.post("/sessions", response_model=SessionPage)(sessions.search)
router.get("/sessions/{anchor}", response_model=SessionDetail)(sessions.detail)
router.post("/sessions/rename")(sessions.rename)
router.post("/sessions/regroup")(sessions.regroup)
router.post("/sessions/selection")(sessions.selected)


@router.post("/sessions/archive")
def archive_session(body: SessionArchive) -> dict[str, str]:
    rows = sessions.selected(body)
    if any(len(r.url) > 8192 for r in rows):
        raise HTTPException(400, "所选网址过长，请取消选择后重试。")
    tabs = [TabGroupTab(url=r.url, title=r.title[:2048], index=i) for i, r in enumerate(rows)]
    try:
        return {"id": tab_groups.save_history_group(body.client, body.title.strip(), tabs)}
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


@router.get("/settings")
def read_settings() -> dict:
    return models.settings()


@router.post("/settings")
def save_settings(change: Grants) -> dict:
    return models.settings(change)


@router.put("/settings")
def update_grant(change: Grants, revision: int) -> dict:
    return models.settings(change, revision=revision)
