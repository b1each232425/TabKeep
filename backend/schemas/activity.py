from typing import Literal
from pydantic import BaseModel, Field


class Preferences(BaseModel):
    enabled: bool = False
    idle: Literal[1, 5, 10, 15] = 5
    media: bool = True
    merge: bool = True


class Segment(BaseModel):
    id: str = Field(max_length=80)
    start: int
    end: int
    url: str = Field(max_length=32768)
    media: bool = False


class Batch(BaseModel):
    client: str = Field(max_length=80)
    browser: Literal["chrome", "edge"]
    available: bool
    segments: list[Segment] = Field(max_length=500)
    checks: list[int] = Field(default_factory=list, max_length=500)


class Category(BaseModel):
    domain: str = Field(min_length=1, max_length=255)
    name: str = Field(max_length=64)
