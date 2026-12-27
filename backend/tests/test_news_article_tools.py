"""文章工具仅通过资讯会话或令牌访问，测试使用隔离数据且不调用外部服务。"""

import unittest
from unittest.mock import AsyncMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import news
from schemas.config import ModelConfig
from schemas.knowledge import KnowledgeConfig
from services import storage
from services.knowledge import db as knowledge_db
from services.news import board_store, db, direct_translation, web_sessions
from services.news.web_auth import NEWS_SESSION_COOKIE
from tests.helpers import IsolatedBackendState


class ArticleToolTests(unittest.TestCase):
    prefix = "/news/article-tools/"
    url = "https://example.test/one"
    date = "2026-12-01T00:00:00Z"

    def setUp(self) -> None:
        workspace = IsolatedBackendState(f"article-tools-{self._testMethodName}")
        workspace.setup()
        self.addCleanup(workspace.teardown)
        db.init_db()
        db.create_source("source", "https://example.test/feed", "来源", self.date)
        db.complete_fetch("source", None, None, None, self.date, [{
            "id": "one", "dedupe_key": "one", "title": "First story", "content": "A long journey.",
            "url": self.url, "author": None, "published_at": self.date, "image_url": None, "image_asset": None,
        }])
        app = FastAPI()
        app.include_router(news.router)
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        self.addCleanup(web_sessions.restore_sessions, web_sessions.active_sessions())
        session = web_sessions.exchange_ticket(web_sessions.create_ticket())
        assert session
        self.client.cookies.set(NEWS_SESSION_COOKIE, session)
        auth = patch("services.news.web_auth.is_auth_disabled", return_value=False)
        auth.start()
        self.addCleanup(auth.stop)
        direct = patch("services.news.direct_translation.load_config", return_value=None)
        self.provider = direct.start()
        self.addCleanup(direct.stop)
        model = patch("services.llm.chat_completion", new_callable=AsyncMock, return_value="示例")
        self.model = model.start()
        self.addCleanup(model.stop)

    def test_all_operations_require_authorization(self) -> None:
        self.client.cookies.clear()
        for action, payload in [
            ("translate", {"itemId": "one"}), ("explain", {"text": "journey"}), ("note", {"url": self.url}),
        ]:
            response = self.client.post(self.prefix + action, json=payload)
            self.assertEqual(response.status_code, 401)
        self.provider.assert_not_called()
        self.model.assert_not_called()

    def test_translate_uses_original_body_and_only_selected_service(self) -> None:
        config = direct_translation.DirectTranslationConfig(provider="baidu")
        self.provider.return_value = config
        with patch.object(direct_translation, "translate_to_simplified_chinese", return_value="漫长的旅程。") as service:
            response = self.client.post(self.prefix + "translate", json={"itemId": "one"})
            self.assertEqual(response.json(), {"text": "漫长的旅程。"})
            service.assert_awaited_once_with("A long journey.", config)
        self.model.assert_not_called()
        self.assertEqual(db.get_item("one")["content"], "A long journey.")

    def test_existing_translation_needs_no_provider(self) -> None:
        db.save_item_translation("one", "第一篇", "已翻译", "model", self.date)
        response = self.client.post(self.prefix + "translate", json={"itemId": "one"})
        self.assertEqual(response.json(), {"text": "已翻译"})
        self.provider.assert_not_called()
        self.model.assert_not_called()

    def test_missing_article_and_settings(self) -> None:
        self.assertEqual(self.client.post(self.prefix + "translate", json={"itemId": "missing"}).status_code, 404)
        self.assertEqual(self.client.post(self.prefix + "translate", json={"itemId": "one"}).status_code, 409)
        self.assertEqual(self.client.post(self.prefix + "explain", json={"text": "journey"}).status_code, 409)
        self.model.assert_not_called()

    def test_monitor_events_are_not_article_text(self) -> None:
        with db.connect() as conn:
            conn.execute("UPDATE news_sources SET source_type = 'web_monitor'")
        self.assertEqual(self.client.post(self.prefix + "translate", json={"itemId": "one"}).status_code, 404)
        self.provider.assert_not_called()
        self.model.assert_not_called()

    def test_incomplete_model_config_does_not_attempt_remote_calls(self) -> None:
        config = ModelConfig(model="demo", baseURL="https://example.test")
        with patch.object(storage, "get_model_config", return_value=config):
            response = self.client.post(self.prefix + "explain", json={"text": "journey"})
            self.assertEqual(response.status_code, 409)
        self.model.assert_not_called()

    def test_model_translation_and_explanation_only_send_expected_text(self) -> None:
        config = ModelConfig(model="demo", baseURL="https://example.test", apiKey="test")
        with patch.object(storage, "get_model_config", return_value=config):
            for action, body, expected in [
                ("translate", {"itemId": "one"}, "A long journey."),
                ("explain", {"text": " journey "}, "journey"),
            ]:
                response = self.client.post(self.prefix + action, json=body)
                self.assertEqual(response.json(), {"text": "示例"})
                self.assertEqual(self.model.await_args.args[1][1], {"role": "user", "content": expected})
            self.model.side_effect = RuntimeError("private details")
            response = self.client.post(self.prefix + "explain", json={"text": "journey"})
            self.assertEqual(response.status_code, 502)
            self.assertNotIn("private details", response.text)

    def test_reject_invalid_selection_and_oversized_article(self) -> None:
        for selection in [" ", "a" * 1001]:
            response = self.client.post(self.prefix + "explain", json={"text": selection})
            self.assertEqual(response.status_code, 422)
        with db.connect() as conn:
            conn.execute("UPDATE news_items SET content = ?", ("a" * 30001,))
        response = self.client.post(self.prefix + "translate", json={"itemId": "one"})
        self.assertEqual(response.status_code, 422)
        self.provider.assert_not_called()
        self.model.assert_not_called()

    def test_favorite_note_searchable_locally_and_not_overwritten(self) -> None:
        board_store.save("favorites", db.get_item("one"))
        with patch("services.knowledge.indexing.index_vectors") as vectors:
            response = self.client.post(self.prefix + "note", json={"url": self.url})
            self.assertEqual(response.json(), {"created": True, "hasContent": True})
            with db.connect() as conn:
                conn.execute("UPDATE news_items SET content = 'updated'")
            duplicate = self.client.post(self.prefix + "note", json={"url": self.url})
            self.assertFalse(duplicate.json()["created"])
            vectors.assert_not_called()
        notes = knowledge_db.find_local_notes("journey")
        self.assertEqual([row["url"] for row in notes], [self.url])
        self.assertEqual(knowledge_db.find_local_notes("updated"), [])
        self.model.assert_not_called()

    def test_chart_favorite_can_be_saved_as_link_only(self) -> None:
        chart_url = "https://example.test/chart"
        payload = {"url": chart_url}
        self.assertEqual(self.client.post(self.prefix + "note", json=payload).status_code, 404)
        board_store.save("favorites", {"title": "热点", "url": chart_url})
        with patch.object(storage, "get_knowledge_config", return_value=KnowledgeConfig(enabled=False)):
            self.assertEqual(self.client.post(self.prefix + "note", json=payload).status_code, 409)
        response = self.client.post(self.prefix + "note", json=payload)
        self.assertEqual(response.json(), {"created": True, "hasContent": False})
        self.assertEqual(knowledge_db.find_local_notes("热点")[0]["url"], chart_url)
