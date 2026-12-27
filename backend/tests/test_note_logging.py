"""用合成笔记与模拟服务验证日志，连调试日志和异常上下文一起检查。"""

import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import AsyncMock, Mock, patch

import httpx

from routers import notes
from schemas.collection import CollectionSettings
from schemas.config import ModelConfig, NoteAdapterConfig
from schemas.summary import SummarizeRequest
from services.note import factory, local, obsidian, siyuan
from services.note.base import SaveRequest


class NoteLoggingTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        # 在日志级别和格式化之前捕获全部参数，禁止凭据或正文进入日志记录。
        self.log = Mock()
        for module in (notes, factory, local, obsidian, siyuan):
            self.enterContext(patch.object(module, "logger", self.log))
        self.enterContext(patch.object(notes.storage, "get_collection", return_value=CollectionSettings()))
        self.enterContext(patch.object(notes, "index_saved_note", AsyncMock()))
        self.enterContext(patch("services.news.interest.record_saved_article"))
        self.config = NoteAdapterConfig(provider="siyuan", token="privmark-token",
                                        endpoint="https://privmark-service.invalid",
                                        defaultNotebook="privmark-book")
        self.enterContext(patch.object(notes.storage, "get_note_adapter", return_value=self.config))
        self.req = SaveRequest(title="privmark-title", url="https://privmark-page.invalid/?key=privmark-secret",
                               content="privmark-content", mode="full", notebook_id="privmark-book")
        client = self.enterContext(patch.object(siyuan.httpx, "AsyncClient"))
        self.post = AsyncMock()
        client.return_value.__aenter__.return_value.post = self.post

    def tearDown(self) -> None:
        self.log.exception.assert_not_called()
        self.log.opt.assert_not_called()
        self.assertNotIn("privmark", str(self.log.mock_calls).lower())

    async def test_files_and_unknown_provider(self) -> None:
        root = Path(self.enterContext(TemporaryDirectory(prefix="privmark-root-")))
        self.enterContext(patch.object(local, "DATA_DIR", root / "privmark-local"))
        self.enterContext(patch.object(local, "_last_write", None))
        self.config.vault = str(root / "privmark-vault")
        self.config.defaultFolder = "privmark-folder"
        self.config.writeMode = "privmark-mode"
        for provider in ("obsidian", "local", "privmark-unknown"):
            self.config.provider = provider
            self.assertTrue((await notes.test_connection())["ok"])
            self.req.mode = "privmark-request-mode"
            result = await notes.save_tab(self.req)
            self.assertTrue(result.ok)
            self.assertIn("privmark", result.note_id)
        self.assertIn("/notes/save", str(self.log.mock_calls))
        self.assertIn("obsidian", str(self.log.mock_calls))

    async def test_file_errors_stay_in_response(self) -> None:
        root = Path(self.enterContext(TemporaryDirectory(prefix="privmark-root-")))
        self.enterContext(patch.object(local, "DATA_DIR", root / "privmark-local"))
        self.config.vault = str(root / "privmark-vault")
        for provider in ("obsidian", "local"):
            self.config.provider = provider
            with patch.object(Path, "open", side_effect=PermissionError("privmark-path")):
                result = await notes.save_tab(self.req)
                self.assertFalse(result.ok)
                self.assertIn("privmark-path", result.error)
            with patch.object(Path, "mkdir", side_effect=PermissionError("privmark-probe")):
                probe = await notes.test_connection()
                self.assertFalse(probe["ok"])
                self.assertIn("privmark-probe", probe["error"])
        self.assertIn("PermissionError", str(self.log.mock_calls))

    async def test_siyuan_create_append_and_export(self) -> None:
        request = httpx.Request("POST", self.config.endpoint)
        self.post.side_effect = [
            httpx.Response(200, request=request, json={"code": 0, "data": payload})
            for payload in ({"notebooks": [{"id": "privmark-book", "name": "privmark-name"}]},
                            "privmark-doc", [{"id": "privmark-resolved"}], {},
                            {"hPath": "/privmark-file", "content": "privmark-markdown"})
        ]
        self.assertEqual((await notes.save_tab(self.req)).note_id, "privmark-doc")
        self.req.target_doc = "/privmark-target"
        self.assertEqual((await notes.save_tab(self.req)).note_id, "privmark-resolved")
        adapter = siyuan.SiYuanAdapter(self.config)
        self.assertEqual(await adapter.export_markdown("privmark-doc"), ("/privmark-file", "privmark-markdown"))
        self.assertIn("privmark-token", str(self.post.await_args_list))
        self.assertIn("privmark-content", str(self.post.await_args_list))
        self.assertIn("siyuan", str(self.log.mock_calls))

    async def test_siyuan_connection_errors_and_server_responses(self) -> None:
        request = httpx.Request("POST", self.config.endpoint)
        self.post.side_effect = [
            httpx.ConnectError("privmark-dns"), httpx.ReadTimeout("privmark-timeout"),
            httpx.RemoteProtocolError("privmark-protocol"), ValueError("privmark-unknown"),
            httpx.Response(503, request=request, text="privmark-http"),
            httpx.Response(200, request=request, text="privmark-invalid-json"),
            httpx.Response(200, request=request, json={"code": "privmark-code", "msg": "privmark-error"}),
        ]
        for _ in range(7):
            result = await notes.test_connection()
            self.assertFalse(result["ok"])
            self.assertTrue(result["error"])
        self.assertIn("privmark-error", result["error"])
        self.assertIn("ReadTimeout", str(self.log.mock_calls))
        self.assertIn("503", str(self.log.mock_calls))

    async def test_list_sync_and_save_failures(self) -> None:
        error = RuntimeError("privmark-server")
        with patch.object(siyuan.SiYuanAdapter, "_post", side_effect=error):
            with self.assertRaisesRegex(RuntimeError, "privmark-server"):
                await notes.get_notebooks()
            self.assertEqual(await notes.get_notebook_docs("privmark-book"), [])
            adapter = siyuan.SiYuanAdapter(self.config)
            with self.assertRaisesRegex(RuntimeError, "privmark-server"):
                await adapter.export_markdown("privmark-doc")
            self.req.target_doc = "/privmark-target"
            result = await notes.save_tab(self.req)
            self.assertFalse(result.ok)
            self.assertIn("/privmark-target", result.error)
        self.assertIn("RuntimeError", str(self.log.mock_calls))

    async def test_summary_error_is_returned_without_logging_content(self) -> None:
        config = ModelConfig(model="privmark-model", baseURL="https://privmark-model.invalid", apiKey="privmark-key")
        self.enterContext(patch.object(notes.storage, "get_model_config", return_value=config))
        self.enterContext(patch.object(notes.storage, "get_summary_template", return_value=None))
        self.enterContext(patch("services.summarizer.summarize_content", side_effect=RuntimeError("privmark-llm")))
        result = await notes.summarize(SummarizeRequest(title=self.req.title, url=self.req.url, content=self.req.content))
        self.assertFalse(result.ok)
        self.assertIn("privmark-llm", result.error)
        self.assertIn("RuntimeError", str(self.log.mock_calls))
