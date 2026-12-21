import asyncio
import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
from fastapi import FastAPI

import dev_model_debug as debug
from schemas.config import ModelConfig
from services import chatgpt_plan, llm, storage


class ModelDebugTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.api = ModelConfig(model="gemini", apiKey="secret-key",
                               baseURL="https://user:pass@example.org/v1?token=secret")
        self.plan = self.api.model_copy(update=dict(provider="chatgpt", chatgptAccount="private-id",
                                                    chatgptModel="gpt-selected"))
        debug._recent.clear()
        self.addCleanup(debug._recent.clear)

    async def test_api_response_model_and_redaction(self):
        response = SimpleNamespace(model="gemini-reported", usage=None, choices=[
            SimpleNamespace(message=SimpleNamespace(content="private-reply"))])
        with patch.object(storage, "get_model_config", return_value=self.api), \
                patch.object(llm, "AsyncOpenAI") as api:
            api.return_value.chat.completions.create = AsyncMock(return_value=response)
            record = await debug.probe()
            self.assertEqual(record["returned"], "gemini-reported")
            self.assertEqual(record["host"], "example.org")
            self.assertEqual(record["model"], "gemini")
            self.assertEqual(record["status"], "success")
            snapshot = json.dumps(debug.snapshot())
            for value in ["user:pass", "secret", "private-reply", "Reply only"]:
                self.assertNotIn(value, snapshot)

    async def test_chatgpt_stream_and_no_fallback(self):
        events = ('data: {"type":"response.output_text.delta","delta":"OK"}\n\n'
                  'data: {"type":"response.completed","response":{"model":"gpt-reported"}}\n\n')
        factory = httpx.AsyncClient
        def respond(request):
            self.assertEqual(str(request.url), "https://api.openai.com/v1/responses")
            return httpx.Response(200, text=events)
        with patch.object(llm, "observer", debug.observe), patch.object(llm, "AsyncOpenAI") as api, \
                patch.object(storage, "get_model_config", return_value=self.plan), \
                patch.object(chatgpt_plan, "access", return_value={}) as access, \
                patch.object(httpx, "AsyncClient", side_effect=lambda **kw: factory(
                    transport=httpx.MockTransport(respond), **kw)):
            self.assertEqual(await llm.chat_completion(self.plan, []), "OK")
            access.side_effect = RuntimeError("private-error")
            failed = await debug.probe()
            self.assertEqual(failed["status"], "failed")
            self.assertIsNone(failed["returned"])
            snapshot = debug.snapshot()
            self.assertEqual(snapshot["active"]["model"], "gpt-selected")
            self.assertEqual(snapshot["calls"][1]["returned"], "gpt-reported")
            self.assertNotIn("private", json.dumps(snapshot))
            self.assertNotIn("gemini", json.dumps(snapshot))
            api.assert_not_called()

    async def test_limit_and_timeout(self):
        with patch.object(storage, "get_model_config", return_value=self.api), \
                patch.object(llm, "complete_request", side_effect=asyncio.TimeoutError):
            for _ in range(51):
                await debug.probe()
        self.assertEqual(len(debug._recent), 50)
        self.assertEqual(debug._recent[0]["status"], "timeout")

    async def test_desktop_only(self):
        app = FastAPI()
        app.include_router(debug.router)
        client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")
        self.addAsyncCleanup(client.aclose)
        with patch.object(storage, "get_api_token", return_value="owner"), \
                patch("services.auth.is_auth_disabled", return_value=False):
            self.assertEqual((await client.get("/debug/model")).status_code, 401)
            self.assertEqual((await client.post("/debug/model/test")).status_code, 401)
            self.assertEqual((await client.get("/debug/model", headers={"X-TabKeep-Token": "owner"})).status_code, 200)
