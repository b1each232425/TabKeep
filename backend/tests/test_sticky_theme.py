import json

from unittest import IsolatedAsyncioTestCase, TestCase
from unittest.mock import AsyncMock, MagicMock, patch

from fastapi import HTTPException
from httpx import Request, Response
from openai import APIStatusError

from schemas.config import ModelConfig
from services.llm import complete_request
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
    async def test_theme_providers(self) -> None:
        request = ThemeRequest(image="data:image/jpeg;base64,AAAA", direction="浅色")
        raw = json.dumps([dict(mode=m, x=50, y=50, background="#112233", accent="#ffeeaa")
                          for m in ("cover", "immersive", "minimal")])
        cfg = ModelConfig(model="vision", baseURL="https://example.invalid", apiKey="test")
        with patch("services.storage.get_model_config", return_value=cfg), \
                patch("services.llm.AsyncOpenAI") as client, \
                patch("services.chatgpt_plan.complete", new_callable=AsyncMock, return_value=raw) as plan:
            response = MagicMock()
            response.choices[0].message.content = raw
            create = AsyncMock(return_value=response)
            client.return_value.chat.completions.create = create
            self.assertEqual(len(await generate_themes(request)), 3)
            parts = create.await_args.kwargs["messages"][0]["content"]
            self.assertEqual(parts[1], {"type": "image_url", "image_url": {"url": request.image}})
            plan.assert_not_called()
            cfg.provider = "chatgpt"
            cfg.chatgptAccount, cfg.chatgptModel = "account", "vision-plan"
            cfg.apiKey = ""
            self.assertEqual(len(await generate_themes(request)), 3)
            self.assertEqual(plan.await_args.args[:2], ("account", "vision-plan"))
            content = plan.await_args.args[2][0]["content"]
            self.assertEqual(content[0]["type"], "input_text")
            self.assertIn(request.direction, content[0]["text"])
            self.assertEqual(content[1]["image_url"], request.image)
            self.assertEqual(content[1]["type"], "input_image")
            create.assert_awaited_once()
            cfg.enabled = False
            with self.assertRaises(HTTPException) as error:
                await generate_themes(request)
            self.assertEqual(error.exception.status_code, 400)
            plan.assert_awaited_once()

    async def test_subscription_multiple_images(self) -> None:
        cfg = ModelConfig(provider="chatgpt", model="", baseURL="")
        parts = [{"type": "text", "text": "#0"}, {"type": "image_url", "image_url": {"url": "a"}},
                 {"type": "text", "text": "#1"}, {"type": "image_url", "image_url": {"url": "b"}}]
        system = {"role": "system", "content": "识图"}
        with patch("services.chatgpt_plan.complete", new_callable=AsyncMock) as plan:
            await complete_request(cfg, [system, {"role": "user", "content": parts}])
            messages = plan.await_args.args[2]
            self.assertEqual(messages[0], system)
            self.assertEqual([p.get("text", p.get("image_url")) for p in messages[1]["content"]],
                             ["#0", "a", "#1", "b"])
            self.assertEqual(parts[1]["type"], "image_url")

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

