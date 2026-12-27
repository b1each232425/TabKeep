"""各动态来源的独立阅读与价格提醒设置。"""

from typing import Literal

from pydantic import BaseModel, Field


class TrackingOptions(BaseModel):
    githubMode: Literal["default", "releases", "daily"] = "default"
    hidePrereleases: bool = False
    mergeCommits: bool = False
    skipReadme: bool = False
    version: str = Field(default="", max_length=100)
    baseModel: str = Field(default="", max_length=100)
    targetCents: int | None = Field(default=None, ge=0, le=100_000_000, strict=True)
    alertOnDrop: bool = False


class PricePoint(BaseModel):
    at: str
    cents: int


class TrackingDetails(BaseModel):
    options: TrackingOptions
    prices: list[PricePoint]
    baseModels: list[str]
    versions: list[str]


class PriceAlert(BaseModel):
    sourceId: str
    itemId: str
    title: str


class PriceAcknowledgment(BaseModel):
    itemIds: list[str] = Field(min_length=1, max_length=20)


class PriceAckResult(BaseModel):
    ok: bool
