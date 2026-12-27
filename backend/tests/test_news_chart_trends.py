"""资讯看板只从已保存的公开榜单比对热点和排名。"""

import unittest
from datetime import date, datetime, time, timedelta
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import news
from services.news import board_store, db, web_sessions
from services.news.web_auth import NEWS_SESSION_COOKIE
from tests.helpers import IsolatedBackendState


class ChartTrendTests(unittest.TestCase):
    endpoint = "/news/chart-trends"
    day = date(2026, 1, 5)

    def setUp(self) -> None:
        workspace = IsolatedBackendState(f"chart-trends-{self._testMethodName}")
        workspace.setup()
        self.addCleanup(workspace.teardown)
        db.init_db()
        app = FastAPI()
        app.include_router(news.router)
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        self.addCleanup(web_sessions.restore_sessions, web_sessions.active_sessions())
        session = web_sessions.exchange_ticket(web_sessions.create_ticket())
        assert session is not None
        self.client.cookies.set(NEWS_SESSION_COOKIE, session)
        auth = patch("services.news.web_auth.is_auth_disabled", return_value=False)
        auth.start()
        self.addCleanup(auth.stop)
        chart = patch("services.news.hot_board.chart", side_effect=AssertionError("只能读取历史榜单"))
        self.remote = chart.start()
        self.addCleanup(chart.stop)
        self.addCleanup(self.remote.assert_not_called)

    def record(self, platform: str, days_ago: int, entries: list[tuple[str, str]], hour: int = 12) -> int:
        updated = int(datetime.combine(self.day - timedelta(days=days_ago), time(hour)).timestamp())
        board_store.record(platform, {"updated": updated, "items": [
            {"id": item_id, "title": title, "url": f"https://example.test/{platform}/{item_id}"}
            for item_id, title in entries
        ]})
        return updated

    def test_compare_per_platform_daily_rank_preserves_original_positions(self) -> None:
        self.record("weibo", 3, [("a", "初始标题")])
        self.record("weibo", 2, [("a", "新一代芯片发布")], hour=8)
        self.record("weibo", 2, [("b", "临时话题")], hour=16)
        self.record("weibo", 0, [("blocked", "屏蔽主题"), ("a", "#新一代 芯片发布#"), ("x", "新一代芯片发布")])
        self.record("baidu", 1, [("old", "新一代芯片发布")])
        self.record("baidu", 0, [("z", "新一代芯片发布！"), ("blocked", "屏蔽主题")])
        self.record("zhihu", 0, [("x", "新一代芯片发布")])
        db.set_interest_preference("topic", "屏蔽主题", "block")
        result = self.client.post(self.endpoint, json={
            "platforms": ["weibo", "baidu", "weibo", "tieba"], "day": self.day.isoformat(),
        })
        self.assertEqual(result.status_code, 200, result.text)
        payload = result.json()
        self.assertEqual(payload["recordedPlatforms"], 2)
        self.assertEqual(payload["days"][0], "2025-12-30")
        self.assertEqual(payload["days"][-1], "2026-01-05")
        self.assertEqual(len(payload["topics"]), 1)
        rows = payload["topics"][0]["platforms"]
        self.assertEqual([row["platform"] for row in rows], ["baidu", "weibo"])
        self.assertEqual(rows[0]["ranks"], [None, None, None, None, None, 1, 1])
        self.assertEqual(rows[1]["ranks"], [None, None, None, 1, 0, None, 2])

    def test_similar_titles_are_not_merged(self) -> None:
        self.record("weibo", 0, [
            ("1", "AI"), ("2", "项目今日上涨 3.5%"), ("3", "上海明天有雨"), ("4", "指数走势 +15%"),
            ("5", "New York Stories"), ("6", "20261201"), ("7", "单一平台热榜"), ("8", "单一平台热榜"),
        ])
        self.record("zhihu", 0, [
            ("1", "AI"), ("2", "项目今日上涨 35%"), ("3", "上海明天有雨吗"), ("4", "指数走势 -15%"),
            ("5", "NewYork Stories"), ("6", "20261201"),
        ])
        response = self.client.post(self.endpoint, json={"platforms": ["weibo", "zhihu"], "day": self.day.isoformat()})
        self.assertEqual(response.json()["topics"], [])

    def test_focus_uses_clicked_snapshot_or_reports_missing(self) -> None:
        updated = self.record("weibo", 1, [("b", "当天热榜"), ("a", "AI")])
        self.record("weibo", 1, [("a", "其他内容")], hour=15)
        self.record("baidu", 0, [("a", "AI")])
        focus = {"platform": "weibo", "id": "a", "updated": updated}
        request = {"platforms": ["weibo", "baidu"], "focus": focus}
        result = self.client.post(self.endpoint, json=request).json()
        self.assertEqual(result["days"][-1], "2026-01-04")
        self.assertEqual(result["recordedPlatforms"], 1)
        self.assertEqual(result["topics"][0]["title"], "AI")
        self.assertEqual(result["topics"][0]["platforms"][0]["ranks"][-1], 2)
        focus["updated"] = updated + 1
        self.assertEqual(self.client.post(self.endpoint, json=request).status_code, 404)

    def test_focus_includes_platforms_previously_ranked_and_distinguishes_absence(self) -> None:
        topic = ("one", "新一代芯片发布")
        updated = self.record("weibo", 0, [topic])
        self.record("baidu", 1, [topic])
        self.record("baidu", 0, [("other", "其他内容")])
        self.record("tieba", 2, [topic])
        request = {"platforms": ["baidu", "tieba", "weibo"]}
        result = self.client.post(self.endpoint, json={
            **request, "focus": {"platform": "weibo", "id": "one", "updated": updated},
        }).json()
        rows = result["topics"][0]["platforms"]
        self.assertEqual(rows[0]["platform"], "weibo")
        self.assertEqual(rows[1]["ranks"][-2:], [1, 0])
        self.assertEqual(rows[2]["ranks"][-3:], [1, None, None])
        self.assertEqual(result["recordedPlatforms"], 2)
        summary = self.client.post(self.endpoint, json={**request, "day": self.day.isoformat()})
        self.assertEqual(summary.json()["topics"], [])

    def test_blocked_and_unlisted_platforms_cannot_be_opened_by_id(self) -> None:
        updated = self.record("weibo", 0, [("x", "屏蔽主题")])
        db.set_interest_preference("topic", "屏蔽主题", "block")
        focus = {"platform": "weibo", "id": "x", "updated": updated}
        request = {"platforms": ["weibo"], "focus": focus}
        self.assertEqual(self.client.post(self.endpoint, json=request).status_code, 404)
        for platforms in [[], ["weibo", "unknown"], ["baidu"]]:
            response = self.client.post(self.endpoint, json={"platforms": platforms, "focus": focus})
            self.assertEqual(response.status_code, 422)

    def test_empty_history_does_not_fetch_and_needs_authorization(self) -> None:
        result = self.client.post(self.endpoint, json={"platforms": ["baidu", "weibo"]})
        self.assertEqual(result.json()["recordedPlatforms"], 0)
        self.assertEqual(result.json()["topics"], [])
        self.client.cookies.clear()
        self.assertEqual(self.client.post(self.endpoint, json={"platforms": ["weibo"]}).status_code, 401)
