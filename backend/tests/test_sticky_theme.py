import json

from unittest import IsolatedAsyncioTestCase, TestCase
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException
from httpx import Request, Response
from openai import APIStatusError

from services.sticky_theme import generate_themes, parse_themes
from schemas.sticky_theme import ThemeRequest


class ThemeTests(TestCase):
    def test_theme_validation(self) -> None:
        items = [dict(mode=m, x=72, y=30, background="#132134", accent="#ffeeaa")
                 for m in ("cover", "immersive", "minimal")]
        self.assertEqual(len(parse_themes(" ```json\n" + json.dumps(items) + "\n```")), 3)
        with self.assertRaises(ValueError):
            parse_themes(json.dumps(items[:2]))
        controls = dict(shape="cut", surface="outline", divider="dots", bar="#121212",
                        highlight="#00ffff", motif=["00122100"] * 8)
        items[0]["controls"] = controls
        self.assertIsNotNone(parse_themes(json.dumps(items))[0].controls)
        self.assertNotIn("motif", parse_themes(json.dumps(items))[0].controls.model_dump())
        for invalid in ({"accent": "url(https://invalid.example)"}, {"x": 101}, {"mode": "minimal"}):
            with self.assertRaises(ValueError):
                parse_themes(json.dumps([items[0] | invalid, *items[1:]]))
        controls.pop("motif")
        result = parse_themes(json.dumps(items[::-1]))
        self.assertEqual([item.mode for item in result], ["cover", "immersive", "minimal"])
        self.assertEqual(result[0].controls.shape, "cut")
        controls["shape"] = "unknown"
        self.assertIsNone(parse_themes(json.dumps(items))[0].controls)


class GenerationTests(IsolatedAsyncioTestCase):
    async def test_error_messages(self) -> None:
        request = ThemeRequest(image="data:image/jpeg;base64,AAAA")
        response = Response(429, request=Request("POST", "https://example.invalid"))
        with patch("services.sticky_theme.storage.get_model_config") as config, \
                patch("services.sticky_theme.chat_completion", new_callable=AsyncMock) as chat:
            config.return_value.provider = "api"
            chat.side_effect = [TimeoutError(), APIStatusError("private", response=response, body=None), "[]"]
            for message in ("超时", "限流", "格式"):
                with self.assertRaises(HTTPException) as exc:
                    await generate_themes(request)
                self.assertIn(message, exc.exception.detail)

