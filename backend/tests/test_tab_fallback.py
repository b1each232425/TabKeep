import unittest
from unittest.mock import AsyncMock, patch

from routers.classify import classify
from schemas.classify import ClassifyRequest
from schemas.config import TabCategory
from schemas.tab import TabData
from services.classifier import classify_tabs


class TabFallbackTests(unittest.IsolatedAsyncioTestCase):
    async def test_preview_uses_draft_without_changing_settings(self):
        req = ClassifyRequest(tabs=[TabData(id=1, title="Example", url="https://example.org")],
                              categories=[TabCategory(id="draft", name="学习")])
        with patch("routers.classify.storage.get_tab_categories") as saved, \
             patch("routers.classify.storage.get_model_config"), \
             patch("routers.classify.storage.sync_config") as write, \
             patch("services.classifier.chat_completion", new_callable=AsyncMock, return_value='{"1":"学习"}'):
            self.assertEqual((await classify(req)).result, {1: "学习"})
            saved.assert_not_called()
            write.assert_not_called()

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
