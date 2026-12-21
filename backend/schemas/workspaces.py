from typing import Literal
from urllib.parse import urlsplit

from pydantic import BaseModel, Field, field_validator, model_validator


class Group(BaseModel):
    title: str = Field(max_length=4096)
    color: Literal["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"]
    collapsed: bool


class Page(BaseModel):
    url: str = Field(max_length=32768)
    title: str = Field(max_length=8192)
    pinned: bool
    active: bool
    group: int = Field(ge=-1)
    lastVisitedAt: int | None = Field(default=None, gt=0, le=2**53 - 1)

    @field_validator("url")
    @classmethod
    def check_url(cls, value: str) -> str:
        url = urlsplit(value)
        if url.scheme not in ("http", "https") or not url.hostname or url.username or url.password:
            raise ValueError("仅支持普通网页")
        return value


class Window(BaseModel):
    focused: bool
    groups: list[Group]
    tabs: list[Page] = Field(min_length=1)

    @model_validator(mode="after")
    def check_groups(self) -> "Window":
        if any(t.group >= len(self.groups) or (t.pinned and t.group >= 0) for t in self.tabs):
            raise ValueError("标签组无效")
        return self


class Snapshot(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    browser: Literal["edge", "chrome"]
    windows: list[Window] = Field(min_length=1)

    @field_validator("name")
    @classmethod
    def check_name(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("请填写名称")
        return value.strip()
