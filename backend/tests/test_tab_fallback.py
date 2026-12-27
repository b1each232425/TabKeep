import unittest
from unittest.mock import AsyncMock, patch

from routers.classify import classify
from schemas.classify import ClassifyRequest
from schemas.config import TabCategory
from schemas.tab import TabData
from services.classifier import classify_tabs


class TabFallbackTests(unittest.IsolatedAsyncioTestCase):
    async def test_domain_fallback_only_if_no_categories_or_model(self) -> None:
        tabs = [TabData(id=1, title="网页", url="https://example.org/")]
        custom = [TabCategory(id="dev", name="开发")]
        with (
            patch("routers.classify.storage.get_model_config", return_value=None) as model,
            patch("services.classifier.chat_completion", new_callable=AsyncMock) as chat,
        ):
            for categories in ([], [TabCategory(id="legacy", name="其他")], custom):
                response = await classify(ClassifyRequest(tabs=tabs, categories=categories, domainFallback=True))
                self.assertEqual(response.mode, "domain")
                self.assertEqual(response.result, {})
                self.assertIsNone(response.error)
            model.assert_called_once()
            chat.assert_not_awaited()
            # 旧版没有请求本地分组，不能把空映射误当作完整结果。
            legacy = await classify(ClassifyRequest(tabs=tabs, categories=custom))
            self.assertTrue(legacy.error)

    async def test_configured_model_failure_does_not_regroup_by_domain(self) -> None:
        req = ClassifyRequest(tabs=[TabData(id=1, title="网页", url="https://example.org/")],
                              categories=[TabCategory(id="custom", name="学习")], domainFallback=True)
        with patch("routers.classify.storage.get_model_config"), \
             patch("services.classifier.chat_completion", new_callable=AsyncMock, side_effect=RuntimeError("连接超时")):
            result = await classify(req)
        self.assertEqual(result.mode, "topic")
        self.assertEqual(result.error, "连接超时")

    async def test_missing_model_results_leave_tabs_untouched(self) -> None:
        tabs = [TabData(id=1, title="网页", url="https://example.org/")]
        categories = [TabCategory(id="custom", name="学习")]
        req = ClassifyRequest(tabs=tabs, categories=categories, domainFallback=True)
        for raw in ("{}", '{"99":"学习"}', '{"1":null}', '{"1":"未知类别"}'):
            with patch("routers.classify.storage.get_model_config"), \
                 patch("services.classifier.chat_completion", new_callable=AsyncMock, return_value=raw):
                result = await classify(req)
            self.assertTrue(result.error)
            self.assertEqual(result.result, {})
            self.assertEqual(result.mode, "topic")

    async def test_preview_uses_draft_without_changing_settings(self) -> None:
        req = ClassifyRequest(tabs=[TabData(id=1, title="Example", url="https://example.org")],
                              categories=[TabCategory(id="draft", name="学习")])
        with patch("routers.classify.storage.get_tab_categories") as saved, \
             patch("routers.classify.storage.get_model_config"), \
             patch("routers.classify.storage.sync_config") as write, \
             patch("services.classifier.chat_completion", new_callable=AsyncMock, return_value='{"1":"学习"}'):
            self.assertEqual((await classify(req)).result, {1: "学习"})
            saved.assert_not_called()
            write.assert_not_called()

    async def test_model_only_receives_titles_and_site_names(self) -> None:
        tabs = [
            TabData(id=1, title="技术文档\n第一章", url="https://docs.example.org/private?access=token#secret"),
            TabData(id=2, title="https://example.org/private?x=secret", url="https://example.org/private?x=secret"),
            TabData(id=3, title="secret", url="https://user:pass@example.org/private"),
            TabData(id=4, title="secret", url="file:///private"),
            TabData(id=5, title="secret", url="http://[bad"),
            TabData(id=6, title="secret", url="chrome://settings/"),
        ]
        categories = [TabCategory(id="custom", name="学习")]
        reply = '{"1":"学习","2":"学习"}'
        with patch("services.classifier.chat_completion", new_callable=AsyncMock, return_value=reply) as chat:
            result, _ = await classify_tabs(None, categories, tabs)
        text = chat.await_args.args[1][1]["content"]
        self.assertNotRegex(text, r"private|token|secret|user:pass|bad|chrome:")
        self.assertIn("技术文档 第一章", text)
        self.assertIn("docs.example.org", text)
        self.assertEqual(result[1], "学习")
        self.assertIn("private?access=token", tabs[0].url)

    async def test_missing_and_unknown(self):
        tabs = [TabData(id=i, title="Example", url="https://example.org") for i in range(4)]
        raw = '{"0":" 开发 ","1":"未分类","2":"新组","9":"开发"}'
        with patch("services.classifier.chat_completion", new_callable=AsyncMock, return_value=raw):
            result, _ = await classify_tabs(None, [TabCategory(id="a", name="开发")], tabs)
        self.assertEqual(result, {0: "开发", 1: "其他", 2: "其他", 3: "其他"})

    async def test_no_custom_categories(self):
        req = ClassifyRequest(tabs=[TabData(id=1, title="Example", url="https://example.org")])
        for categories in ([], [TabCategory(id="old", name="其他")]):
            with patch("routers.classify.storage.get_tab_categories", return_value=categories), patch("routers.classify.storage.get_model_config") as model:
                self.assertEqual((await classify(req)).result, {1: "其他"})
                model.assert_not_called()
