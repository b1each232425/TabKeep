"""订阅管理使用独立数据和模拟采集任务。"""

import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient

from main import app
from services import storage
from services.news import collector, db
from tests.helpers import IsolatedBackendState


class SourceScheduleTests(unittest.TestCase):
    def setUp(self) -> None:
        state = IsolatedBackendState("news-schedule-" + self._testMethodName)
        state.setup()
        self.addCleanup(state.teardown)
        storage._state["apiToken"] = "schedule-test"
        db.init_db()
        self.client = TestClient(app, headers={"X-TabKeep-Token": "schedule-test"})
        self.addCleanup(self.client.close)
        stamp = "2026-02-10T09:00:00Z"
        for key in ("rss", "github", "steam", "web_monitor"):
            url = f"https://{key}.example.org"
            db.create_source(key, url, key, stamp, key)
            db.complete_fetch(key, None, None, None, stamp, [
                dict(id=key, dedupe_key=key, title=key, content="本地正文", author=None, url=url, published_at=stamp)
            ])

    def due(self) -> set[str]:
        return set(db.list_due_source_ids("2026-02-10T09:00:00Z", "2026-02-09T10:00:00Z", "2026-02-10T10:00:00Z"))

    def test_pause_survives_startup_with_history_and_resumes(self) -> None:
        self.assertEqual(self.due(), {"rss"})
        path = "/news/sources/schedule"
        ids = ["rss", "steam", "rss"]
        result = self.client.post(path, json=dict(sourceIds=ids, paused=True, minutes=60))
        self.assertEqual(result.json(), {"updated": 2})
        db.init_db()
        self.assertEqual(self.due(), set())
        sources = self.client.get("/news/sources").json()["items"]
        paused = {s["id"] for s in sources if s["refreshPaused"] and s["refreshMinutes"] == 60}
        self.assertEqual(paused, {"rss", "steam"})
        self.assertEqual(self.client.get("/news/items?sourceId=rss").json()["total"], 1)
        self.client.post(path, json=dict(sourceIds=ids, paused=False))
        self.assertEqual(self.due(), {"rss", "steam"})
        self.client.post(path, json=dict(sourceIds=ids, minutes=0))
        self.assertEqual(self.due(), {"rss"})

    def test_batch_validation_and_rollback(self) -> None:
        path = "/news/sources/schedule"
        for payload in [dict(sourceIds=[]), dict(sourceIds=["rss"]), dict(sourceIds=["rss"], minutes=-1),
                        dict(sourceIds=["rss"], minutes=5), dict(sourceIds=["rss"], paused="false")]:
            self.assertEqual(self.client.post(path, json=payload).status_code, 422)
        db.delete_source_subscription("steam")
        for invalid in ("web_monitor", "missing", "steam"):
            result = self.client.post(path, json=dict(sourceIds=["rss", invalid], paused=True))
            self.assertEqual(result.status_code, 409)
            self.assertEqual(self.due(), {"rss"})

    def test_intervals_apply_to_last_attempt(self) -> None:
        db.update_source_schedule(["github", "rss"], None, 30)
        db.record_failure("rss", "2026-02-10T09:30:01Z", "连接超时")
        self.assertEqual(self.due(), {"github"})
        db.update_source_schedule(["github"], None, 360)
        self.assertFalse(self.due())

    def test_tracking_retries_survive_restart_and_stop_after_three(self) -> None:
        now = datetime(2026, 2, 10, 9, tzinfo=timezone.utc)

        def stamp(at: datetime) -> str:
            return at.isoformat().replace("+00:00", "Z")

        def due(at: datetime) -> bool:
            return "github" in db.list_due_source_ids(
                stamp(at - timedelta(hours=1)), stamp(at - timedelta(days=1)), stamp(at)
            )

        for minutes in (5, 30, 120, 1440):
            db.record_failure("github", stamp(now), "网络错误", transient=True)
            db.init_db()
            now += timedelta(minutes=minutes)
            self.assertFalse(due(now - timedelta(seconds=1)))
            self.assertTrue(due(now))
        db.record_failure("github", stamp(now), "网络错误", transient=True)
        self.assertTrue(due(now + timedelta(minutes=5)))

    def test_retry_reset_and_custom_frequency(self) -> None:
        stamp = "2026-02-10T09:55:00Z"
        for key in ("rss", "steam", "github"):
            db.record_failure(key, stamp, "网络错误", transient=True)
        self.assertEqual(self.due(), {"steam", "github"})
        db.complete_fetch("steam", None, None, None, stamp, [])
        db.complete_unchanged("github", None, None, stamp)
        self.assertFalse(self.due())
        db.record_failure("github", stamp, "网络错误", transient=True)
        self.assertEqual(self.due(), {"github"})
        db.record_failure("github", stamp, "需要授权")
        self.assertFalse(self.due())
        db.update_source_schedule(["steam"], None, 60)
        for _ in range(3):
            db.record_failure("steam", "2026-02-10T09:00:00Z", "断连", transient=True)
        self.assertEqual(self.due(), {"steam"})

    def test_pause_or_delete_cancels_scheduled_retry(self) -> None:
        stamp = "2026-02-10T09:55:00Z"
        db.record_failure("rss", stamp, "常规失败")
        for key in ("steam", "github"):
            db.record_failure(key, stamp, "断连", transient=True)
        db.update_source_schedule(["steam"], True, None)
        db.delete_source_subscription("github")
        self.assertFalse(self.due())
        # 暂停前已经发出的请求即使稍后失败，也不能重新排队。
        db.record_failure("steam", stamp, "断连", transient=True)
        db.update_source_schedule(["steam"], False, None)
        db.restore_source_subscription("github")
        self.assertFalse(self.due())

    def test_manager_shows_only_the_next_planned_attempt(self) -> None:
        def row() -> dict[str, object]:
            sources = self.client.get("/news/sources").json()["items"]
            return next(item for item in sources if item["id"] == "github")

        stamp = "2026-02-10T23:58:30Z"
        for expected in ("00:03:30", "00:28:30", "01:58:30"):
            db.record_failure("github", stamp, "断连", transient=True)
            item = row()
            self.assertEqual(item["nextRetryAt"], "2026-02-11T" + expected + "Z")
            self.assertIsNone(item["nextRefreshAt"])
        db.update_source_schedule(["github"], None, 60)
        self.assertIsNone(row()["nextRetryAt"])
        self.assertEqual(row()["nextRefreshAt"], "2026-02-11T00:58:30Z")
        db.update_source_schedule(["github"], True, None)
        self.assertIsNone(row()["nextRefreshAt"])
        self.assertIsNone(row()["nextRetryAt"])
        db.update_source_schedule(["github"], False, 0)
        db.record_failure("github", stamp, "需要登录")
        self.assertIsNone(row()["nextRetryAt"])
        self.assertEqual(row()["nextRefreshAt"], "2026-02-11T23:58:30Z")
        db.complete_unchanged("github", None, None, stamp)
        self.assertIsNone(row()["nextRetryAt"])
        self.assertIsNone(row()["nextRefreshAt"])

    def test_retry_intersection_and_bulk_refresh(self) -> None:
        for key in ("rss", "steam", "web_monitor"):
            db.record_failure(key, "2026-02-10T09:30:00Z", "连接超时")
        db.update_source_schedule(["steam"], True, None)
        with patch.object(collector, "refresh_sources", new_callable=AsyncMock, return_value=[]) as refresh:
            result = self.client.post("/news/sources/retry", json={
                "sourceIds": ["rss", "rss", "github", "steam", "missing", "web_monitor"]})
            self.assertEqual(result.status_code, 200)
            refresh.assert_awaited_once_with(["rss"])
            self.client.post("/news/refresh?sourceType=steam&sourceType=github")
            refresh.assert_awaited_with(["github"])
            self.client.post("/news/refresh")
            self.assertNotIn("steam", refresh.await_args.args[0])

    def test_article_and_access(self) -> None:
        response = self.client.get("/news/daily/item/rss")
        self.assertEqual(response.json()["item"]["content"], "本地正文")
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertIsNone(self.client.get("/news/daily/item/web_monitor").json()["item"])
        self.assertIsNone(self.client.get("/news/daily/item/missing").json()["item"])
        anonymous = TestClient(app)
        self.addCleanup(anonymous.close)
        self.assertEqual(anonymous.get("/news/daily/item/rss").status_code, 401)
        for path in ("/news/sources/schedule", "/news/sources/retry"):
            self.assertEqual(anonymous.post(path, json=dict(sourceIds=["rss"], paused=True)).status_code, 401)
