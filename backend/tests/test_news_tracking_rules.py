"""验证按来源独立生效的规则、可恢复的原始内容和价格通知。"""

import unittest
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import news_tracking_rules
from services import storage
from services.news import db, tracking
from tests.helpers import IsolatedBackendState


class TrackingRuleTests(unittest.TestCase):
    now = "2026-01-01T01:00:00Z"
    alerts = "/news/tracking/price-alerts/"

    def setUp(self) -> None:
        workspace = IsolatedBackendState("tracking-rules-" + self._testMethodName)
        workspace.setup()
        self.addCleanup(workspace.teardown)
        db.init_db()
        storage._state["apiToken"] = "tracking-test"
        app = FastAPI()
        app.include_router(news_tracking_rules.router, prefix="/news")
        self.client = TestClient(app, headers={"X-TabKeep-Token": "tracking-test"})
        self.addCleanup(self.client.close)
        for kind in ("github", "huggingface", "civitai", "steam"):
            db.create_source(kind, "https://example.test/" + kind, kind, self.now, kind)

    def save(self, source: str, **options: object) -> dict:
        response = self.client.post(f"/news/sources/{source}/tracking", json=options)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def rows(self, source: str) -> list[dict]:
        rows, count = db.list_items(source, 50, 0)
        self.assertEqual(count, len(rows))
        self.assertEqual(count, db.get_source(source)["item_count"])
        return rows

    def seed(self, source: str, records: list[tuple[str, str, str]]) -> None:
        entries = [tracking._entry(key, title, "https://example.test/" + key, info, self.now)
                   for key, title, info in records]
        db.complete_fetch(source, source, None, None, self.now, entries)

    def test_github_modes_and_daily_aggregation(self) -> None:
        self.seed("github", [
            ("releases/tag/v1.1-rc.1", "测试", ""), ("stable", "v1.0", ""),
            ("github-digest:repository", "仓库动态", ""),
        ])
        self.assertEqual(len(self.rows("github")), 3)
        self.save("github", githubMode="releases")
        self.assertEqual([r["title"] for r in self.rows("github")], ["v1.0"])
        self.save("github", githubMode="daily", hidePrereleases=True)
        events = [dict(id=str(n), event_key=f"commit:{n}", event_type="commit", title="提交",
                       local_day="2026-01-01", occurred_at=self.now) for n in range(2)]
        db.save_github_activity_batch("github", events, self.now, "main", self.now)
        rows = self.rows("github")
        self.assertEqual(len(rows), 2)
        self.assertEqual(sum(r["github_activity_event_count"] for r in rows), 2)
        self.save("github")
        self.assertCountEqual([r["title"] for r in self.rows("github")], ["测试", "v1.0", "仓库动态"])

    def test_hf_hides_readme_and_recovers_after_reset(self) -> None:
        self.seed("huggingface", [
            ("commit:a", "Update README.md", ""), ("commit:b", "Upload weights", ""),
            ("commit:c", "README and code", ""), ("model:a", "发布模型", ""),
        ])
        self.save("huggingface", mergeCommits=True, skipReadme=True)
        rows = self.rows("huggingface")
        self.assertEqual(len(rows), 2)
        group = next(row for row in rows if row["dedupe_key"].startswith("hf-day:"))
        self.assertIn("README and code", group["content"])
        self.assertNotIn("Update README", group["content"])
        self.seed("huggingface", [("commit:d", "Upload tokenizer", "")])
        self.assertEqual(len(self.rows("huggingface")), 2)
        self.assertTrue(any("3 次提交" in r["title"] for r in self.rows("huggingface")))
        self.save("huggingface")
        self.assertEqual(len(self.rows("huggingface")), 5)

    def test_civitai_fields_not_description(self) -> None:
        self.seed("civitai", [
            ("c1", "a", "版本：V12\n\n底模：SDXL 1.0"),
            ("c2", "b", "版本：V12\n\n底模：SDXL 1.0 extra"),
            ("c3", "c", "版本：V3\n\n底模：SDXL 1.0\n\n更新说明：\n版本：V12"),
        ])
        data = self.save("civitai", version="v1", baseModel="sdxl 1.0")
        self.assertIn("SDXL 1.0", data["baseModels"])
        self.assertEqual([row["title"] for row in self.rows("civitai")], ["a"])
        db.init_db()
        self.assertEqual(len(self.rows("civitai")), 1)
        self.save("civitai")
        self.assertEqual(len(self.rows("civitai")), 3)

    def price(self, before: int | None, amount: int, minute: int) -> None:
        stamp = f"2026-01-01T01:{minute:02d}:00Z"
        state, event = tracking.price_update(
            {"currency": "CNY", "final": amount}, f"CNY:{before}" if before is not None else None,
            stamp, "https://example.test/game", "Game",
        )
        db.complete_fetch("steam", "Game", state, None, stamp, [event] if event else [])

    def claim(self) -> list[dict]:
        result = self.client.post(self.alerts + "claim")
        self.assertEqual(result.status_code, 200)
        return result.json()

    def test_steam_target_and_expiring_claim(self) -> None:
        self.save("steam", targetCents=1500)
        self.price(None, 2000, 0)
        self.price(2000, 1800, 1)
        self.assertFalse(self.claim())
        self.price(1800, 1500, 2)
        self.price(1500, 1400, 3)
        self.price(1400, 1400, 4)
        self.price(1400, 1900, 5)
        with patch("services.news.tracking_rules.time.time", return_value=1000):
            items = self.claim()
            self.assertEqual(len(items), 1)
            self.assertIn("到价提醒", items[0]["title"])
            self.assertFalse(self.claim())
        with patch("services.news.tracking_rules.time.time", return_value=1120):
            self.assertEqual(self.claim(), items)
        response = self.client.post(self.alerts + "ack", json={"itemIds": [items[0]["itemId"]]})
        self.assertTrue(response.json()["ok"])
        self.assertFalse(self.claim())
        prices = self.client.get("/news/sources/steam/tracking").json()["prices"]
        self.assertEqual([point["cents"] for point in prices], [2000, 1800, 1500, 1400, 1900])

    def test_drop_alerts_discarded_after_pause_or_disable(self) -> None:
        self.save("steam", alertOnDrop=True)
        self.price(1500, 1300, 1)
        self.assertIn("降价提醒", self.claim()[0]["title"])
        self.price(1300, 1200, 2)
        with db.connect() as conn:
            conn.execute("UPDATE news_sources SET is_active=0 WHERE id='steam'")
            conn.execute("UPDATE news_sources SET is_active=1 WHERE id='steam'")
        self.assertFalse(self.claim())
        self.price(1200, 1100, 3)
        self.save("steam")
        self.assertFalse(self.claim())

    def test_refresh_pause_clears_backlog_and_skips_inflight_events(self) -> None:
        self.save("steam", alertOnDrop=True)
        self.price(1500, 1300, 1)
        with db.connect() as conn:
            conn.execute("UPDATE news_sources SET refresh_paused=1 WHERE id='steam'")
        self.price(1300, 1200, 2)
        with db.connect() as conn:
            conn.execute("UPDATE news_sources SET refresh_paused=0 WHERE id='steam'")
        self.assertFalse(self.claim())
        self.price(1200, 1100, 3)
        self.assertEqual(len(self.claim()), 1)
        self.price(1100, 1000, 4)
        with db.connect() as conn:
            conn.execute("UPDATE news_sources SET is_deleted=1 WHERE id='steam'")
            conn.execute("UPDATE news_sources SET is_deleted=0 WHERE id='steam'")
        self.assertFalse(self.claim())

    def test_invalid_targets_and_token_required(self) -> None:
        path = "/news/sources/steam/tracking"
        for amount in (-1, 3.5, True):
            self.assertEqual(self.client.post(path, json={"targetCents": amount}).status_code, 422)
        self.client.headers.pop("X-TabKeep-Token")
        with patch("services.auth.is_auth_disabled", return_value=False):
            self.assertEqual(self.client.post(self.alerts + "claim").status_code, 401)
