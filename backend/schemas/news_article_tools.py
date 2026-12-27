"""阅读页主动触发的文章操作。"""

from pydantic import BaseModel, Field


class TranslationRequest(BaseModel):
    itemId: str = Field(min_length=1, max_length=256)


class ExplanationRequest(BaseModel):
    text: str = Field(min_length=1, max_length=1000)


class ArticleText(BaseModel):
    text: str


class FavoriteNoteRequest(BaseModel):
    url: str = Field(min_length=1, max_length=8192)


class FavoriteNoteResult(BaseModel):
    created: bool
    hasContent: bool
