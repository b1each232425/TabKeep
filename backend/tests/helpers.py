import re
import sys
import tempfile
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from services import storage, config_vault
from services.knowledge import db, vector_store
from services.note import local as local_note


class TestVault:
    """测试期间隔离系统凭据，禁止写入真实用户的凭据库。"""

    def __init__(self) -> None:
        self.items: dict[str, bytes] = {}

    def _write_blob(self, target: str, payload: bytes) -> None:
        self.items[target] = payload

    def _read_blob(self, target: str) -> bytes | None:
        return self.items.get(target)

    def _delete_blob(self, target: str) -> bool:
        return self.items.pop(target, None) is not None


class IsolatedBackendState:
    """每次测试独享临时目录，避免同名测试并行执行时互相删除数据。"""

    def __init__(self, name: str) -> None:
        self._prefix = "tabkeep-" + re.sub(r"[^a-zA-Z0-9_-]", "_", name)[:36] + "-"
        self._directory: tempfile.TemporaryDirectory[str] | None = None
        self.tmp_dir: Path
        self._originals: dict[str, Any] = {}

    def setup(self) -> Path:
        if self._directory is not None:
            raise RuntimeError("测试目录已经初始化")
        self._directory = tempfile.TemporaryDirectory(prefix=self._prefix)
        self.tmp_dir = Path(self._directory.name)
        (self.tmp_dir / "data").mkdir()

        self._originals = {
            "vault": config_vault.vault,
            "storage_data_dir": storage.DATA_DIR,
            "storage_config_file": storage.CONFIG_FILE,
            "storage_state": dict(storage._state),
            "db_path": db.DB_PATH,
            "vector_lance_dir": vector_store.LANCE_DIR,
            "local_data_dir": local_note.DATA_DIR,
        }

        config_vault.vault = TestVault()
        storage.DATA_DIR = self.tmp_dir / "data"
        storage.CONFIG_FILE = storage.DATA_DIR / "config.json"
        db.DB_PATH = storage.DATA_DIR / "knowledge.db"
        vector_store.LANCE_DIR = storage.DATA_DIR / "knowledge.lance"
        local_note.DATA_DIR = storage.DATA_DIR / "notes"
        reset_storage_state()
        return self.tmp_dir

    def teardown(self) -> None:
        if not self._originals:
            return
        config_vault.vault = self._originals["vault"]
        storage.DATA_DIR = self._originals["storage_data_dir"]
        storage.CONFIG_FILE = self._originals["storage_config_file"]
        db.DB_PATH = self._originals["db_path"]
        vector_store.LANCE_DIR = self._originals["vector_lance_dir"]
        local_note.DATA_DIR = self._originals["local_data_dir"]
        storage._state.clear()
        storage._state.update(self._originals["storage_state"])
        self._originals.clear()
        if self._directory is not None:
            self._directory.cleanup()
            self._directory = None


def reset_storage_state() -> None:
    storage._state.clear()
    storage._state.update(
        {
            "modelConfig": None,
            "tabCategories": [],
            "noteAdapter": None,
            "knowledgeConfig": None,
            "apiToken": None,
        }
    )
