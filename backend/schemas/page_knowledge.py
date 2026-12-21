from pydantic import BaseModel, Field


class PageKnowledgeRequest(BaseModel):
    title: str = Field(default="", max_length=2048)
    url: str = Field(max_length=32768)
    content: str = Field(default="", max_length=201000)


class PageMatch(BaseModel):
    id: str
    title: str
    source: str
    excerpt: str
    reason: str
    url: str = ""
    target: str = ""


class Passage(BaseModel):
    text: str
    coveredBy: str = ""
    heading: bool = False
    similarBy: str = ""
    previous: str = ""


class PageKnowledge(BaseModel):
    state: str = "ready"
    matches: list[PageMatch] = Field(default_factory=list)
    passages: list[Passage] = Field(default_factory=list)
