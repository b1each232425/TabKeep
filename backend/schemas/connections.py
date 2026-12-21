from typing import Literal
from pydantic import BaseModel, Field


class BackgroundPolicy(BaseModel):
    mode: Literal["off", "new", "all"]


class NewsBackgroundStatus(BackgroundPolicy):
    queued: int
    canManage: bool


class PairRequest(BaseModel):
    browser: Literal["chrome", "edge"]


class LegacyPair(PairRequest):
    digest: str = Field(pattern=r"^[0-9a-f]{64}$")


class CloseResult(PairRequest):
    status: Literal["saved", "closed", "incomplete"]
    closed: int = Field(ge=0)
    total: int = Field(gt=0)
