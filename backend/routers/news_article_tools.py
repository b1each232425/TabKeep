"""资讯阅读页的翻译、划词解释和收藏转笔记入口。"""

from fastapi import APIRouter, Depends

from schemas.news_article_tools import (
    ArticleText, ExplanationRequest, FavoriteNoteRequest, FavoriteNoteResult, TranslationRequest,
)
from services.news import article_tools
from services.news.web_auth import require_news_access

router = APIRouter(prefix="/article-tools", dependencies=[Depends(require_news_access)])


@router.post("/translate")
async def translate_article(payload: TranslationRequest) -> ArticleText:
    return ArticleText(text=await article_tools.translate(payload.itemId))


@router.post("/explain")
async def explain_selection(payload: ExplanationRequest) -> ArticleText:
    return ArticleText(text=await article_tools.explain(payload.text))


@router.post("/note")
def save_favorite_note(payload: FavoriteNoteRequest) -> FavoriteNoteResult:
    return article_tools.save_favorite_note(payload.url)
