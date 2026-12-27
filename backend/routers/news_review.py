"""只读日报汇总和用户明确触发的导出。"""
from datetime import date

from fastapi import APIRouter, Depends, Response
from fastapi.responses import PlainTextResponse

from schemas.news_review import NotebookTarget, Period, Review, SavedReview, SaveReview
from services.news import review, review_notes
from services.news.web_auth import require_news_access

router = APIRouter(prefix="/daily/review", dependencies=[Depends(require_news_access)])


@router.get("")
def weekly(day: date, response: Response) -> Review:
    response.headers["Cache-Control"] = "no-store"
    return review.read(day, "week")


@router.get("/markdown")
def download(day: date, period: Period, revision: str) -> PlainTextResponse:
    report = review.read(day, period, revision)
    return PlainTextResponse(review.markdown(report), media_type="text/markdown", headers={
        "Cache-Control": "no-store",
        "Content-Disposition": f'attachment; filename="TabKeep-{period}-{report.start}.md"',
    })


@router.get("/notebooks")
async def notebooks(response: Response) -> list[NotebookTarget]:
    response.headers["Cache-Control"] = "no-store"
    _, options = await review_notes.targets()
    return [info for info, _, _ in options]


@router.post("/save")
async def save(payload: SaveReview) -> SavedReview:
    return await review_notes.save(payload)
