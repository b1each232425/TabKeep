"""同名测试的目录、配置和凭据互不影响。"""
import unittest

from services import config_vault, storage
from tests.helpers import IsolatedBackendState


class BackendIsolationTests(unittest.TestCase):
    def test_duplicate_names_use_independent_paths_and_restore_outer_state(self) -> None:
        original = storage.DATA_DIR
        outer = IsolatedBackendState("same-name")
        outer_path = outer.setup()
        self.addCleanup(outer.teardown)
        marker = outer_path / "marker"
        marker.write_text("outer", encoding="utf-8")
        storage._state["apiToken"] = "outer-test-token"
        vault = config_vault.vault

        inner = IsolatedBackendState("same-name")
        inner_path = inner.setup()
        self.addCleanup(inner.teardown)
        self.assertNotEqual(outer_path, inner_path)
        self.assertIsNone(storage._state["apiToken"])
        self.assertIsNot(config_vault.vault, vault)
        self.assertFalse((inner_path / "marker").exists())
        inner.teardown()
        inner.teardown()
        self.assertFalse(inner_path.exists())
        self.assertEqual(marker.read_text(encoding="utf-8"), "outer")
        self.assertEqual(storage.DATA_DIR, outer_path / "data")
        self.assertEqual(storage._state["apiToken"], "outer-test-token")
        self.assertIs(config_vault.vault, vault)
        outer.teardown()
        self.assertFalse(outer_path.exists())
        self.assertEqual(storage.DATA_DIR, original)
