"""未读筛选、批量已读和续读进度回归测试。"""

import unittest
from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient

from main import app
from services import storage
from services.news import board_store, db, interest
from tests.helpers import IsolatedBackendState


class NewsReadStateTests(unittest.TestCase):
    def setUp(self) -> None:
        workspace = IsolatedBackendState(f"news-read-{self._testMethodName}")
        workspace.setup()
        self.addCleanup(workspace.teardown)
        db.init_db()
        storage._state["apiToken"] = "read-state-test-token"
        self.client = TestClient(app, headers={"X-TabKeep-Token": "read-state-test-token"})
        self.addCleanup(self.client.close)
        self.now = datetime.now(timezone.utc).replace(microsecond=0)
        self.add_source("one", "rss", ["Rust 编译", "Rust 引用", "Rust 工具", "Rust 测试"])

    def add_source(self, source: str, kind: str, titles: list[str]) -> None:
        stamp = self.now.isoformat()
        db.create_source(source, f"https://{source}.example.org/feed", source, stamp, kind)
        db.complete_fetch(source, None, None, None, stamp, [
            {"id": f"{source}-{index}", "dedupe_key": f"{source}-{index}", "title": title,
             "content": title + " 指南", "url": f"https://{source}.example.org/{index}",
             "author": None, "published_at": (self.now - timedelta(minutes=index)).isoformat()}
            for index, title in enumerate(titles)
        ])

    def test_reader_preferences_are_shared_and_validated(self) -> None:
        path = "/news/reader-preferences"
        with TestClient(app) as guest:
            self.assertIn(guest.get(path).status_code, (401, 403))
            self.assertIn(guest.put(path, json={}).status_code, (401, 403))
        initial = self.client.get(path).json()
        self.assertEqual(initial["theme"], "system")
        updated = dict(initial, theme="dark", size="large", family="serif", width="wide")
        self.assertEqual(self.client.put(path, json=updated).json(), updated)
        self.assertEqual(self.client.put(path, json={"size": "bad"}).status_code, 422)
        storage._state.pop("newsReaderPreferences", None)
        storage.init()
        self.assertEqual(self.client.get(path).json(), updated)

    def test_progress_persists_and_read_filter_precedes_paging(self) -> None:
        client = self.client
        self.assertEqual(client.get("/news/reading-progress").json(), {"item": None})
        path = "/news/reading-progress/one-1"
        saved = client.put(path, json={"progress": .6}).json()
        self.assertEqual(saved, {"isRead": False, "readingProgress": .6})
        interest.record_reader_events([
            {"event_key": "read", "event_type": "reader_read", "item_id": "one-1"},
            {"event_key": "open", "event_type": "open_original", "item_id": "one-0"},
            {"event_key": "selected", "event_type": "reader_select", "item_id": "one-2"},
        ])
        self.assertEqual(client.put(path, json={"progress": .5}).json(),
                         {"isRead": True, "readingProgress": .5})
        db.init_db()
        resumed = client.get("/news/reading-progress")
        self.assertEqual(resumed.headers["cache-control"], "no-store")
        item = resumed.json()["item"]
        self.assertEqual((item["id"], item["readingProgress"], item["isRead"]), ("one-1", .5, True))
        latest = client.get("/news/items?limit=1").json()
        self.assertEqual((latest["total"], latest["unreadCount"]), (4, 2))
        unread = client.get("/news/items?unreadOnly=true&limit=1&offset=1").json()
        self.assertEqual((unread["total"], unread["unreadCount"]), (2, 2))
        self.assertEqual([row["id"] for row in unread["items"]], ["one-3"])
        history = client.get("/news/reading-history").json()
        self.assertEqual([row["id"] for row in history["items"]], ["one-0"])
        self.assertTrue(history["items"][0]["isRead"])

    def test_mark_respects_scope_and_preserves_progress_without_interest(self) -> None:
        self.add_source("two", "tieba", ["文章"])
        self.add_source("mon", "web_monitor", ["变化"])
        self.add_source("old", "web_monitor", ["旧变化"])
        db.delete_source_subscription("old")
        db.set_interest_preference("topic", "编译", "block")
        client = self.client
        client.put("/news/reading-progress/one-2", json={"progress": .3})
        sources = client.get("/news/sources").json()
        self.assertEqual(sources["unreadCount"], 4)
        self.assertEqual(sources["totalItemCount"], 4)
        self.assertEqual({s["id"]: s["itemCount"] for s in sources["items"]},
                         {"one": 3, "two": 1, "mon": 1})
        self.assertEqual({s["id"]: s["unreadCount"] for s in sources["items"]},
                         {"one": 3, "two": 1, "mon": 1})
        initial_events = db.count_interest_events()
        for scope, count in [
            ({"sourceId": "two", "sourceTypes": ["rss"]}, 0),
            ({"sourceId": "two"}, 1),
            ({"sourceTypes": ["tieba"]}, 0),
            ({"sourceTypes": ["rss"]}, 3),
            ({}, 0),
            ({"monitorScope": "stopped"}, 1),
        ]:
            result = client.post("/news/mark-read", json=scope).json()
            self.assertEqual(result["markedCount"], count)
            self.assertEqual(bool(result["undoToken"]), bool(count))
            self.assertEqual(result["undoSeconds"], 15 if count else 0)
        self.assertEqual(db.count_interest_events(), initial_events)
        self.assertEqual(client.get("/news/reading-history").json()["total"], 0)
        item = client.get("/news/reading-progress").json()["item"]
        self.assertEqual((item["id"], item["readingProgress"], item["isRead"]), ("one-2", .3, True))
        self.assertEqual(client.get("/news/items").json()["unreadCount"], 0)
        self.assertEqual(client.get("/news/items?monitorScope=current").json()["unreadCount"], 1)
        self.assertEqual(client.get("/news/items?monitorScope=stopped").json()["unreadCount"], 0)
        db.set_interest_preference("topic", "编译", "reset")
        self.assertEqual(client.get("/news/items").json()["unreadCount"], 1)

    def test_source_overview_matches_reader_including_removed_sources(self) -> None:
        self.add_source("empty", "rss", [])
        self.add_source("hidden", "rss", ["隐藏条目"])
        self.add_source("old", "rss", ["旧文章"])
        self.add_source("monitor", "web_monitor", ["监控变化"])
        db.delete_source_subscription("old")
        db.set_interest_preference("source", "hidden", "block")
        with db.connect() as connection:
            connection.execute("UPDATE news_items SET tracking_hidden=1 WHERE id='one-0'")
            connection.execute("UPDATE news_items SET is_read=1 WHERE id='one-1'")
            connection.execute("UPDATE news_items SET author='  Writer  ' WHERE id='one-2'")
        for author, totals in [(False, (4, 3)), (True, (3, 2))]:
            if author:
                db.set_interest_preference("author", "WRITER", "block")
            sources = self.client.get("/news/sources").json()
            reader = self.client.get("/news/items").json()
            self.assertEqual((reader["total"], reader["unreadCount"]), totals)
            self.assertEqual((sources["totalItemCount"], sources["unreadCount"]), totals)
            self.assertEqual({s["id"]: (s["itemCount"], s["unreadCount"]) for s in sources["items"]},
                             {"empty": (0, 0), "hidden": (0, 0), "monitor": (1, 1),
                              "one": (totals[0] - 1, totals[1] - 1)})

    def test_source_index_migration_keeps_missing_dates_ties_and_filters(self) -> None:
        self.add_source("two", "rss", ["外部文章"])
        with db.connect() as conn:
            conn.execute("UPDATE news_items SET published_at=NULL WHERE source_id='one'")
            conn.execute("UPDATE news_items SET author='Test',is_read=1 WHERE id='one-1'")
            conn.execute("UPDATE news_items SET content='文本 &#65;I' WHERE id='one-2'")
            conn.execute("DROP INDEX idx_news_source_feed")
            conn.execute("CREATE INDEX idx_news_items_source ON news_items(source_id,published_at DESC,fetched_at DESC)")
        before = db.list_item_page("one", 2, 1)
        self.assertEqual([item["id"] for item in before[0]], ["one-1", "one-2"])
        db.init_db()
        db.init_db()
        self.assertEqual(db.list_item_page("one", 2, 1), before)
        with db.connect() as conn:
            indexes = {row["name"] for row in conn.execute("PRAGMA index_list(news_items)")}
            self.assertIn("idx_news_source_feed", indexes)
            self.assertNotIn("idx_news_items_source", indexes)
        for kind, value, expected in (("author", "test", 4), ("topic", "AI", 3)):
            db.set_interest_preference(kind, value, "block")
            self.assertEqual(db.source_overview()[1:], (expected, expected))
            self.assertEqual(db.list_item_page(None, 40, 0)[1:], (expected, expected))
            self.assertEqual(db.list_item_page("one", 40, 0)[1:], (expected - 1, expected - 1))
        self.assertEqual([row["id"] for row in db.list_item_page("one", 2, 0)[0]], ["one-0", "one-3"])

    def test_item_tasks_skip_baseline_and_only_add_changed_or_missing_items(self) -> None:
        self.add_source("dev", "github", ["旧版", "补丁", "恢复", "历史版本"])
        with db.connect() as conn:
            conn.execute("DELETE FROM news_agent_metadata WHERE key='item_baseline_v1'")
            conn.execute("UPDATE news_items SET is_historical=1 WHERE id='dev-3'")
        db.init_db()
        self.assertEqual(db.enqueue_news_agent_item_tasks(["dev"]), 0)
        with db.connect() as conn:
            conn.execute("UPDATE news_items SET content='已修改' WHERE id IN ('dev-1','dev-3')")
            conn.execute("DELETE FROM news_agent_tasks WHERE target_id='dev-2'")
        self.assertEqual(db.enqueue_news_agent_item_tasks(["one", "dev"]), 2)
        self.assertEqual(db.enqueue_news_agent_item_tasks(["dev"]), 0)
        with db.connect() as conn:
            conn.execute("UPDATE news_items SET title='修订版' WHERE id='dev-1'")
        self.assertEqual(db.enqueue_news_agent_item_tasks(["dev"]), 1)
        with db.connect() as conn:
            tasks = conn.execute(
                "SELECT target_id,status FROM news_agent_tasks ORDER BY target_id,status"
            ).fetchall()
        self.assertEqual([tuple(row) for row in tasks], [
            ("dev-0", "skipped"), ("dev-1", "pending"), ("dev-1", "skipped"),
            ("dev-1", "superseded"), ("dev-2", "pending"), ("dev-3", "skipped"),
        ])

    def test_processing_only_returns_requested_visible_updates(self) -> None:
        path = "/news/items/processing"
        db.set_background_policy("all")
        self.add_source("new", "github", ["发布版本", "测试版本", "预览版本"])
        db.enqueue_news_agent_item_tasks(["new"])
        with db.connect() as connection:
            connection.execute("UPDATE news_items SET tracking_hidden=1 WHERE id='new-2'")
        db.set_interest_preference("topic", "测试版本", "block")
        request = {"ids": ["new-2", "new-0", "missing", "new-1", "new-0"]}
        pending = self.client.post(path, json=request)
        self.assertEqual(pending.status_code, 200)
        self.assertEqual(pending.headers["cache-control"], "no-store")
        self.assertEqual(pending.json(), [{"id": "new-0", "agentStatus": "pending"}])
        db.set_background_policy("off")
        self.assertEqual(self.client.post(path, json=request).json(), [{"id": "new-0", "agentStatus": None}])
        db.set_background_policy("all")
        now = self.now.isoformat()
        result = {"summary": "更新说明", "highlights": ["新特性"], "translated_title": "版本一",
                  "translated_content": "翻译完成"}
        while task := db.claim_news_agent_task(now, ["item"]):
            self.assertTrue(db.complete_news_agent_task(str(task["id"]), result, "test", now))
        update, = self.client.post(path, json=request).json()
        article = next(row for row in self.client.get("/news/items").json()["items"] if row["id"] == "new-0")
        fields = ["id", "agentStatus", "agentSummary", "agentHighlights", "translatedTitle", "translatedContent"]
        self.assertEqual(update, {key: article[key] for key in fields})
        self.assertEqual(update["agentStatus"], "completed")
        self.assertEqual(update["translatedContent"], "翻译完成")
        with db.connect() as connection:
            connection.execute("UPDATE news_items SET dedupe_key='github-digest:repository' WHERE id='new-0'")
        digest, = self.client.post(path, json=request).json()
        self.assertEqual(digest["content"], article["content"])
        self.assertEqual(digest["fetchedAt"], article["fetchedAt"])

    def test_processing_validates_limits_and_access(self) -> None:
        path = "/news/items/processing"
        with TestClient(app) as anonymous:
            self.assertEqual(anonymous.post(path, json={"ids": ["one-0"]}).status_code, 401)
        for ids in ([], [""], ["x" * 257], ["x"] * 101):
            self.assertEqual(self.client.post(path, json={"ids": ids}).status_code, 422)

    def test_recommended_snapshot_refreshes_read_state(self) -> None:
        db.set_interest_preference("topic", "rust", "follow")
        path = "/news/items?view=recommended&unreadOnly=true"
        first = self.client.get(path).json()
        self.assertGreaterEqual(first["total"], 2)
        key = first["items"][0]["id"]
        self.client.put("/news/reading-progress/" + key, json={"progress": .8, "markRead": True})
        next_page = self.client.get(path + "&limit=1&snapshot=" + first["snapshot"]).json()
        self.assertEqual(next_page["unreadCount"], first["total"] - 1)
        self.assertEqual(next_page["items"][0]["id"], first["items"][1]["id"])

    def test_search_covers_unloaded_items_author_translation_and_source(self) -> None:
        self.add_source("two", "tieba", [f"帖子 {n}" for n in range(65)])
        with db.connect() as conn:
            conn.execute("UPDATE news_sources SET title='工具讨论' WHERE id='two'")
            conn.execute("UPDATE news_items SET author='Test User',content='原文 100%_v^2' WHERE id='two-64'")
        db.save_item_translation("two-64", "工具合集", "译文详情", "test", self.now.isoformat())
        path = "/news/items/search?sourceType=rss&sourceType=tieba&limit=1"
        query = "工具讨论 test USER 64 原文 100%_v^2 工具合集 译文详情"
        response = self.client.post(path, json={"q": query})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(response.json()["total"], 1)
        self.assertEqual(response.json()["items"][0]["id"], "two-64")
        page = self.client.post(path + "&offset=63", json={"q": "帖子"}).json()
        self.assertEqual((page["total"], page["items"][0]["id"]), (65, "two-63"))
        self.assertEqual(self.client.post(path, json={"q": "%_"}).json()["total"], 1)
        for scope in ["sourceType=rss", "sourceId=one", "sourceType=web_monitor"]:
            self.assertEqual(self.client.post("/news/items/search?" + scope, json={"q": query}).json()["total"], 0)
        db.set_interest_preference("source", "two", "block")
        self.assertEqual(self.client.post(path, json={"q": query}).json()["total"], 0)

    def test_dates_local_inclusive_and_filters_applied_to_batch(self) -> None:
        day = "2026-01-02"
        with db.connect() as conn:
            for index, local in enumerate([
                "2026-01-01T23:59:59", "2026-01-02T00:00:00", "2026-01-02T23:59:59", "2026-01-03T00:00:00",
            ]):
                stamp = datetime.fromisoformat(local).astimezone(timezone.utc).isoformat()
                conn.execute("UPDATE news_items SET published_at=?, fetched_at=? WHERE id=?",
                             (stamp if index != 2 else None, stamp, f"one-{index}"))
        path = f"/news/items?dateFrom={day}&dateTo={day}&sourceType=rss"
        self.assertEqual([i["id"] for i in self.client.get(path).json()["items"]], ["one-2", "one-1"])
        marked = self.client.post("/news/mark-read", json={
            "sourceTypes": ["rss"], "q": "Rust 工具", "dateFrom": day, "dateTo": day,
        }).json()
        self.assertEqual(marked["markedCount"], 1)
        self.assertEqual(self.client.get(path + "&unreadOnly=true").json()["items"][0]["id"], "one-1")
        read = self.client.get(path + "&readOnly=true").json()
        self.assertEqual((read["total"], read["unreadCount"], read["items"][0]["id"]), (1, 0, "one-2"))
        self.assertEqual(self.client.get(path + "&readOnly=true&unreadOnly=true").status_code, 422)
        self.assertEqual(self.client.get("/news/items?dateFrom=2026-01-03&dateTo=2026-01-02").status_code, 422)
        self.assertEqual(self.client.post("/news/mark-read", json={
            "dateFrom": "2026-01-03", "dateTo": day,
        }).status_code, 422)

    def test_recommended_search_and_read_only_follow_snapshot(self) -> None:
        db.set_interest_preference("topic", "rust", "follow")
        db.save_item_translation("one-3", "测试用例", "相关工具", "test", self.now.isoformat())
        path = "/news/items/search?view=recommended&sourceType=rss"
        first = self.client.post(path, json={"q": "工具"}).json()
        self.assertCountEqual([item["id"] for item in first["items"]], ["one-2", "one-3"])
        db.save_reading_progress("one-3", .6, True)
        path += "&snapshot=" + first["snapshot"]
        for mode, key in [("readOnly", "one-3"), ("unreadOnly", "one-2")]:
            page = self.client.post(path + f"&{mode}=true", json={"q": "工具"}).json()
            self.assertEqual((page["total"], page["items"][0]["id"]), (1, key))
        self.assertEqual(self.client.post(path + "&dateTo=2000-01-01", json={"q": "工具"}).json()["total"], 0)

    def test_undo_excludes_original_read_and_new_reader_activity(self) -> None:
        db.save_reading_progress("one-0", .2, True)
        client = self.client
        marked = client.post("/news/mark-read", json={"sourceId": "one"}).json()
        self.assertEqual(marked["markedCount"], 3)
        self.add_source("two", "tieba", ["新文章"])
        second = client.post("/news/mark-read", json={}).json()
        self.assertEqual(second["markedCount"], 1)
        interest.record_reader_events([
            {"event_key": "open", "event_type": "open_original", "item_id": "one-1"},
        ])
        db.save_reading_progress("one-2", .8, True)
        undo = {"undoToken": marked["undoToken"]}
        self.assertEqual(client.post("/news/mark-read/undo", json=undo).json(), {"restoredCount": 1})
        self.assertEqual(client.post("/news/mark-read/undo", json=undo).status_code, 409)
        self.assertEqual([r["id"] for r in client.get("/news/items?unreadOnly=true").json()["items"]], ["one-3"])
        self.assertEqual(db.get_item("one-2")["reading_progress"], .8)
        with db.connect() as conn:
            conn.execute("UPDATE news_read_batches SET expires_at=0")
        expired = client.post("/news/mark-read/undo", json={"undoToken": second["undoToken"]})
        self.assertEqual(expired.status_code, 409)
        self.assertTrue(db.get_item("two-0")["is_read"])

    def test_shelf_resolves_exact_saved_local_article_only(self) -> None:
        self.add_source("mon", "web_monitor", ["更新"])
        with db.connect() as conn:
            conn.execute("UPDATE news_items SET content='  ' WHERE id='one-1'")
        for key in ["one-0", "one-1", "mon-0"]:
            board_store.save("favorites", db.get_item(key))
        board_store.save("later", db.get_item("one-2"))
        board_store.save("later", {"url": "https://other.example.org/", "title": "其他网页"})
        for kind, key in [("favorites", "one-0"), ("later", "one-2")]:
            rows = self.client.get(f"/news/shelf/{kind}").json()
            self.assertEqual(sum(row["hasContent"] for row in rows), 1)
            for row in rows:
                article = self.client.post("/news/shelf/article", json={"kind": kind, "url": row["url"]})
                self.assertEqual(article.status_code, 200)
                item = article.json()["item"]
                if row["hasContent"]:
                    self.assertEqual(item["id"], key)
                else:
                    self.assertIsNone(item)
        url = db.get_item("one-0")["url"]
        for wrong in [("later", url), ("favorites", url + "?other=1"), ("favorites", db.get_item("one-3")["url"])]:
            response = self.client.post("/news/shelf/article", json={"kind": wrong[0], "url": wrong[1]})
            self.assertIsNone(response.json()["item"])
        board_store.remove("favorites", url)
        self.assertIsNone(self.client.post("/news/shelf/article", json={"kind": "favorites", "url": url}).json()["item"])

    def test_migration_only_backfills_effective_read_events_once(self) -> None:
        with db.connect() as conn:
            conn.execute("DROP TRIGGER news_record_read")
            conn.execute("DROP INDEX idx_news_resume")
            conn.execute("DROP INDEX idx_news_unread")
            conn.execute("DROP INDEX idx_news_counts")
            conn.execute("ALTER TABLE news_items DROP COLUMN is_read")
            conn.execute("ALTER TABLE news_items DROP COLUMN reading_progress")
            conn.execute("ALTER TABLE news_items DROP COLUMN last_read_at")
        interest.record_reader_events([
            {"event_key": "read", "event_type": "reader_deep_read", "item_id": "one-1"},
            {"event_key": "like", "event_type": "like", "item_id": "one-0"},
        ])
        db.init_db()
        self.assertEqual(db.unread_counts(), ({"one": 3}, 3))
        self.assertTrue(db.get_item("one-1")["is_read"])
        self.assertFalse(db.get_item("one-0")["is_read"])
        db.save_reading_progress("one-0", .45, True)
        db.init_db()
        self.assertEqual(db.unread_counts(), ({"one": 2}, 2))

    def test_new_github_activity_reopens_same_digest_but_retries_do_not(self) -> None:
        stamp = self.now.isoformat()
        db.create_source("repo", "https://github.com/example/repo", "example/repo", stamp, "github")
        db.get_or_create_github_activity_state("repo", stamp)

        def update_digest(minutes: int) -> str:
            occurred = (self.now + timedelta(minutes=minutes)).isoformat()
            db.save_github_activity_batch("repo", [{
                "id": occurred, "event_key": occurred, "event_type": "commit",
                "title": "修改文档", "occurred_at": occurred, "local_day": occurred[:10],
            }], occurred, "main", occurred)
            events = db.list_github_repository_unsummarized_events("repo")
            key = db.github_repository_events_fingerprint(events)
            item_id = db.enqueue_github_repository_digest_task("repo", key, {})
            self.assertIsNotNone(item_id)
            return str(item_id)

        item_id = update_digest(-2)
        db.save_reading_progress(item_id, .6, True)
        self.assertEqual(update_digest(-2), item_id)
        self.assertEqual(update_digest(-10), item_id)
        self.assertTrue(db.get_item(item_id)["is_read"])
        self.assertEqual(db.get_item(item_id)["reading_progress"], .6)
        self.assertEqual(update_digest(0), item_id)
        self.assertFalse(db.get_item(item_id)["is_read"])
        self.assertEqual(db.get_item(item_id)["reading_progress"], 0)
        self.assertIsNone(self.client.get("/news/reading-progress").json()["item"])

    def test_auth_validation_and_missing_items(self) -> None:
        path = "/news/reading-progress/one-0"
        with TestClient(app) as anonymous:
            self.assertEqual(anonymous.get("/news/reading-progress").status_code, 401)
            self.assertEqual(anonymous.put(path, json={"progress": .1}).status_code, 401)
            self.assertEqual(anonymous.post("/news/mark-read", json={}).status_code, 401)
            self.assertEqual(anonymous.post("/news/mark-read/undo", json={"undoToken": "no"}).status_code, 401)
            self.assertEqual(anonymous.post("/news/items/search", json={"q": "rust"}).status_code, 401)
            self.assertEqual(anonymous.post("/news/shelf/article", json={"kind": "later", "url": "x"}).status_code, 401)
        self.assertEqual(self.client.post("/news/items/search", json={"q": "a" * 201}).status_code, 422)
        for bad in [{"sourceType": "rss"}, {"sourceTypes": []}, {"sourceId": ""}]:
            self.assertEqual(self.client.post("/news/mark-read", json=bad).status_code, 422)
        self.assertEqual(self.client.put(path, json={"progress": 1.1}).status_code, 422)
        self.assertEqual(self.client.put(path + "missing", json={"progress": 0}).status_code, 404)
        self.assertEqual(db.unread_counts(), ({"one": 4}, 4))
