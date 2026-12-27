"""用合成笔记库检查 Obsidian 写入排队和取消。"""
import asyncio
import threading
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from schemas.collection import CollectionSettings
from schemas.config import NoteAdapterConfig
from services.note import obsidian
from services.note.base import SaveRequest, SaveResult


def request(text: str, *, append: bool = True) -> SaveRequest:
    return SaveRequest(
        title="示例", url="https://example.test/note", content=text, mode="full",
        notebook_id="obsidian", target_doc="笔记/合并.md" if append else None,
    )


class ObsidianConcurrencyTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        temp = TemporaryDirectory(prefix="tabkeep-obsidian-")
        self.addCleanup(temp.cleanup)
        self.vault = Path(temp.name)
        self.config = NoteAdapterConfig(provider="obsidian", vault=temp.name, defaultFolder="笔记")
        self.adapter = obsidian.ObsidianAdapter(self.config)
        self.target = self.vault / "笔记" / "合并.md"
        self.settings = CollectionSettings()
        options = patch.object(obsidian.storage, "get_collection", return_value=self.settings)
        options.start()
        self.addCleanup(options.stop)

    async def test_cancel_append_waiting_for_organization_keeps_loop_responsive(self) -> None:
        self.settings.enabled = True
        entered, release, stalled = threading.Event(), threading.Event(), threading.Event()

        def slow_organize(*args: object) -> SaveResult:
            entered.set()
            # 保底超时只为让旧实现也能跑完测试。正常路径由事件循环主动放行。
            if not release.wait(2):
                stalled.set()
            return SaveResult(ok=True)

        with patch.object(obsidian, "save_organized", slow_organize):
            first = asyncio.create_task(self.adapter.save(request("整理中", append=False)))
            try:
                self.assertTrue(await asyncio.to_thread(entered.wait, 2))
                other = obsidian.ObsidianAdapter(self.config)
                waiting = asyncio.create_task(other.save(request("已取消")))
                await asyncio.sleep(0)
                waiting.cancel()
            finally:
                release.set()
                await first
            self.assertFalse(stalled.is_set(), "追加操作阻塞了事件循环，无法及时结束整理")
            with self.assertRaises(asyncio.CancelledError):
                await waiting
        self.assertTrue((await self.adapter.save(request("下一条"))).ok)
        content = self.target.read_text(encoding="utf-8")
        self.assertNotIn("已取消", content)
        self.assertIn("下一条", content)

    async def test_concurrent_appends_are_complete_and_unique(self) -> None:
        bodies = [f"[{i}] " + str(i) * 12000 + f" 完成 {i}" for i in range(16)]
        results = await asyncio.gather(*(
            obsidian.ObsidianAdapter(self.config).save(request(text)) for text in bodies
        ))
        self.assertTrue(all(result.ok and result.note_id == "笔记/合并.md" for result in results))
        content = self.target.read_text(encoding="utf-8")
        self.assertEqual(content.count("# 示例"), len(bodies))
        for text in bodies:
            self.assertEqual(content.count(text), 1)

    async def test_cancel_running_write_keeps_lock_until_worker_finishes(self) -> None:
        started, queued, release = threading.Event(), threading.Event(), threading.Event()
        other = obsidian.ObsidianAdapter(self.config)
        write_note, save = self.adapter._write_note, other._save

        def pause_write(req: SaveRequest) -> SaveResult:
            started.set()
            if not release.wait(3):
                raise TimeoutError("未能及时恢复写入")
            return write_note(req)

        def signal_waiter(req: SaveRequest, cancelled: threading.Event) -> SaveResult:
            queued.set()
            return save(req, cancelled)

        with patch.object(self.adapter, "_write_note", pause_write), patch.object(other, "_save", signal_waiter):
            first = asyncio.create_task(self.adapter.save(request("已经开始")))
            try:
                self.assertTrue(await asyncio.to_thread(started.wait, 2))
                first.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await first
                waiting = asyncio.create_task(other.save(request("尚未写入")))
                self.assertTrue(await asyncio.to_thread(queued.wait, 2))
                self.assertFalse(waiting.done())
                waiting.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await waiting
            finally:
                release.set()
        self.assertTrue((await self.adapter.save(request("后续写入"))).ok)
        content = self.target.read_text(encoding="utf-8")
        self.assertLess(content.index("已经开始"), content.index("后续写入"))
        self.assertNotIn("尚未写入", content)

    async def test_concurrent_organization_preserves_deduplication(self) -> None:
        self.settings.enabled = True
        results = await asyncio.gather(*(self.adapter.save(request("同一条", append=False)) for _ in range(4)))
        self.assertTrue(all(result.ok for result in results))
        self.assertEqual(sum(result.duplicate for result in results), 3)
        self.assertEqual(len(list(self.vault.rglob("*.md"))), 1)

    async def test_connection_and_document_tree_use_workers(self) -> None:
        loop_thread = threading.get_ident()
        threads: list[int] = []

        def default_dir() -> Path:
            threads.append(threading.get_ident())
            return self.target.parent

        with patch.object(self.adapter, "_default_dir", default_dir):
            self.assertEqual(await self.adapter.test_connection(), (True, None))
            self.assertTrue((await self.adapter.save(request("示例内容"))).ok)
            docs = await self.adapter.list_docs("obsidian")
        self.assertEqual([doc.id for doc in docs], ["笔记/合并.md"])
        self.assertGreaterEqual(len(threads), 2)
        self.assertNotIn(loop_thread, threads)

    async def test_failed_write_does_not_block_future_saves(self) -> None:
        self.target.mkdir(parents=True)
        self.assertFalse((await self.adapter.save(request("不可追加到目录"))).ok)
        self.target.rmdir()
        self.assertTrue((await self.adapter.save(request("重试"))).ok)
        results = await asyncio.gather(*(self.adapter.save(request(str(i), append=False)) for i in range(6)))
        self.assertTrue(all(result.ok for result in results))
        self.assertEqual(len({result.note_id for result in results}), 6)
        self.assertEqual(len(list(self.vault.rglob("*.md"))), 7)
