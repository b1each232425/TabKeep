import asyncio
import unittest
from unittest.mock import AsyncMock, patch

from schemas.config import NoteAdapterConfig
from schemas.knowledge import KnowledgeConfig
from services import storage
from services.knowledge import background as bg, db, indexing, vector_store
from services.note.base import DocNode, NotebookInfo, SaveRequest, SaveResult
from tests.helpers import IsolatedBackendState


class BackgroundTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.workspace = IsolatedBackendState("background-" + self._testMethodName)
        self.root = self.workspace.setup() / "vault"
        self.addCleanup(self.workspace.teardown)
        self.root.mkdir()
        self.config = KnowledgeConfig()
        self.note = NoteAdapterConfig(provider="obsidian", vault=str(self.root))
        self.enterContext(patch.object(storage, "get_knowledge_config", lambda: self.config))
        self.enterContext(patch.object(storage, "get_note_adapter", lambda: self.note))
        bg.initialize()

    async def test_idle_worker_wakes_after_thread_commit(self) -> None:
        idle = asyncio.Event()
        handled = asyncio.Event()

        async def check() -> bool:
            busy = await original()
            if not busy:
                idle.set()
            return busy

        original = bg.step
        self.config.enabled = True
        self.enterContext(patch.object(bg, "request_sync"))
        self.enterContext(patch.object(bg, "step", check))
        self.enterContext(patch.object(bg, "execute", AsyncMock(side_effect=lambda *_: handled.set())))
        task = asyncio.create_task(bg.worker())
        try:
            await asyncio.wait_for(idle.wait(), 2)
            await asyncio.to_thread(bg.put, "saved", "test", {})
            await asyncio.wait_for(handled.wait(), 2)
        finally:
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertIsNone(bg._waiter)

    async def drain(self) -> None:
        for _ in range(20):
            if not await bg.step():
                return
        self.fail("queue stuck")

    async def test_file_updates_offline_and_delete(self) -> None:
        file = self.root / "test.md"
        file.write_text("first")
        bg.scan(self.config)
        self.assertFalse(await bg.step())
        bg.record("approved", bg.scope())
        bg.scan(self.config)
        await self.drain()
        self.assertEqual(bg.status()["documents"], 1)
        bg.scan(self.config)
        self.assertFalse(await bg.step())
        file.write_text("updated note")
        bg.scan(self.config)
        await self.drain()
        with db.connection() as conn:
            self.assertIn("updated note", conn.execute("SELECT content FROM chunks").fetchone()[0])
        offline = self.root.rename(self.root.with_name("offline"))
        with self.assertRaises(FileNotFoundError):
            bg.scan(self.config)
        self.assertEqual(bg.status()["documents"], 1)
        offline.rename(self.root)
        file.unlink()
        with patch.object(vector_store, "delete_documents"):
            bg.scan(self.config)
        self.assertEqual(bg.status()["documents"], 0)

    async def test_scope_change_cancels_queued_file(self) -> None:
        (self.root / "file.md").write_text("private")
        bg.record("approved", bg.scope())
        bg.scan(self.config)
        self.note.vault = str(self.root / "other")
        await self.drain()
        self.assertFalse(bg.allowed())
        self.assertEqual(bg.status()["documents"], 0)

    async def test_siyuan_scope_and_unchanged(self) -> None:
        self.note = NoteAdapterConfig(provider="siyuan", defaultNotebook="book")
        bg.record("approved", bg.scope())
        adapter = AsyncMock()
        adapter.list_notebooks.return_value = [NotebookInfo(id="book", name="A"), NotebookInfo(id="other", name="B")]
        adapter.list_docs.return_value = [DocNode(id="one", path="/note", name="note", type="Page", modified="1")]
        adapter.export_markdown.return_value = ("/note", "hello")
        with patch.object(bg, "SiYuanAdapter", return_value=adapter):
            await bg.notebook()
            await self.drain()
            adapter.list_docs.assert_awaited_once_with("book")
            self.assertEqual(bg.status()["documents"], 1)
            await bg.notebook()
            self.assertEqual(bg.status()["pending"], 0)
            adapter.list_docs.return_value[0].modified = "2"
            await bg.notebook()
            self.assertEqual(bg.status()["pending"], 1)
            self.note.defaultNotebook = "other"
            await self.drain()
            self.assertEqual(adapter.export_markdown.await_count, 1)

    async def test_resume_retry_repair_and_pause(self) -> None:
        self.config.embedding.enabled = True
        self.config.embedding.apiKey = "fake"
        req = SaveRequest(title="title", url="https://example.org", notebook_id="n")
        for _ in range(2):
            await indexing.index_saved_note(req, SaveResult(ok=True, note_id="id"))
        self.assertEqual(bg.status()["pending"], 1)
        self.config.enabled = False
        self.assertFalse(await bg.step())
        self.config.enabled = True
        self.assertTrue(await bg.step())
        with patch.object(bg, "embed_texts", side_effect=asyncio.CancelledError):
            with self.assertRaises(asyncio.CancelledError):
                await bg.step()
        bg.initialize()
        with patch.object(bg, "embed_texts", side_effect=TimeoutError):
            await self.drain()
        self.assertEqual(bg.status()["errors"], 1)
        with db.connection() as conn:
            conn.execute("DELETE FROM chunk_fts")
        bg.request_sync(retry=True)
        with patch.object(vector_store, "chunk_ids", return_value=set()), \
                patch.object(bg, "embed_texts", side_effect=lambda _, texts: [[1.] for _ in texts]) as model, \
                patch.object(vector_store, "replace_document"):
            await self.drain()
            self.assertEqual(bg.status()["pending"], 0)
            self.assertEqual(model.await_count, 1)
            with db.connection() as conn:
                self.assertEqual(conn.execute("SELECT COUNT(*) FROM chunk_fts").fetchone()[0],
                                 conn.execute("SELECT COUNT(*) FROM chunks").fetchone()[0])
            bg.repair(self.config)
            await self.drain()
            self.assertEqual(model.await_count, 2)
