import asyncio
import json
import unittest
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient

from main import app
from services import storage
from services.news import clusters, db, interest, interest_lexicon, web_sessions
from tests.helpers import IsolatedBackendState


class ClusterTests(unittest.TestCase):
    def setUp(self) -> None:
        workspace = IsolatedBackendState(self._testMethodName)
        workspace.setup()
        self.addCleanup(workspace.teardown)
        db.init_db()
        storage._state["apiToken"] = "test"
        storage._state["modelConfig"] = {"model": "test", "baseURL": "https://example.test", "apiKey": "test"}
        storage._state["knowledgeConfig"] = {"embedding": {"enabled": True, "apiKey": "test"}}
        db.set_background_policy("all")
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        self.addCleanup(web_sessions.clear_sessions)
        self.client.headers.update({"X-TabKeep-Token": "test", "Origin": "http://testserver"})
        self.path = "/news/interests/analyze"
        self.now = interest._iso(interest._now())
        db.create_source("rss", "https://example.test", "rss", self.now, "rss")
        self.model = AsyncMock(side_effect=self.respond)
        self.embed = AsyncMock(side_effect=lambda config, texts: [
            [1.0, 0.0] if "MySQL" in t else [0.0, 1.0] for t in texts])
        self.enterContext(patch.object(clusters.semantic, "embed_texts", self.embed))
        self.enterContext(patch.object(clusters, "chat_completion", self.model))

    @staticmethod
    def respond(config: object, messages: list[dict]) -> str:
        rows = json.loads(messages[1]["content"])
        return json.dumps({"articles": [
            {"id": row["id"], "labels": [{"kind": "domain",
             "name": "MySQL 索引优化" if "MySQL" in row["text"] else "其他主题",
             "quote": "MySQL" if "MySQL" in row["text"] else "其他主题"}]} for row in rows]})

    def add(self, key: str, title: str, kind: str = "reader_read") -> None:
        with db.connect() as conn:
            conn.execute("INSERT INTO news_items (id,source_id,dedupe_key,title,content,fetched_at) "
                         "VALUES (?,'rss',?,?,?,?)", (key, key, title, "https://private.test/path", self.now))
        interest.record_reader_events([{"event_key": key, "item_id": key, "event_type": kind}])

    def seed(self) -> None:
        for key in ("索引下推", "联合索引", "回表"):
            self.add(key, "MySQL " + key)
        self.add("copy", "MySQL 回表")
        self.add("noise", "其他主题")
        self.add("history", "浏览历史", "history_visit")
        self.add("impression", "仅曝光", "reader_impression")

    def test_main_model_only_interest_topics(self) -> None:
        storage._state["knowledgeConfig"] = {}
        self.seed()
        asyncio.run(clusters.refresh())
        self.model.assert_awaited()
        self.embed.assert_not_awaited()
        self.assertTrue(clusters.topics())

    def test_manual_authorization_evidence_and_cache(self) -> None:
        self.seed()
        db.set_background_policy("new")
        start = db.background_policy()
        asyncio.run(clusters.refresh())
        self.embed.assert_not_awaited()
        self.assertEqual(self.client.post(self.path).status_code, 403)
        ticket = web_sessions.create_ticket(can_manage_background=True)
        self.client.cookies.set("tabkeep_news_session", web_sessions.exchange_ticket(ticket))
        for _ in range(2):
            result = self.client.post(self.path)
            self.assertEqual(result.status_code, 200, result.text)
            topic = result.json()["clusters"][0]
            self.assertEqual(topic["evidenceCount"], 3)
            self.assertEqual(topic["keywords"], ["mysql"])
            self.assertEqual(len(topic["examples"]), 3)
            self.assertEqual(len(topic["subtopics"]), 3)
        self.assertEqual(db.background_policy(), start)
        self.assertEqual(interest.current_profile()["topics"][0]["label"], "MySQL 索引优化")
        self.assertEqual(self.model.await_count, 1)
        self.embed.assert_awaited_once()
        sent = " ".join(self.embed.await_args.args[1])
        for text in ["浏览历史", "仅曝光", "private.test"]:
            self.assertNotIn(text, sent)
        db.set_interest_preference("topic", "mysql 索引优化", "ignore")
        self.assertFalse(any(t.get("examples") for t in interest._RecommendationRun(None, None).topics))
        db.clear_interest_data()
        self.assertFalse(clusters._state(clusters._MANUAL))

    def test_shared_rank_and_manual_refresh_reuse(self) -> None:
        self.seed()
        asyncio.run(clusters.refresh())
        asyncio.run(clusters.refresh(manual=True))
        self.assertEqual(self.model.await_count, 1)
        self.embed.assert_awaited_once()
        rows = [{"id": str(i), "title": title, "content": title, "source_title": "rss",
                 "source_id": "rss", "fetched_at": self.now, "url": f"https://example.test/{i}"}
                for i, title in enumerate(["MySQL 索引技巧", "足球", "绘画"])]
        db.set_interest_preference("topic", "mysql 索引优化", "follow")
        first = interest.rank_daily_items(rows)[0]
        self.assertEqual(first["row"]["id"], "0")
        self.assertIn("MySQL 索引优化", first["reason"])

    def test_pause_and_negative_feedback(self) -> None:
        self.seed()
        db.set_background_policy("off")
        asyncio.run(clusters.refresh())
        self.embed.assert_not_awaited()
        db.set_background_policy("all")
        asyncio.run(clusters.refresh())
        self.assertEqual(len(clusters.topics()), 1)
        interest.record_reader_events([{"event_key": "dislike", "item_id": "联合索引",
                                        "event_type": "not_interested"}])
        topic = clusters.topics()[0]
        self.assertEqual(topic["evidenceCount"], 2)
        self.assertFalse(topic["established"])
        self.assertLess(topic["score"], 0.6)
        interest.record_reader_events([{"event_key": "another-dislike", "item_id": "回表",
                                        "event_type": "not_interested"}])
        self.assertFalse(clusters.topics())

    def test_chain_does_not_force_merge(self) -> None:
        items = [{"name": k, "quote": k, "hash": k} for k in "abc"]
        result = clusters._group("activity", items, [[1., 0.], [.8, .6], [.28, .96]])
        self.assertEqual(len(result), 1)
        self.assertEqual(len(result[0]["members"]), 2)

    def test_distinct_event_editions(self) -> None:
        items = [{"name": k, "quote": k, "hash": k} for k in ["Expo 2024", "Expo 2025"]]
        self.assertFalse(clusters._group("event", items, [[1., 0.]] * 2))

    def test_incremental_changes_only_send_new_examples(self) -> None:
        self.seed()
        asyncio.run(clusters.refresh(manual=True))
        self.add("beta", "其他主题二")
        self.add("gamma", "其他主题三")
        asyncio.run(clusters.refresh(manual=True))
        self.assertEqual(self.model.await_count, 2)
        self.assertNotIn("MySQL", self.model.await_args.args[1][1]["content"])
        self.assertEqual(self.embed.await_count, 2)
        self.assertCountEqual(self.embed.await_args.args[1], ["其他主题二", "其他主题三"])
        self.assertEqual(len(clusters.topics()), 2)

    def test_clear_during_analysis_cannot_restore_topics(self) -> None:
        self.seed()
        async def clear(*args: object) -> str:
            db.clear_interest_data()
            return self.respond(*args)
        self.model.side_effect = clear
        asyncio.run(clusters.refresh(manual=True))
        self.assertFalse(clusters._state(clusters._MANUAL))

    def test_failure_does_not_overwrite_previous_topics(self) -> None:
        self.seed()
        asyncio.run(clusters.refresh(manual=True))
        self.model.side_effect = None
        self.model.return_value = "invalid"
        self.add("other", "MySQL 性能")
        with self.assertRaises(ValueError):
            asyncio.run(clusters.refresh(manual=True))
        self.assertEqual(clusters.topics()[0]["evidenceCount"], 3)

    def test_singleton_is_cached_but_not_recommended(self) -> None:
        self.add("one", "MySQL 索引")
        asyncio.run(clusters.refresh())
        self.assertEqual(len(clusters._state(clusters._AUTO)["facets"]), 1)
        self.assertFalse(clusters.topics())
        self.embed.assert_not_awaited()

    def test_ungrounded_extraction_is_excluded(self) -> None:
        self.model.side_effect = None
        self.model.return_value = json.dumps({"articles": [{"id": 0, "labels": [
            {"kind": "entity", "name": "数据库", "quote": "凭空捏造"}]}]})
        self.assertEqual(asyncio.run(clusters._extract([{"hash": "a", "text": "文章"}])), {"a": {}})

    def test_missing_id_only_retries_missing_article(self) -> None:
        self.model.side_effect = [json.dumps({"articles": [{"id": 0, "labels": []}]}), json.dumps({"articles": [
            {"id": 0, "labels": [{"kind": "entity", "name": "MySQL", "quote": "MySQL"},
                                  {"kind": "activity", "name": "索引优化", "quote": "索引"}]}]})]
        samples = [{"hash": "a", "text": "未知"}, {"hash": "b", "text": "MySQL 索引"}]
        result = asyncio.run(clusters._extract(samples))
        self.assertEqual(set(result["b"]), {"entity", "activity"})
        self.assertEqual(json.loads(self.model.await_args.args[1][1]["content"]), [{"id": 0, "text": "MySQL 索引"}])

    def test_phrase_matches_without_leaking_into_cached_tokens(self) -> None:
        rows = [{"id": "review", "title": "Code Review", "content": "如何做 Code Review"}]
        tokenize = interest._tokenize_recommendation_candidates
        selected, docs = tokenize(rows, None, phrases=("code review",))
        self.assertIn("code review", selected[0][1])
        self.assertIn("code review", selected[0][2])
        self.assertIn("code review", docs[0])
        self.assertNotIn("code review", tokenize(rows, None)[1][0])

    def test_invalid_json_retries_once(self) -> None:
        self.model.side_effect = ['{"articles": [bad]}', '{"articles": [{"id": 0, "labels": []}]}']
        result = asyncio.run(clusters._extract([{"hash": "a", "text": "未知"}]))
        self.assertEqual(result, {"a": {}})
        self.assertEqual(self.model.await_count, 2)

    def test_vocabulary_local_reuse_and_pruning(self) -> None:
        samples = [{"hash": "a", "title": "黄铜打磨"}, {"hash": "b", "title": "黄铜清洁"}]
        raw = {"a": {"entity": {"name": "黄铜", "quote": "黄铜"}}, "b": {}}
        _, anchors, vocab = interest_lexicon.normalize(samples, raw, [])
        self.assertEqual(anchors[0]["members"], ["a", "b"])
        _, restored, _ = interest_lexicon.normalize(samples, {"a": {}, "b": {}}, vocab)
        self.assertEqual(restored, anchors)
        self.assertEqual(interest_lexicon.normalize([], {}, vocab), ({}, [], []))

    def test_normalization_respects_versions_and_boundaries(self) -> None:
        self.assertEqual(interest_lexicon.key("Ｆｏｏ ２"), "foo2")
        samples = [{"hash": "a", "title": "Bar 介绍"}, {"hash": "b", "title": "Barcode"}]
        old = [{"kind": "entity", "name": "Bar", "aliases": ["bar"]}]
        _, anchors, _ = interest_lexicon.normalize(samples, {"a": {}, "b": {}}, old)
        self.assertFalse(anchors)

    def test_lexicon_retains_original_spelling_without_upload(self) -> None:
        self.seed()
        asyncio.run(clusters.refresh())
        stored = clusters._state(clusters._AUTO)["vocabulary"]
        self.assertTrue(stored)
        self.add("new", "全新主题")
        asyncio.run(clusters.refresh(manual=True))
        self.assertEqual(self.model.await_count, 2)
        self.assertNotIn("MySQL", self.model.await_args.args[1][1]["content"])
        db.clear_interest_data()
        self.assertFalse(clusters._state(clusters._AUTO))

    def test_article_neighbors_recover_missing_action(self) -> None:
        rows = [{"hash": k, "title": k, "text": k} for k in ["甲", "乙", "丙"]]
        axes = {"甲": {"activity": {"name": "修理", "quote": "维修"}}, "乙": {}, "丙": {}}
        vectors = {"甲": [1., 0.], "乙": [.8, .6], "丙": [0., 1.], "修理": [1., 0.]}
        result = clusters._article_groups(rows, axes, vectors)
        self.assertEqual(result[0]["members"], ["甲", "乙"])
        self.assertEqual(result[0]["evidence"]["乙"], "乙")
        self.assertEqual(result[0]["keywords"], ["维修"])
        self.assertEqual(result[0]["kind"], "activity")

    def test_same_label_without_article_support_is_rejected(self) -> None:
        rows = [{"hash": k, "title": k, "text": k} for k in ["甲", "乙"]]
        axes = {k: {"activity": {"name": "制作", "quote": "制作"}} for k in ["甲", "乙"]}
        vectors = {"甲": [1., 0.], "乙": [0., 1.], "制作": [1., 0.]}
        self.assertEqual(clusters._article_groups(rows, axes, vectors), [])

    def test_article_vectors_without_actions_do_not_invent_behavior(self) -> None:
        rows = [{"hash": k, "title": k, "text": k} for k in ["甲", "乙"]]
        self.assertEqual(clusters._article_groups(rows, {"甲": {}, "乙": {}}, {}), [])
