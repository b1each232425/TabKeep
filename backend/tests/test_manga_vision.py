import unittest
from unittest.mock import AsyncMock, patch

from schemas.ocr import MangaOcrRequest, MangaOcrRegionResult
from services import manga_vision as vision


class VisionTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.request = MangaOcrRequest(imageBase64="unused", vision=True, regions=[
            dict(id=str(i), x=10, y=20, width=80, height=90, confidence=0.4)
            for i in range(2)
        ])
        self.rows = [MangaOcrRegionResult(id=str(i), text=text)
                     for i, text in enumerate(["おいでおいて", "炊飲器"])]
        for name, target in [("model", "storage.get_model_config"), ("images", "_images"),
                             ("chat", "chat_completion")]:
            mock = patch("services.manga_vision." + target, new_callable=AsyncMock if name == "chat" else None)
            setattr(self, name, mock.start())
            self.addCleanup(mock.stop)
        self.images.return_value = []

    async def test_off_or_easy_does_not_send(self):
        self.request.vision = False
        await vision.refine(self.request, self.rows)
        self.request.vision = True
        for box, row in zip(self.request.regions, self.rows):
            box.confidence = 0.95
            row.text = "こんにちは"
        await vision.refine(self.request, self.rows)
        self.images.assert_not_called()
        self.chat.assert_not_called()

    async def test_match_by_id(self):
        self.chat.return_value = '[{"id":1,"text":"炊飯器"},{"id":0,"text":"おいでおいで"}]'
        result, _ = await vision.refine(self.request, self.rows)
        self.assertEqual([r.text for r in result], ["おいでおいで", "炊飯器"])
        self.assertEqual(self.rows[1].text, "炊飲器")

    async def test_invalid_response_and_timeout(self):
        self.chat.side_effect = ['[{"id":0,"text":"おいでおいで"},{"id":0,"text":"炊飯器"}]',
                                 TimeoutError(), "invalid"]
        for _ in range(3):
            result, _ = await vision.refine(self.request, self.rows)
            self.assertEqual(result, self.rows)

    def test_suspicious_rewrites(self):
        self.assertFalse(vision._accept("まかせっきり", "まかせきり"))
        self.assertFalse(vision._accept("つくづく万事を母さんにまかせっきりだったのね", "つぐづぐ万事を母さんにまかせきりだったのね"))
        self.assertFalse(vision._accept("まかせっきり", "……"))
        self.assertFalse(vision._accept("まかせっきり", "全然違う文章"))
