"""按具体动态来源读取或修改追踪设置。"""

from fastapi import APIRouter, Depends

from schemas.news_tracking_rules import PriceAckResult, PriceAcknowledgment, PriceAlert, TrackingDetails, TrackingOptions
from services.auth import require_api_token
from services.news import db, tracking_rules
from services.news.web_auth import require_news_access

router = APIRouter()


@router.get("/sources/{source_id}/tracking", dependencies=[Depends(require_news_access)])
def tracking_details(source_id: str) -> TrackingDetails:
    with db.connect() as connection:
        return tracking_rules.details(connection, source_id)


@router.post("/sources/{source_id}/tracking", dependencies=[Depends(require_news_access)])
def save_tracking_rules(source_id: str, options: TrackingOptions) -> TrackingDetails:
    with db.connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        tracking_rules.save(connection, source_id, options)
        return tracking_rules.details(connection, source_id)


@router.post("/tracking/price-alerts/claim", dependencies=[Depends(require_api_token)])
def claim_price_alerts() -> list[PriceAlert]:
    with db.connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        return tracking_rules.claim_price_alerts(connection)


@router.post("/tracking/price-alerts/ack", dependencies=[Depends(require_api_token)])
def ack_price_alerts(payload: PriceAcknowledgment) -> PriceAckResult:
    with db.connect() as connection:
        tracking_rules.ack_price_alerts(connection, payload.itemIds)
    return PriceAckResult(ok=True)
