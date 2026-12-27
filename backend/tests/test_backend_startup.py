"""在全新的解释器中检查启动导入，不受测试执行顺序影响。"""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


class StartupTests(unittest.TestCase):
    def test_optional_modules_load_only_on_use(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            subprocess.run(
                [sys.executable, "-c", """
import sys
import main
from services.news import browser_runtime, clusters, interest
heavy = {"numpy", "jieba", "playwright.async_api", "lancedb", "pyarrow", "onnxruntime"}
loaded = heavy.intersection(sys.modules)
assert not loaded, loaded
interest._tokens("TabKeep")
assert "jieba" not in sys.modules
assert interest._tokens("中文分词")
assert "jieba" in sys.modules
assert issubclass(browser_runtime.browser_timeout(), Exception)
assert "playwright.async_api" in sys.modules
"""],
                cwd=Path(__file__).resolve().parents[1],
                env={**os.environ, "TABKEEP_DATA_DIR": str(Path(folder) / "data")},
                timeout=45,
                check=True,
            )
