import json
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

import httpx
from services import chatgpt_plan as plan, storage, llm


class PlanTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.enterContext(patch.object(plan, "location", return_value=Path(folder.name) / "session.bin"))
        vault = self.enterContext(patch.object(plan.config_vault, "vault"))
        key = plan.Fernet.generate_key()
        vault._read_blob.return_value = key
        self.enterContext(patch.object(plan, "recent", ""))
        self.enterContext(patch.object(plan, "notice", ""))
        plan.save({"host": "test", "accounts": {"client": {
            "sub": "uid", "label": "me", "refresh": "private-refresh", "access": "private-access",
            "scopes": ["chatgpt.tokens.use.direct"], "expires": 9999999999}}})

    def test_cancel_and_retry(self):
        workers = []
        with patch.object(plan.threading, "Thread") as thread:
            thread.side_effect = lambda **kw: workers.append(kw) or unittest.mock.Mock()
            plan.login("client")
            self.assertTrue(plan.status()["pending"])
            plan.cancel_login()
            self.assertFalse(plan.status()["pending"])
            self.assertTrue(plan.status()["accounts"][0]["connected"])
            plan.login("")
            try:
                with patch.object(plan.os, "startfile", create=True) as launch:
                    plan.authorize(*workers[0]["args"])
                    launch.assert_not_called()
                self.assertTrue(plan.status()["pending"])
                self.assertEqual(plan.status()["notice"], "")
            finally:
                plan.cancel_login()

    def test_callback_and_logout(self):
        responses = []

        def browser(url):
            query = parse_qs(urlsplit(url).query)
            def callback():
                for state in ("wrong", query["state"][0]):
                    responses.append(httpx.get(query["redirect_uri"][0], trust_env=False,
                        params=dict(state=state, code="code", client_id="new")).status_code)
            threading.Thread(target=callback).start()

        with patch.object(plan.os, "startfile", browser, create=True), patch.object(
                plan, "grant", return_value=({"refresh": "private-new"}, "id")), patch.object(
                plan, "verify", return_value={"sub": "new-user"}):
            plan.authorize("test", "")
        self.assertEqual(responses, [400, 200])
        self.assertEqual(plan.recent, "new")
        self.assertNotIn("private-", json.dumps(plan.status()))
        self.assertNotIn(b"private-", plan.location().read_bytes())
        with patch.object(plan, "discovery", return_value="https://auth.openai.com/revoke"), patch.object(httpx, "post"):
            plan.logout("new")
        with self.assertRaises(ValueError):
            plan.access("new")

    def test_refresh_and_permissions(self):
        with patch.object(httpx, "post") as post:
            post.return_value.json.return_value = {"scope": "openid"}
            with self.assertRaises(ValueError):
                plan.grant("client", grant_type="authorization_code")
            data = plan.read()
            data["accounts"]["client"]["expires"] = 0
            plan.save(data)
            post.return_value.json.return_value = dict(access_token="new", refresh_token="next", expires_in=3600)
            self.assertEqual(plan.access("client")["Authorization"], "Bearer new")
            self.assertEqual(plan.read()["accounts"]["client"]["refresh"], "next")

    async def test_stream_and_no_api_fallback(self):
        config = dict(model="old", baseURL="https://unused.invalid", apiKey="old-key",
                      provider="chatgpt", chatgptAccount="client", chatgptModel="selected")
        with patch.dict(storage._state, modelConfig=config):
            model = storage.get_model_config()
            self.assertEqual(model.model, "selected")
            self.assertEqual(storage.model_settings()["modelConfig"].model, "old")

        codes = [200, 429, 200]
        def respond(request):
            self.assertEqual(str(request.url), plan.API + "/responses")
            body = json.loads(request.content)
            self.assertTrue(body["stream"])
            self.assertFalse(body["store"])
            code = codes.pop(0)
            events = 'data: {"type":"response.output_text.delta","delta":"hello"}\n\n'
            if codes:
                events += 'data: {"type":"response.completed"}\n\n'
            return httpx.Response(code, text=events)

        factory = httpx.AsyncClient
        with patch.object(llm, "AsyncOpenAI") as api, patch.object(httpx, "AsyncClient",
                side_effect=lambda **kw: factory(transport=httpx.MockTransport(respond), **kw)):
            self.assertEqual(await llm.chat_completion(model, []), "hello")
            for _ in range(2):
                with self.assertRaises(RuntimeError):
                    await llm.chat_completion(model, [])
            api.assert_not_called()
