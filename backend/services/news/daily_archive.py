"""按本机日历归档日报，阅读与生成分离。"""

import asyncio
import json
import logging
from datetime import date, datetime, timedelta

from schemas.news import DailyBrief, DailyEdition, DailySchedule
from services import storage
from services.news import agent, automation, daily, db

_running: set[str] = set()
_log = logging.getLogger(__name__)


def schedule() -> DailySchedule:
    with db.connect() as conn:
        row = conn.execute("SELECT value FROM news_agent_metadata WHERE key='daily_time'").fetchone()
    return DailySchedule(time=row[0]) if row else DailySchedule()


def set_schedule(settings: DailySchedule) -> DailySchedule:
    with db.connect() as conn:
        conn.execute("INSERT OR REPLACE INTO news_agent_metadata VALUES ('daily_time', ?)", (settings.time,))
    return settings


def read(day: date) -> DailyEdition:
    key = day.isoformat()
    edition = DailyEdition(day=key, time=schedule().time, generating=key in _running,
                           modelAvailable=agent._is_model_configured(storage.get_model_config()))
    with db.connect() as conn:
        row = conn.execute("SELECT * FROM news_daily_reports WHERE day=?", (key,)).fetchone()
    if not row:
        return edition
    brief = DailyBrief.model_validate_json(row["brief"])
    monitor_ids = json.loads(row["monitor_ids"])
    items = db.daily_report_items([s.id for s in brief.stories] + monitor_ids)
    for story in brief.stories:
        story.feedback = "like" if items.get(story.id, {}).get("user_feedback") == "like" else None
    # 监控始终排在末尾，不参与事件引用。
    for mid in monitor_ids:
        if mid in items:
            brief.stories.append(daily._story({"row": items[mid]}))
    edition.brief = brief
    edition.savedAt = row["saved_at"]
    edition.modelFailed = bool(row["model_failed"])
    return edition


def _save(brief: DailyBrief, failed: bool) -> None:
    monitor_ids = [s.id for s in brief.stories if s.section == "monitors"]
    report = brief.model_copy(update={
        "stories": [s for s in brief.stories if s.section != "monitors"], "autoGenerate": False,
    })
    with db.connect() as conn:
        conn.execute("""
            INSERT OR REPLACE INTO news_daily_reports (day,saved_at,brief,monitor_ids,model_failed)
            VALUES (?,?,?,?,?)
        """, (brief.day, datetime.now().astimezone().isoformat(timespec="microseconds"),
              report.model_dump_json(), json.dumps(monitor_ids), int(failed)))


def _allowed(day: date) -> bool:
    policy = db.background_policy()
    if policy == "off" or not automation.models_ready():
        return False
    # “只处理新内容”不应将授权前或授权当日混合的材料整批发送给模型。
    return policy == "all" or day > datetime.fromisoformat(policy).astimezone().date()


def _exists(key: str) -> bool:
    with db.connect() as conn:
        return conn.execute("SELECT 1 FROM news_daily_reports WHERE day=?", (key,)).fetchone() is not None


async def publish(day: date, *, automatic: bool) -> None:
    key = day.isoformat()
    if key in _running:
        return
    _running.add(key)
    try:
        if automatic and await asyncio.to_thread(_exists, key):
            return
        brief = await asyncio.to_thread(daily.build, day, fresh=True)
        failed = False
        enhanced = brief.canSummarize and await asyncio.to_thread(_allowed, day)
        if enhanced or (not automatic and brief.canSummarize):
            # 授权范围内的手动重生成沿用定时任务的复选逻辑。
            brief.autoGenerate = enhanced
            try:
                brief = await daily.generate(brief, automatic=enhanced, fresh=True)
            except Exception as exc:
                if not automatic:
                    raise
                _log.warning("日报模型处理失败，保留本地精选 (%s)", type(exc).__name__)
                failed = True
        await asyncio.to_thread(_save, brief, failed)
    finally:
        _running.discard(key)


def due(now: datetime) -> date | None:
    """错过多次时只补最近到期的一份，首次启用前的日期留给手动生成。"""
    today = now.date()
    with db.connect() as conn:
        settings = dict(conn.execute(
            "SELECT key,value FROM news_agent_metadata WHERE key IN ('daily_start','daily_time')"
        ))
        at = settings.get("daily_time", DailySchedule().time)
        target = today - timedelta(days=1 if now.strftime("%H:%M") >= at else 2)
        start = settings.get("daily_start")
        if not start:
            start = (today - timedelta(days=1)).isoformat()
            conn.execute("INSERT OR IGNORE INTO news_agent_metadata VALUES ('daily_start', ?)", (start,))
        if target.isoformat() < start:
            return None
        exists = conn.execute("SELECT 1 FROM news_daily_reports WHERE day=?", (target.isoformat(),)).fetchone()
        return None if exists else target


async def _next_due() -> date | None:
    try:
        return await asyncio.to_thread(due, datetime.now())
    except Exception as exc:
        _log.warning("日报时间检查失败，稍后重试 (%s)", type(exc).__name__)
        return None


async def start_worker() -> asyncio.Task[None]:
    """服务就绪前查清欠缺的日报，正文生成留在后台。"""
    initial = await _next_due()
    return asyncio.create_task(worker(initial), name="tabkeep-daily")


async def worker(day: date | None) -> None:
    while True:
        try:
            if day:
                await publish(day, automatic=True)
        except Exception as exc:
            _log.warning("日报未能归档 (%s)", type(exc).__name__)
        await asyncio.sleep(30)
        day = await _next_due()
