"""资讯推荐兴趣管理、首页编排与增量缓存回归。"""
import asyncio
import hashlib
import json
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient
from main import app
from schemas.knowledge import EmbeddingConfig
from services import storage
from services.news import db, interest, personalization, semantic
from tests.helpers import IsolatedBackendState


class NewsPreferencesTests(unittest.TestCase):
    def test_shared_pending_pages(self):
        from routers.read_later import Page, Change, save_pages, pending_pages, change_pages
        from services.news import board_store
        page = Page(url="https://example.org/manual", title="desktop", source="manual")
        save_pages([page])
        change_pages(Change(ids=[pending_pages()[0]["id"]], action="pin"))
        item = {"url": "https://example.org/article", "title": "news"}
        board_store.save("later", item)
        board_store.save("favorites", item)
        self.assertEqual(board_store.shelf("later"), [{"url": page.url, "title": page.title}, item])
        board_store.remove("later", page.url)
        self.assertEqual([p["url"] for p in pending_pages()], [item["url"]])
        change_pages(Change(ids=[pending_pages()[0]["id"]], action="opened"))
        self.assertEqual(board_store.shelf("later"), [])
        self.assertEqual(board_store.shelf("favorites"), [item])

    def test_chart_history_and_filter_before_pagination(self):
        from services.news import board_store
        self.add("a", ["first", "hidden", "third"])
        self.add("b", ["fourth"])
        with db.connect() as conn:
            conn.execute("UPDATE news_items SET author='Tester' WHERE title='first'")
        db.set_interest_preference("source", "b", "block")
        db.set_interest_preference("author", "tester", "block")
        db.set_interest_preference("topic", "hidden", "block")
        rows, total = db.list_items(None, 1, 0)
        self.assertEqual(total, 1)
        self.assertEqual(rows[0]["title"], "third")
        now = int(self.now.timestamp())
        old = [{"id":"1","title":"hidden"},{"id":"2","title":"test"}]
        new = [old[1],old[0],{"id":"3","title":"other"}]
        board_store.record("test", {"updated":now-86400,"items":old})
        board_store.record("test", {"updated":now,"items":new})
        snapshot = board_store.snapshot("test", datetime.fromtimestamp(now-86400).date().isoformat())
        self.assertEqual(snapshot["items"], old)
        chart = board_store.present("test", board_store.snapshot("test"))
        self.assertEqual([(r["rank"],r["previous"]) for r in chart["items"]], [(1,2),(3,0)])
        board_store.save("favorites", rows[0])
        self.assertEqual(board_store.shelf("favorites")[0]["title"], "third")
        board_store.remove("favorites", rows[0]["url"])
        self.assertEqual(board_store.shelf("favorites"), [])

    def setUp(self) -> None:
        self.workspace = IsolatedBackendState(f"news-pref-{self._testMethodName}")
        self.workspace.setup()
        db.init_db()
        storage._state["apiToken"] = "preference-test-token"
        self.headers = {"X-TabKeep-Token": "preference-test-token"}
        self.now = datetime.now(timezone.utc).replace(microsecond=0)
        self.timestamp = self.now.isoformat().replace("+00:00", "Z")
        self.path = "/news/interests/preferences"

    def tearDown(self) -> None:
        self.workspace.teardown()

    def add(self, source: str, titles: list[str]) -> None:
        db.create_source(source, f"https://{source}.example.test/feed", source, self.timestamp)
        db.complete_fetch(source, None, None, None, self.timestamp, [
            {"id": f"{source}-{i}", "dedupe_key": f"{source}-{i}", "title": title,
             "content": title + " 开发指南", "url": f"https://{source}.example.test/{i}",
             "author": None, "published_at": self.timestamp, "image_url": None, "image_asset": None}
            for i, title in enumerate(titles)
        ])

    def test_semantic_confidence_uses_similarity_before_interest_strength(self) -> None:
        topics = [{"label": "游戏赛事", "score": 80}, {"label": "绘图工具", "score": 0.2}]
        scores = semantic.semantic_scores(topics, [[1, 0, 0], [0, 1, 0]], {
            "weak": [0.35, 0.1, 0.93], "ambiguous": [0.57, 0.56, 0.60],
            "clear": [0.36, 0.77, 0.53],
        })
        for key in ("weak", "ambiguous"):
            self.assertEqual(scores[key]["positive_labels"], [])
            self.assertEqual(scores[key]["positive_score"], 0)
        self.assertEqual(scores["clear"]["positive_labels"], ["绘图工具"])
        self.assertGreater(scores["clear"]["positive_score"], 0)

    def test_topic_examples_confirm_indirect_matches_and_reject_lookalikes(self) -> None:
        topics = [{"label": "赛事", "keywords": ["赛事"], "score": 2}]
        items = {str(i): [0, 0, 1] for i in range(42)}
        terms = {}
        for i in range(8):
            items[f"report-{i}"] = [0.6, 0.8, 0]
            terms[f"report-{i}"] = {"赛事"}
        items.update(player=[0.48, 0.88, 0], sale=[0.62, -0.78, 0])
        ranked = semantic.semantic_scores(topics, [[1, 0, 0]], items, terms)
        self.assertEqual(ranked["player"]["positive_labels"], ["赛事"])
        self.assertEqual(ranked["sale"]["positive_labels"], [])
        self.assertEqual(ranked["report-1"]["positive_labels"], ["赛事"])
        # 样本不足时不根据个别文章扩展主题。
        terms.pop("report-1")
        sparse = semantic.semantic_scores(topics, [[1, 0, 0]], items, terms)
        self.assertFalse(sparse["player"]["positive_labels"])
        self.assertFalse(sparse["sale"]["positive_labels"])

    def test_topic_filter_preserves_normalized_matches_and_boundaries(self) -> None:
        cases = [
            ("ai", "Mail", True),
            ("ai", "文字 AI 教程", False),
            ("ai", "&#65;I", False),
            ("中文", "中[文](https://example.test/)", False),
            ("x y", "x<span> y</span>", False),
            ("hello", "HELLO", False),
            ("strasse", "Straße", False),
            ("读，写", "读  ，写", False),
            ("ai", "https://example.org/ai", True),
            ("ai", "<script>AI</script>正常内容", True),
            ("++", "C++", False),
            ("x", None, True),
        ]
        for term, content, allowed in cases:
            with self.subTest(term=term, content=content):
                matches = personalization.block_filter([{"kind": "topic", "value": term, "action": "block"}])
                self.assertEqual(matches("a", None, "", content), allowed)

    def test_topic_filter_skips_cleanup_when_no_term_can_match(self) -> None:
        matches = personalization.block_filter([
            {"kind": "topic", "value": "测试", "action": "block"},
            {"kind": "topic", "value": "chat gpt", "action": "block"},
        ])
        with patch.object(personalization, "readable_text", wraps=personalization.readable_text) as clean:
            self.assertTrue(matches("a", "author", "普通文章", "内容很长 " * 400))
            self.assertEqual(clean.call_count, 0)
        self.assertFalse(matches("a", None, "测试", "正文"))
        self.assertFalse(matches("a", None, "标题", "Chat  GPT"))

    def test_placeholder_and_generic_terms_do_not_drive_recommendation(self) -> None:
        for content in ["<a href='https://example.org'>Comments</a>", "查看原文", "Read more…"]:
            self.assertFalse(semantic.body_embedding_text({"content": content}))
        self.assertIn("comments", semantic.body_embedding_text({"content": "Release comments and notes"}))
        self.assertFalse({"一下", "官方网站", "官网"} & interest._tokens("看一下官方网站和官网"))
        self.assertFalse({"好奇", "黑盒", "成功", "差距", "comments"} & interest._tokens("小黑盒退款成功，好奇差距 Comments"))
        visible = personalization.apply_preferences(
            [{"title": "黑盒测试实践"}], [{"action": "follow", "value": "黑盒"}])
        self.assertEqual(visible[0]["_followed"], ["黑盒"])

    def test_semantic_rank_cannot_reintroduce_a_short_incidental_term(self) -> None:
        topic = {"label": "设计", "score": 1, "keywords": ["设计"], "evidenceCount": 3}
        rows = [{"id": str(i), "title": title, "content": "设计" if i < 2 else "其他", "source_id": "one"}
                for i, title in enumerate(["壁纸", "设计", "其他"])]
        scores = {str(i): {"positive_score": 0.8, "positive_labels": ["设计"]} for i in range(2)}
        ranked = interest._rank_candidate_rows(rows, [topic], [], self.now, ranking_mode="semantic",
                                               semantic_scores=scores)
        self.assertEqual([item["row"]["id"] for item in ranked], ["1"])

    def test_repeated_history_title_does_not_establish_short_interests(self) -> None:
        visits = [{"event_type": "history_visit", "origin": "browser_history", "title": "eval TabKeep 测试",
                   "occurred_at": self.timestamp, "canonical_url": f"https://example.org/{i}"} for i in range(5)]
        with patch.object(db, "list_interest_events", return_value=visits):
            labels = {topic["label"] for topic in interest.rebuild_profile()["topics"]}
            self.assertIn("tabkeep", labels)
            self.assertNotIn("eval", labels)
            visits.append({**visits[0], "title": "eval 命令详解", "canonical_url": "https://example.org/new"})
            profile = interest.rebuild_profile()
            self.assertEqual(next(t["evidenceCount"] for t in profile["topics"] if t["label"] == "eval"), 2)

    def test_lexical_evidence_wins_over_semantic_and_slot(self) -> None:
        row = {"id": "change", "source_id": "one", "title": "豆包图标更新", "content": "豆包发布了新图标"}
        entry = {"row": row, "source_id": "one", "timestamp": self.timestamp}
        fused = interest._reciprocal_rank_fusion(
            [{**entry, "matched": ["豆包", "腾讯"]}], [{**entry, "matched": ["其他"]}])
        topics = [{"label": "豆包", "score": 1},
                  {"label": "腾讯", "score": 3, "established": True},
                  {"label": "其他", "score": 10, "established": True}]
        result = personalization.compose(fused, [row], topics, [], {"其他": {"old"}}, {"one": 0.1}, set(),
                                         self.now, None, False, set())
        self.assertEqual(result[0]["topic"], "豆包")
        self.assertIn("豆包", result[0]["reason"])

    def test_front_page_spaces_out_repeated_topics(self) -> None:
        rows = [{"id": str(i), "source_id": str(i), "title": f"独立报道 {i}"} for i in range(4)]
        entries = [{"row": row, "source_id": row["id"], "timestamp": self.timestamp,
                    "matched": ["赛事" if i < 3 else "编程"]} for i, row in enumerate(rows)]
        result = personalization.compose(entries, rows, [], [], {}, {}, set(), self.now, None, False, set())
        self.assertEqual([item["topic"] for item in result], ["赛事", "编程", "赛事", "赛事"])

    def test_passing_mentions_in_long_articles_need_support(self) -> None:
        rows = [{"id": str(i), "source_id": "one", "title": "周刊", "content": body}
                for i, body in enumerate(["封面为英雄联盟展览。" + "介绍编程工具。" * 30,
                                           "英雄联盟赛事。" * 12, "其他文章"])]
        profile = {"topics": [{"key": "英雄联盟", "keywords": ["英雄联盟"], "label": "英雄联盟", "score": 1.0}],
                   "windowStart": self.timestamp, "windowEnd": self.timestamp}
        with patch.object(interest, "current_profile", return_value=profile):
            ranked = interest._RecommendationRun(None, None, candidates=rows).keyword_rank()
        self.assertEqual([r["row"]["id"] for r in ranked], ["1"])

    def test_manual_preferences_cold_start_and_reset(self) -> None:
        self.add("one", ["AI 入门", "Mail", "AI 开发"])
        with TestClient(app) as client:
            def update(action: str, value: str) -> int:
                return client.post(self.path, headers=self.headers, json={
                    "kind": "topic", "value": value, "action": action,
                }).status_code

            def ids() -> set[str]:
                result = client.get("/news/items?view=recommended", headers=self.headers)
                return {row["id"] for row in result.json()["items"]}

            self.assertIn(client.get(self.path).status_code, (401, 403))
            self.assertEqual(update("follow", "   "), 422)
            self.assertEqual(update("reduce", "AI"), 422)
            self.assertEqual(update("block", " AI "), 200)
            self.assertEqual(ids(), {"one-1"})
            self.assertEqual(client.get("/news/items", headers=self.headers).json()["total"], 1)
            self.assertEqual(update("follow", "ai"), 200)
            self.assertEqual(client.get("/news/items", headers=self.headers).json()["total"], 3)
            self.assertEqual(ids(), {"one-0", "one-2"})
            self.assertEqual(update("block", "入门"), 200)
            self.assertEqual(ids(), {"one-2"})
            self.assertEqual(update("reset", "Ai"), 200)
            self.assertEqual(ids(), {"one-1", "one-2"})
            self.assertEqual(client.get(self.path, headers=self.headers).headers["cache-control"], "no-store")
            db.clear_interest_data()
            self.assertEqual(db.interest_preferences(), [])

    def test_separate_windows_round_trip(self) -> None:
        self.add("one", ["Rust", "Python"])
        with patch.object(interest, "_now", return_value=self.now - timedelta(days=15)):
            interest.record_reader_events([{"event_key": "old", "event_type": "like", "item_id": "one-0"}])
        interest.record_reader_events([{"event_key": "new", "event_type": "like", "item_id": "one-1"}])
        interest.rebuild_profile()
        topics = {t["key"]: t for t in interest.latest_profile()["topics"]}
        self.assertFalse(topics["rust"]["established"])
        self.assertEqual(topics["rust"]["recentScore"], 0)
        self.assertFalse(topics["python"]["established"])
        self.assertGreater(topics["python"]["recentScore"], 0)

    def test_reuse_order_and_invalidate_after_preferences_change(self) -> None:
        self.add("one", ["Rust 通信", "Rust 网络"])
        self.add("two", ["Rust 版本"])
        db.set_interest_preference("topic", "rust", "follow")
        db.set_interest_preference("source", "one", "reduce")
        first = asyncio.run(interest.recommended_items(None, 1, 0))
        self.assertEqual(first["items"][0]["id"], "two-0")
        with patch.object(personalization, "compose", wraps=personalization.compose) as compose:
            page = asyncio.run(interest.recommended_items(None, 2, 1))
            compose.assert_not_called()
            self.assertEqual({row["id"] for row in page["items"]}, {"one-0", "one-1"})
            db.set_interest_preference("topic", "网络", "block")
            self.assertEqual(asyncio.run(interest.recommended_items(None, 2, 1))["total"], 2)
            compose.assert_called_once()
        self.assertEqual(asyncio.run(interest.recommended_items("one", 10, 0))["total"], 1)

    def test_reprints_keep_other_links_and_distinct_updates(self) -> None:
        self.add("first", ["Rust 1.0"])
        self.add("second", ["Rust 1.0", "Rust 1.1"])
        with db.connect() as connection:
            connection.execute("UPDATE news_items SET url=? WHERE id='second-0'",
                               ("https://first.example.test/0?utm_source=other",))
        db.set_interest_preference("topic", "rust", "follow")
        result = asyncio.run(interest.recommended_items(None, 10, 0))
        self.assertEqual(result["total"], 2)
        reprint = next(r for r in result["items"] if r["title"] == "Rust 1.0")
        self.assertEqual(len(reprint["related_sources"]), 1)
        self.assertNotEqual(reprint["related_sources"][0]["title"], reprint["source_title"])

    def test_snapshot_survives_reading_but_not_clearing_or_voting(self) -> None:
        self.add("one", ["Rust 编译", "Rust 开发", "Rust 标准库"])
        db.set_interest_preference("topic", "rust", "follow")
        with TestClient(app) as client:
            url = "/news/items?view=recommended"
            first = client.get(url, headers=self.headers).json()
            snapshot = first["snapshot"]
            page = url + "&offset=1&snapshot=" + snapshot
            interest.record_reader_events([{"event_key": "read", "event_type": "reader_read", "item_id": "one-0"}])
            second = client.get(page, headers=self.headers).json()
            self.assertEqual(second["snapshot"], snapshot)
            self.assertEqual(second["items"], first["items"][1:])
            interest.record_reader_events([{"event_key": "vote", "event_type": "not_interested", "item_id": "one-1"}])
            self.assertEqual(client.get(page, headers=self.headers).json()["total"], 2)
            db.clear_interest_data()
            self.assertNotEqual(client.get(page, headers=self.headers).json()["snapshot"], snapshot)

    def test_ignore_and_block_before_embedding(self) -> None:
        self.add("one", ["Rust 编程", "Python 网络", "Rust 测试"])
        interest.record_reader_events([{"event_key": "new", "event_type": "like", "item_id": "one-0"}])
        db.set_interest_preference("topic", "rust", "ignore")
        db.set_interest_preference("topic", "网络", "block")
        db.set_interest_preference("topic", "测试", "follow")
        with patch.object(interest, "embedding_config_ready", return_value=True), patch.object(
            semantic, "scores_for_candidates", new=AsyncMock(return_value={}),
        ) as scores:
            result = asyncio.run(interest.recommended_items(None, 10, 0))
        self.assertNotIn("one-1", {r["id"] for r in scores.await_args.args[2]})
        self.assertFalse({"rust", "测试"} & {t["key"] for t in scores.await_args.args[1]})
        self.assertIn("one-2", {r["id"] for r in result["items"]})

    def test_legacy_vectors_import_once_and_incrementally(self) -> None:
        config = EmbeddingConfig(enabled=True, model="test", baseURL="https://example.test", apiKey="test")
        path = semantic.embedding_cache_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        digest = hashlib.sha256((semantic.model_signature(config) + chr(0) + "old").encode()).hexdigest()
        path.with_suffix(".json").write_text(json.dumps({digest: [0, 1]}), encoding="utf-8")
        embedder = AsyncMock(return_value=[[1, 0]])
        result = asyncio.run(semantic.embed_cached(config, ["old", "new"], embedder=embedder))
        self.assertEqual(result, [[0, 1], [1, 0]])
        embedder.assert_awaited_once_with(config, ["new"])
        with patch.object(semantic, "_legacy_cache", side_effect=AssertionError):
            self.assertEqual(semantic.load_embedding_cache(path, [digest]), {digest: [0, 1]})
            self.assertEqual(len(semantic.load_embedding_cache()), 2)

    def test_exploration_limited_and_distinct_while_single_source_stays_local(self) -> None:
        rows = [{"id": str(i), "source_id": "primary" if i < 24 else str(i),
                 "source_title": f"来源{i}", "title": str(i), "published_at": self.timestamp}
                for i in range(30)]
        def compose(source: str | None) -> list[dict]:
            ranked = [{"row": row, "matched": ["编程"], "source_id": "primary", "timestamp": self.timestamp}
                      for row in rows[:24]]
            return personalization.compose(
                ranked, rows, [{"label": "编程", "score": 1, "established": True}], [], {}, {}, set(),
                self.now, source, False, {r["id"] for r in rows[24:]},
            )
        result = compose(None)
        self.assertEqual(len(result), 27)
        self.assertEqual(sum("探索新话题" in row["reason"] for row in result[:20]), 3)
        self.assertEqual(len(compose("primary")), 24)

    def test_long_interest_requires_sustained_engagement(self) -> None:
        self.add("days", ["Rust 生命周期", "Rust 借用", "Rust 异步"])
        for i, days in enumerate([16, 9, 1]):
            with patch.object(interest, "_now", return_value=self.now - timedelta(days=days)):
                interest.record_reader_events([{"event_key": f"read-{i}", "event_type":
                    "reader_deep_read" if i == 0 else "reader_read", "item_id": f"days-{i}"}])
        topics = {t["key"]: t for t in interest.rebuild_profile()["topics"]}
        self.assertTrue(topics["rust"]["established"])
        repeated = [(self.now - timedelta(days=d), "same", 3.) for d in (10, 5, 0)]
        self.assertFalse(personalization.sustained(repeated))

    def test_noise_and_specific_phrases(self) -> None:
        from services.news.url_utils import readable_text
        text = readable_text("冬促 https://api.xiaoheihe.cn/v3/app/api/x?utm_source=google "
                             "api.example.com h_src=google <script>DeepSeek</script> "
                             "&lt;a href='https://google.com'&gt;游戏&lt;/a&gt;")
        self.assertEqual(text, "冬促 游戏")
        self.assertEqual(interest._tokens("API Google AI 视频"), set())
        words = interest._tokens("DeepSeek API 和 Google Gemini")
        self.assertTrue({"deepseek api", "google gemini"} <= words)
        self.assertNotIn("api", words)
        rows = [{"id": "one", "title": "API 指南"}, {"id": "two", "content": "https://api.example.com"}]
        visible = personalization.apply_preferences(rows, [{"action": "follow", "value": "api"}])
        self.assertTrue(visible[0]["_followed"])
        self.assertFalse(visible[1].get("_followed"))

    def test_cluster_claims_matching_keywords_and_filters_noise(self) -> None:
        profile = {"topics": [{"key": k, "score": 1.} for k in ["api", "google", "rust", "摄影"]]}
        group = {"key": "rust 异步", "keywords": ["rust", "api"], "score": 1., "examples": ["文章"]}
        with patch.object(interest.clusters, "topics", return_value=[group]):
            topics = interest.with_clusters(profile)["topics"]
        self.assertEqual([t["key"] for t in topics], ["rust 异步", "摄影"])
        self.assertNotIn("api", topics[0]["keywords"])
