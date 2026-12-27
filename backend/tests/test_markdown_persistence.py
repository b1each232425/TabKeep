"""只在临时目录验证 Markdown 的同名竞争、中断重试和旧文件兼容。"""
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any
import unittest
from unittest.mock import patch

from schemas.collection import CollectionSettings
from schemas.config import NoteAdapterConfig
from services.note import local, obsidian
from services.note.base import SaveRequest
from services.note.formatting import safe_filename


class MarkdownPersistenceTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.root = Path(self.enterContext(TemporaryDirectory(prefix="tabkeep-markdown-")))
        self.vault = self.root / "vault"
        self.vault.mkdir()
        self.settings = CollectionSettings()
        self.enterContext(patch.object(obsidian.storage, "get_collection", return_value=self.settings))
        self.enterContext(patch.object(local, "DATA_DIR", self.root / "local"))
        self.enterContext(patch.object(local, "_last_write", None))
        self.adapter = obsidian.ObsidianAdapter(NoteAdapterConfig(provider="obsidian", vault=str(self.vault)))
        self.local = local.LocalFileAdapter(NoteAdapterConfig(provider="local"))
        self.req = SaveRequest(title="同名", url="https://example.test/post", notebook_id="inbox",
                               content="第一行\n\n最后一段要保留", mode="full")

    async def test_organized_retry_after_body_truncation(self) -> None:
        self.settings.enabled = True
        saved = await self.adapter.save(self.req)
        old = self.vault / saved.note_id
        partial = old.read_bytes().split("最后一段".encode())[0]
        old.write_bytes(partial)
        retry = await self.adapter.save(self.req)
        self.assertTrue(retry.ok)
        self.assertFalse(retry.duplicate, "仅有原始摘要和半截正文，不能报告已收藏")
        self.assertEqual(old.read_bytes(), partial)
        self.assertIn(self.req.content, (self.vault / retry.note_id).read_text(encoding="utf-8"))
        self.assertTrue((await self.adapter.save(self.req)).duplicate)

    async def test_organized_link_dedupe_and_old_frontmatter(self) -> None:
        self.settings.enabled = True
        request = self.req.model_copy(update={"mode": "link", "content": None})
        saved = await self.adapter.save(request)
        old = self.vault / saved.note_id
        old.write_text(old.read_text(encoding="utf-8") + "\n个人批注\n", encoding="utf-8-sig")
        request.url += "?utm_source=demo"
        self.assertTrue((await self.adapter.save(request)).duplicate)
        self.assertIn("个人批注", old.read_text(encoding="utf-8"))

    async def test_new_file_respects_competing_writer(self) -> None:
        get_path = self.adapter._new_note_path
        original = get_path(self.req.title)

        def conflicting_path(title: str) -> Path:
            path = get_path(title)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("另一程序刚刚保存的内容", encoding="utf-8")
            return path

        with patch.object(self.adapter, "_new_note_path", conflicting_path):
            saved = await self.adapter.save(self.req)
        self.assertTrue(saved.ok)
        self.assertEqual(original.read_text(encoding="utf-8"), "另一程序刚刚保存的内容")
        self.assertEqual((self.vault / saved.note_id).name, "同名-2.md")

    async def test_legacy_absolute_markdown_and_attachment(self) -> None:
        target = self.vault / "旧笔记.md"
        target.write_text("历史资料", encoding="utf-8-sig")
        self.req.target_doc = str(target)
        self.assertTrue((await self.adapter.save(self.req)).ok)
        self.assertTrue(target.read_text(encoding="utf-8-sig").startswith("历史资料"))
        attachment = self.vault / "附件.pdf"
        content = b"%PDF-1.7\n%%EOF"
        attachment.write_bytes(content)
        self.req.target_doc = str(attachment)
        self.assertFalse((await self.adapter.save(self.req)).ok)
        self.assertEqual(attachment.read_bytes(), content)

    async def test_utf16_append_keeps_existing_encoding(self) -> None:
        local.DATA_DIR.mkdir()
        self.req.target_doc = "旧笔记.md"
        for adapter, folder in ((self.adapter, self.vault), (self.local, local.DATA_DIR)):
            with self.subTest(provider=adapter.name):
                target = folder / self.req.target_doc
                target.write_text("旧版内容\n", encoding="utf-16")
                self.assertTrue((await adapter.save(self.req)).ok)
                text = target.read_text(encoding="utf-16")
                self.assertTrue(text.startswith("旧版内容\n"))
                self.assertIn(self.req.content, text)

    async def test_local_replacement_with_same_timestamp_does_not_hide_retry(self) -> None:
        first = await self.local.save(self.req)
        target = local.DATA_DIR / first.note_id
        self.assertTrue((await self.local.save(self.req)).duplicate)
        stat = target.stat()
        target.write_bytes(b"x" * stat.st_size)
        os.utime(target, ns=(stat.st_atime_ns, stat.st_mtime_ns))
        retry = await self.local.save(self.req)
        self.assertTrue(retry.ok)
        self.assertFalse(retry.duplicate)
        self.assertIn(self.req.content, target.read_text(encoding="utf-8"))

    async def test_local_creation_error_is_reported(self) -> None:
        local.DATA_DIR.write_bytes(b"not a directory")
        result = await self.local.save(self.req)
        self.assertFalse(result.ok)
        self.assertTrue(result.error)

    def test_generated_names_avoid_devices_and_reserve_bytes_for_suffixes(self) -> None:
        self.assertEqual(safe_filename("NUL"), "_NUL")
        self.assertEqual(safe_filename("COM1.v2"), "_COM1.v2")
        self.assertLessEqual(len(safe_filename("𠮷" * 80).encode()), 240)

    async def test_append_never_modifies_targets_outside_the_vault(self) -> None:
        outside = self.root / "other.md"
        outside.write_bytes(b"unrelated data")
        for target in (str(outside), "../other.md"):
            with self.subTest(target=target):
                self.req.target_doc = target
                self.assertFalse((await self.adapter.save(self.req)).ok)
                self.assertEqual(outside.read_bytes(), b"unrelated data")

    async def test_invalid_default_folder_cannot_create_notes_outside_vault(self) -> None:
        self.adapter.default_folder = "../misplaced"
        self.assertFalse((await self.adapter.test_connection())[0])
        self.assertFalse((await self.adapter.save(self.req)).ok)
        self.assertFalse((self.root / "misplaced").exists())

    async def test_short_append_keeps_original_bytes_and_retry_adds_only_one_copy(self) -> None:
        original_open = Path.open

        def short_write(path: Path, mode: str, **kwargs: Any) -> Any:
            stream = original_open(path, mode, **kwargs)
            if mode == "a+b":
                write = stream.write
                stream.write = lambda data: write(data[:17])
            return stream

        local.DATA_DIR.mkdir()
        self.req.target_doc = "已有内容.md"
        for adapter, folder in ((self.adapter, self.vault), (self.local, local.DATA_DIR)):
            with self.subTest(provider=adapter.name):
                target = folder / self.req.target_doc
                initial = "历史内容\n不可覆盖\n".encode()
                target.write_bytes(initial)
                with patch.object(Path, "open", short_write):
                    result = await adapter.save(self.req)
                self.assertFalse(result.ok)
                self.assertEqual(target.read_bytes(), initial)
                self.assertTrue((await adapter.save(self.req)).ok)
                self.assertEqual(target.read_text(encoding="utf-8").count(self.req.content), 1)

    async def test_binary_or_ambiguous_markdown_is_not_changed(self) -> None:
        self.req.target_doc = "误命名.md"
        target = self.vault / self.req.target_doc
        for data in (b"\x00\x01\x02", b"\x80\x81"):
            target.write_bytes(data)
            self.assertFalse((await self.adapter.save(self.req)).ok)
            self.assertEqual(target.read_bytes(), data)

    async def test_new_file_sync_failure_cleans_staging_and_can_retry(self) -> None:
        for organized in (False, True):
            with self.subTest(organized=organized):
                self.settings.enabled = organized
                self.req.title = "整理" if organized else "新建"
                before = {p for p in self.vault.rglob("*") if p.is_file()}
                with patch("services.note.markdown_files.os.fsync", side_effect=OSError("空间不足")):
                    self.assertFalse((await self.adapter.save(self.req)).ok)
                self.assertEqual({p for p in self.vault.rglob("*") if p.is_file()}, before)
                result = await self.adapter.save(self.req)
                self.assertTrue(result.ok)
                self.assertFalse(result.duplicate)
                self.assertEqual((self.vault / result.note_id).name, f"{self.req.title}.md")

    async def test_long_note_with_mixed_newlines_and_related_links_stays_deduplicated(self) -> None:
        self.settings.enabled = self.settings.related = True
        (self.vault / "Python 教程.md").write_text("代码解析", encoding="utf-8")
        self.req.title = "Python 教程"
        self.req.content = "代码解析\r\n" + "长正文\n" * 8000 + "\n---\n\n结束"
        result = await self.adapter.save(self.req)
        path = self.vault / result.note_id
        self.assertNotIn(b"\r\r\n", path.read_bytes())
        self.assertIn("[[Python 教程]]", path.read_text(encoding="utf-8"))
        self.assertTrue((await self.adapter.save(self.req)).duplicate)
