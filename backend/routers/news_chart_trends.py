"""从已有的公开榜单查看跨平台热点，不触发平台请求。"""

from fastapi import APIRouter, Depends

from schemas.news_chart_trends import ChartTrends, ChartTrendsRequest
from services.news import chart_trends
from services.news.web_auth import require_news_access

router = APIRouter(dependencies=[Depends(require_news_access)])


@router.post("/chart-trends")
def get_chart_trends(payload: ChartTrendsRequest) -> ChartTrends:
    return chart_trends.compare(payload)
