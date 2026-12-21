from pydantic import AwareDatetime, BaseModel, Field


class SessionQuery(BaseModel):
    browser: str = ""
    q: str = Field("", max_length=256)
    start: AwareDatetime | None = None
    end: AwareDatetime | None = None
    anchor: int | None = Field(None, gt=0)
    offset: int = Field(0, ge=0)
    rebuild: bool = False
    singles: bool = False


class SessionEdit(BaseModel):
    anchor: int = Field(gt=0)
    title: str = Field(max_length=120)


class SessionSelection(BaseModel):
    anchor: int = Field(gt=0)
    visits: list[int] = Field(min_length=1, max_length=500)


class SessionGrouping(SessionSelection):
    reset: bool = False


class SessionArchive(SessionSelection):
    client: str = Field(min_length=1, max_length=128)
    title: str = Field(min_length=1, max_length=120)


class Summary(BaseModel):
    id: int
    title: str
    browser: str
    start: str
    end: str
    pages: int
    domains: int
    count: int
    activeMs: int | None


class SessionPage(BaseModel):
    items: list[Summary]
    total: int


class SessionVisit(BaseModel):
    id: int
    at: str
    title: str
    domain: str
    browser: str
    url: str
    transition: str | None
    related: bool
    pageKey: int


class SessionDetail(BaseModel):
    manual: bool
    summary: Summary
    visits: list[SessionVisit]
