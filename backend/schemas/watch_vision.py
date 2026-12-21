"""浏览器本地裁剪的编号指标图。"""
from typing import Annotated

from pydantic import BaseModel, Field


class MetricImage(BaseModel):
    rows: int = Field(default=1, ge=1, le=2, strict=True)
    rows: int = Field(default=1, ge=1, le=2, strict=True)
    field: str = Field(min_length=1, max_length=40)
    image: str = Field(max_length=750_000)
    values: list[Annotated[str, Field(min_length=1, max_length=30)]] = Field(min_length=1, max_length=28)


class MetricChoice(BaseModel):
    index: int | None = None
