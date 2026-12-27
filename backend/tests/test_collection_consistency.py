"""在临时目录中检查归档设置冲突、慢查询和预览。"""
import threading
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from fastapi import HTTPException

from routers import notes
from schemas.collection import CollectionPreview, CollectionRule, CollectionSettings
from services import storage
from services.note import collection


class CollectionConsistencyTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        root = self.enterContext(TemporaryDirectory(prefix="tabkeep-collection-"))
        self.vault = Path(root)
        (self.vault / "笔记").mkdir()
        self.state = {"noteAdapter": {"provider": "obsidian", "vault": root, "token": "private"}}
        self.enterContext(patch.object(storage, "_state", self.state))
        self.enterContext(patch.object(storage, "_save_changes", side_effect=self.state.update))
        self.enterContext(patch.object(storage, "get_model_config", return_value=None))

    async def test_slow_catalog_cannot_save_into_another_provider(self) -> None:
        def move_during_listing(vault: Path) -> list[str]:
            with storage._lock:
                self.state["noteAdapter"] = {"provider": "siyuan", "defaultNotebook": "test"}
            return ["笔记"]

        with patch.object(notes, "folders", move_during_listing), self.assertRaises(HTTPException) as exc:
            await notes.update_collection(CollectionSettings(enabled=True, fallback="笔记"))
        self.assertEqual(exc.exception.status_code, 409)
        self.assertNotIn("collection", self.state)
        self.assertNotIn("siyuanCollection", self.state)

    async def test_old_editor_cannot_preview_or_overwrite_a_new_location(self) -> None:
        old = await notes.collection_config()
        self.assertNotIn("private", str(old))
        self.state["noteAdapter"]["vault"] = str(self.vault / "笔记")
        with patch.object(notes, "folders", side_effect=AssertionError("不应读取新库")):
            with self.assertRaises(HTTPException) as exc:
                await notes.preview_collection(CollectionPreview(url="https://example.org"), old["revision"])
            self.assertEqual(exc.exception.status_code, 409)
            with self.assertRaises(HTTPException) as exc:
                await notes.update_collection(CollectionSettings(enabled=True), old["revision"])
            self.assertEqual(exc.exception.status_code, 409)

    async def test_two_editors_do_not_overwrite_same_location(self) -> None:
        old = await notes.collection_config()
        saved = await notes.update_collection(CollectionSettings(enabled=True, learn=True), old["revision"])
        self.assertNotEqual(old["revision"], saved["revision"])
        with self.assertRaises(HTTPException) as exc:
            await notes.update_collection(CollectionSettings(enabled=True), old["revision"])
        self.assertEqual(exc.exception.status_code, 409)
        self.assertTrue(storage.get_collection().learn)
        self.assertEqual(saved["revision"], (await notes.collection_config())["revision"])

    async def test_directory_listing_and_matching_run_outside_event_loop(self) -> None:
        thread = threading.get_ident()
        seen: list[int] = []

        def record(root: Path) -> list[str]:
            seen.append(threading.get_ident())
            return ["笔记"]

        def match(*args: object) -> dict:
            seen.append(threading.get_ident())
            return {"folder": "笔记", "reason": "符合整理偏好"}

        with patch.object(notes, "folders", record), patch.object(notes, "recommend", match):
            await notes.collection_config()
            await notes.preview_collection(CollectionPreview(url="https://example.org"))
        self.assertEqual(len(seen), 3)
        self.assertNotIn(thread, seen)

    async def test_explicit_destination_skips_unrelated_note_contents(self) -> None:
        rule = CollectionRule(kind="其他", domain="example.org", folder="笔记")
        for options in (CollectionSettings(enabled=True, preferences="面试放到 笔记"),
                        CollectionSettings(enabled=True, rules=[rule])):
            with patch.object(collection, "note_terms", side_effect=AssertionError("不应读正文")):
                (self.vault / "笔记" / "other.md").write_text("无需读取", encoding="utf-8")
                info = collection.recommend(options, "面试技巧", "https://example.org", "", ["笔记"], self.vault)
                self.assertEqual(info["folder"], "笔记")
                self.assertEqual(info["links"], [])
        self.assertNotIn("collection", self.state)

    async def test_explicit_destination_can_still_add_related_notes(self) -> None:
        (self.vault / "笔记" / "Python.md").write_text("Python 数据库并发", encoding="utf-8")
        settings = CollectionSettings(enabled=True, related=True, preferences="Python 放到 笔记")
        info = collection.recommend(settings, "Python 数据库并发", "https://example.org", "", ["笔记"], self.vault)
        self.assertEqual(info["links"], ["笔记/Python"])
        self.assertEqual(info["reason"], "符合整理偏好")
