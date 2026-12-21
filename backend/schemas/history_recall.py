from typing import Literal
from datetime import datetime

from pydantic import BaseModel, Field, AwareDatetime


class Conditions(BaseModel):
    start: AwareDatetime | None = None
    end: AwareDatetime | None = None
    domain: str = Field("", max_length=255)
    terms: list[str] = Field(default_factory=list, max_length=32)
    intent: Literal["find_page", "recent", "frequent", "engaged"] = "find_page"
    sites: bool = False


class Search(BaseModel):
    q: str = Field(max_length=512)
    tz: str = "UTC"
    browser: str = ""
    conditions: Conditions | None = None
    sort: Literal["auto", "relevance", "recent", "frequent", "engaged"] = "auto"
    enhanced: bool = False
    snapshot: int | None = Field(None, ge=0)
    offset: int = Field(0, ge=0)
    domainOnly: str = ""
    cursor: str = ""


class Context(BaseModel):
    visit: int
    limit: int = Field(20, ge=1, le=10000)
    browser: str = ""
    start: AwareDatetime | None = None
    end: AwareDatetime | None = None


class Grants(BaseModel):
    collections: bool = True
    rewrite: str = ""
    vector: str = ""
    rerank: str = ""


class Evidence(BaseModel):
    kind: str
    text: str


class Hit(BaseModel):
    id: int
    at: datetime
    browser: str
    transition: str | None
    title: str
    url: str
    domain: str
    count: int
    duration: int | None = None
    collected: bool
    evidence: list[Evidence]
    pages: int = 1


class Results(BaseModel):
    conditions: Conditions
    snapshot: int
    rows: list[Hit]
    total: int
    notices: list[str]
    used: list[str]
    cursor: str = ""
