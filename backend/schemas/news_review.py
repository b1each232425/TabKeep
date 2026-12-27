"""日报与周回顾归档接口。"""
from datetime import date
from typing import Literal

from pydantic import BaseModel, Field

from schemas.news import DailyRelated

Period = Literal["day", "week"]


class ReportSource(BaseModel):
    id: str
    title: str
    source: str
    url: str | None


class ReportEntry(BaseModel):
    day: str
    title: str
    summary: str
    sources: list[ReportSource]
    previous: DailyRelated | None = None


class ReportEvent(BaseModel):
    section: Literal["focus", "projects", "progress"]
    entries: list[ReportEntry]


class Review(BaseModel):
    title: str
    start: str
    end: str
    days: list[str]
    events: list[ReportEvent]
    revision: str


class NotebookTarget(BaseModel):
    key: str
    label: str


class SaveReview(BaseModel):
    day: date
    period: Period
    revision: str = Field(min_length=1, max_length=128)
    destination: str = Field(min_length=1, max_length=64)


class SavedReview(BaseModel):
    destination: str
    duplicate: bool
