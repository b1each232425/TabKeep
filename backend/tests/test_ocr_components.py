import hashlib
import io
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

import httpx

from services import ocr_components as components
from services.manga_ocr import _get_model
from services.manga_ocr import MangaOcrError


class ComponentTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.root = root
        for name, value in (("ROOT", root), ("CATALOG", root), ("FROZEN", True),
                            ("_state", {"manga": {}, "paddle": {}})):
            change = patch.object(components, name, value)
            change.start()
            self.addCleanup(change.stop)
        stream = io.BytesIO()
        with zipfile.ZipFile(stream, "w") as archive:
            for f in ("encoder.onnx","project.onnx","step.onnx","detector.onnx","vocab.txt"):
                archive.writestr(f, b"test")
        self.data = stream.getvalue()
        self.spec = {"url": "https://example.org/test.zip", "size": len(self.data),
                     "sha256": hashlib.sha256(self.data).hexdigest()}

    def test_consent_bound_to_package(self):
        with patch.object(components, "FROZEN", False), patch.object(
            components, "catalog", return_value={"manga": self.spec}
        ):
            other = components.terms("paddle", self.spec)["revision"]
            old = components.terms("manga", {**self.spec, "sha256": "0"*64})["revision"]
            for value in (None, "", other, old):
                with self.assertRaisesRegex(ValueError, "许可"):
                    components.install("manga", value)

    def test_missing_never_downloads_on_use(self):
        with patch.object(httpx, "stream") as download:
            with self.assertRaises(MangaOcrError):
                _get_model()
            download.assert_not_called()

    def test_legacy_worker_requires_upgrade(self):
        old = self.root / "manga"
        old.mkdir()
        (old / "manga-worker.exe").write_bytes(b"legacy")
        self.assertFalse(components.complete(old, "manga"))
        (self.root / "manga.part").write_bytes(self.data)
        components._install("manga", self.spec)
        self.assertTrue(components.complete(old, "manga"))
        self.assertFalse((old / "manga-worker.exe").exists())

    def test_low_space_before_download(self):
        with patch.object(httpx, "stream") as download:
            components._install("manga", {**self.spec, "unpackedSize": 10**18})
            download.assert_not_called()
        self.assertIn("空间不足", components.status()[1]["error"])

    def test_resume_install_and_independence(self):
        (self.root / "manga.part").write_bytes(self.data[:10])
        def handler(request):
            self.assertEqual(request.headers["range"], "bytes=10-")
            return httpx.Response(206, content=self.data[10:])
        with httpx.Client(transport=httpx.MockTransport(handler)) as client:
            with patch.object(httpx, "stream", client.stream):
                components._install("manga", self.spec)
        self.assertEqual([s["installed"] for s in components.status()], [False, True])
        self.assertFalse((self.root / "manga.part").exists())

    def test_bad_hash_never_publishes_executable(self):
        (self.root / "manga.part").write_bytes(self.data)
        components._install("manga", {**self.spec, "sha256": "0" * 64})
        self.assertFalse((self.root / "manga").exists())
        self.assertIn("校验失败", components.status()[1]["error"])
