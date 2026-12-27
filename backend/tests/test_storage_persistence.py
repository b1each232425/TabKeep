"""只在隔离目录和模拟凭据库中验证配置提交与恢复。"""

import json
import unittest
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from pathlib import Path
from threading import Event
from unittest.mock import patch

from schemas.collection import CollectionSettings
from schemas.config import SyncConfigRequest
from schemas.summary import SummaryTemplateOptions
from services import config_vault, storage
from tests.helpers import IsolatedBackendState


class StoragePersistenceTests(unittest.TestCase):
    def setUp(self) -> None:
        workspace = IsolatedBackendState("storage-persistence")
        workspace.setup()
        self.addCleanup(workspace.teardown)
        storage.bootstrap_local_service()

    def test_failed_preferences_are_not_committed_by_next_category_sync(self) -> None:
        original = storage.CONFIG_FILE.read_bytes()
        with patch.object(Path, "replace", side_effect=PermissionError("模拟替换失败")):
            with self.assertRaises(PermissionError):
                storage.set_news_search_preference("zhihu", True)
            with self.assertRaises(PermissionError):
                storage.set_collection(CollectionSettings(enabled=True))
            with self.assertRaises(PermissionError):
                storage.set_summary_template(SummaryTemplateOptions(language="en"))
        self.assertEqual(storage.CONFIG_FILE.read_bytes(), original)
        self.assertFalse(list(storage.DATA_DIR.glob("*.tmp")))
        storage.sync_config(SyncConfigRequest(tabCategories=[dict(id="work", name="工作", description="文档")]))
        storage.init()
        self.assertEqual([c.id for c in storage.get_tab_categories()], ["work"])
        self.assertFalse(storage.get_news_search_preferences()["zhihu"])
        self.assertFalse(storage.get_collection().enabled)
        self.assertIsNone(storage.get_summary_template())

    def test_new_search_permission_is_invisible_until_commit(self) -> None:
        entering, resume = Event(), Event()
        persist = config_vault.persist

        def paused(path: Path, updated: dict, previous: dict) -> None:
            entering.set()
            if not resume.wait(3):
                raise TimeoutError("未释放测试写入")
            persist(path, updated, previous)

        with patch.object(config_vault, "persist", paused), ThreadPoolExecutor(max_workers=1) as pool:
            write = pool.submit(storage.set_news_search_preference, "zhihu", True)
            try:
                self.assertTrue(entering.wait(3))
                self.assertFalse(storage.get_news_search_preferences()["zhihu"])
            finally:
                resume.set()
            self.assertTrue(write.result(timeout=3)["zhihu"])
        storage.init()
        self.assertTrue(storage.get_news_search_preferences()["zhihu"])

    def test_preference_snapshots_remain_independent_across_providers(self) -> None:
        preferences = {"theme": "dark"}
        storage.save_news_reader_preferences(preferences)
        preferences["theme"] = "light"
        storage.set_summary_template(SummaryTemplateOptions(language="en"))
        storage.set_collection(CollectionSettings(enabled=True))
        storage.sync_config(SyncConfigRequest(noteAdapter=dict(provider="siyuan")))
        storage.set_collection(CollectionSettings(enabled=False))
        storage.init()
        self.assertEqual(storage.get_news_reader_preferences(), {"theme": "dark"})
        self.assertEqual(storage.get_summary_template().language, "en")
        self.assertFalse(storage.get_collection().enabled)
        storage.sync_config(SyncConfigRequest(noteAdapter=dict(provider="local")))
        self.assertTrue(storage.get_collection().enabled)

    def test_unexpected_config_root_does_not_replace_current_settings(self) -> None:
        original = storage.get_api_token()
        storage.CONFIG_FILE.write_text("[]", encoding="utf-8")
        with self.assertRaises(RuntimeError):
            storage.init()
        self.assertEqual(storage.get_api_token(), original)
        self.assertEqual(storage.CONFIG_FILE.read_text(encoding="utf-8"), "[]")

    def test_failed_migration_preserves_active_state_and_reuses_existing_references(self) -> None:
        old_state = deepcopy(storage._state)
        old_blobs = dict(config_vault.vault.items)
        mixed = json.loads(storage.CONFIG_FILE.read_text(encoding="utf-8"))
        mixed["modelConfig"] = dict(model="demo", baseURL="https://demo.invalid", apiKey="fake-legacy-key")
        storage.CONFIG_FILE.write_text(json.dumps(mixed), encoding="utf-8")
        with patch.object(Path, "replace", side_effect=PermissionError("模拟迁移失败")):
            with self.assertRaises(RuntimeError):
                storage.init()
        self.assertEqual(storage._state, old_state)
        self.assertEqual(config_vault.vault.items, old_blobs)
        self.assertEqual(json.loads(storage.CONFIG_FILE.read_text(encoding="utf-8")), mixed)
        storage.init()
        storage.init()
        current = storage.CONFIG_FILE.read_text(encoding="utf-8")
        self.assertNotIn("fake-legacy-key", current)
        self.assertEqual(json.loads(current)["credentials"]["local"], mixed["credentials"]["local"])
        self.assertEqual(len(config_vault.vault.items), len(old_blobs) + 1)
        self.assertEqual(storage.get_model_config().apiKey, "fake-legacy-key")

    def test_combined_knowledge_and_embedding_update_keeps_both(self) -> None:
        request = SyncConfigRequest(
            knowledgeConfig=dict(enabled=False, markdownPaths=["demo-notes"]),
            embedding=dict(enabled=True, apiKey="fake-vector-key"),
        )
        storage.sync_config(request)
        storage.init()
        saved = storage.get_knowledge_config()
        self.assertEqual(saved.markdownPaths, ["demo-notes"])
        self.assertFalse(saved.enabled)
        self.assertTrue(saved.embedding.enabled)
        self.assertEqual(saved.embedding.apiKey, "fake-vector-key")
        self.assertFalse(request.knowledgeConfig.embedding.enabled)

    def test_failure_does_not_write_unmasked_credentials_back_to_request(self) -> None:
        storage.sync_config(SyncConfigRequest(
            modelConfig=dict(model="m", baseURL="https://model.invalid", apiKey="fake-model-key"),
            noteAdapter=dict(provider="siyuan", token="fake-note-key"),
        ))
        request = SyncConfigRequest(
            modelConfig=dict(model="other", baseURL="https://model.invalid", apiKey=config_vault.MASK),
            noteAdapter=dict(provider="siyuan", token=config_vault.MASK),
        )
        with patch.object(Path, "replace", side_effect=PermissionError("模拟写入失败")):
            with self.assertRaises(PermissionError):
                storage.sync_config(request)
        self.assertEqual(request.modelConfig.apiKey, config_vault.MASK)
        self.assertEqual(request.noteAdapter.token, config_vault.MASK)
        self.assertEqual(storage.get_model_config().model, "m")
        storage.sync_config(request)
        storage.init()
        self.assertEqual(storage.get_model_config().model, "other")
        self.assertEqual(storage.get_note_adapter().token, "fake-note-key")
