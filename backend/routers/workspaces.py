from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query

from schemas.workspaces import Snapshot
from services import workspaces
from services.auth import require_api_token

router = APIRouter(prefix="/workspaces", dependencies=[Depends(require_api_token)])


@router.get("")
def versions(limit: Annotated[int | None, Query(ge=1, le=2**63 - 1)] = None) -> list[dict]:
    return workspaces.versions(limit)


@router.get("/{key}/{version}")
def read(key: str, version: int) -> Snapshot:
    snapshot = workspaces.read(key, version)
    if not snapshot:
        raise HTTPException(404, "版本已不存在，请刷新")
    return snapshot


def change(snapshot: Snapshot | None, key: str = "", version: int = 0, automatic: bool = False) -> dict:
    try:
        return workspaces.change(snapshot, key, version, automatic)
    except workspaces.Conflict as exc:
        raise HTTPException(409, str(exc)) from exc


@router.post("")
def create(snapshot: Snapshot) -> dict:
    return change(snapshot)


@router.post("/{key}/{version}")
def update(key: str, version: int, snapshot: Snapshot) -> dict:
    return change(snapshot, key, version)


@router.post("/{key}/{version}/auto")
def autosave(key: str, version: int, snapshot: Snapshot) -> dict:
    return change(snapshot, key, version, automatic=True)


@router.delete("/{key}/{version}")
def remove(key: str, version: int) -> dict:
    return change(None, key, version)
