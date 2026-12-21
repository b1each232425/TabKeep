import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException

from routers import news
from schemas.news import NewsSourceCreateRequest
from services import storage
from services.news import collector, db, tracking


class TrackingTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        directory = patch.object(storage, "DATA_DIR", Path(tmp.name))
        directory.start()
        self.addCleanup(directory.stop)
        self.assertEqual(db.get_db_path().parent, Path(tmp.name))
        db.init_db()

    def test_urls(self):
        self.assertEqual(tracking.subscription("https://hf.co/org/model/tree/main")[1],
                         "https://huggingface.co/org/model")
        self.assertIsNone(tracking.subscription("https://huggingface.co.example.org/org"))
        for url in ("https://huggingface.co/datasets", "https://store.steampowered.com/app/abc"):
            with self.assertRaises(ValueError):
                tracking.subscription(url)

    async def test_price_cycles(self):
        amount = 2000

        async def get(client, url, read, **kwargs):
            if "feeds" in url:
                return b"<rss version='2.0'><channel><title>News</title></channel></rss>"
            return json.dumps({"620": {"success": True, "data": {
                "name": "Portal 2", "price_overview": {"currency": "CNY", "final": amount}}}})

        with patch.object(tracking, "_get", get):
            result = await news.create_source(NewsSourceCreateRequest(
                url="https://store.steampowered.com/app/620/Portal_2/"))
            self.assertEqual((result.newItems, result.historicalItems), (0, 1))
            with self.assertRaises(HTTPException) as caught:
                await news.create_source(NewsSourceCreateRequest(url="https://store.steampowered.com/news/app/620"))
            self.assertEqual(caught.exception.status_code, 409)
            for amount, expected in [(2000, 0), (1000, 1), (2000, 1), (1000, 1)]:
                update = await collector.refresh_source(result.source.id)
                self.assertIsNone(update["error"])
                self.assertEqual(update["newItems"], expected)
            rows, total = db.list_items(None, 50, 0, source_types=["steam"])
            self.assertEqual(total, 4)
            self.assertEqual(sum(row["is_historical"] for row in rows), 1)
            self.assertEqual(db.list_items(None, 50, 0, source_types=["huggingface"])[1], 0)

    async def test_commits(self):
        commits = [{"id": "a"*40, "title": "First", "date": "2026-01-01T00:00:00Z"}]
        with patch.object(tracking, "_get") as get:
            get.return_value = json.dumps(commits)
            result = await news.create_source(NewsSourceCreateRequest(url="https://huggingface.co/org/model"))
            self.assertEqual(result.historicalItems, 1)
            commits.insert(0, dict(commits[0], id="b"*40))
            get.return_value = json.dumps(commits)
            for expected in (1, 0):
                update = await collector.refresh_source(result.source.id)
                self.assertEqual(update["newItems"], expected)

    async def test_steam_search(self):
        data = {"items": [{"type": "app", "name": "Portal", "id": 400,
                           "price": {"currency": "CNY", "final": 700},
                           "tiny_image": "https://unknown.invalid/logo"},
                          {"type": "bundle", "id": 12}]}
        with patch.object(tracking, "_get", return_value=json.dumps(data)):
            hits = await news.search_tracking("steam", "Portal")
        self.assertEqual(len(hits), 1)
        self.assertEqual(hits[0]["url"], "https://store.steampowered.com/app/400")
        self.assertEqual(hits[0]["label"], "国区 ¥7.00")
        self.assertFalse(hits[0]["image"])

    async def test_hub_search(self):
        data = {"orgs": [{"name": "org"}], "users": [{"user": "author"}],
                "models": [{"id": "org/model"}, {"id": "org/private", "private": True}],
                "datasets": [{"id": "org/data"}]}
        with patch.object(tracking, "_get", return_value=json.dumps(data)):
            hits = await news.search_tracking("huggingface", "org")
        self.assertEqual([hit["label"] for hit in hits], ["组织", "作者", "模型", "数据集"])
        for hit in hits:
            self.assertEqual(tracking.subscription(hit["url"])[1], hit["url"])

    async def test_tracking_visible_only_in_latest_not_recommendations(self):
        stamp = "2026-01-01T00:00:00Z"
        kinds = ["github", "civitai", "huggingface", "steam", "rss"]
        for kind in kinds:
            url = f"https://example.org/{kind}"
            db.create_source(kind, url, kind, stamp, kind)
            db.complete_fetch(kind, kind, None, None, stamp, [
                tracking._entry(kind, kind, url, "content", stamp)
            ])
        page = await news.list_items(source_id=None, source_types=None, view="latest",
                                     snapshot=None, limit=50, offset=0)
        self.assertCountEqual([item.sourceType for item in page.items], kinds)
        self.assertEqual([row["source_type"] for row in db.list_recommendation_candidates()], ["rss"])
        self.assertEqual(db.list_recommendation_candidates(source_id="github"), [])
