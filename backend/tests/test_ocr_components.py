import hashlib
import io
import json
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import Mock, patch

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

    def test_component_root_beside_installed_backend(self) -> None:
        with patch.object(components.sys, "executable", str(self.root / "tabkeep-backend.exe")):
            self.assertEqual(components.component_root(), self.root.resolve() / "ocr-components")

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

    def test_range_rejected_restarts_once_with_full_body(self) -> None:
        partial = self.root / "manga.part"
        partial.write_bytes(self.data[:10])
        ranges: list[str | None] = []

        def handler(request: httpx.Request) -> httpx.Response:
            ranges.append(request.headers.get("range"))
            if "range" in request.headers:
                return httpx.Response(416)
            return httpx.Response(200, content=self.data)

        with httpx.Client(transport=httpx.MockTransport(handler)) as client:
            with patch.object(httpx, "stream", client.stream):
                components._install("manga", self.spec)
        self.assertEqual(ranges, ["bytes=10-", None])
        self.assertTrue(components.complete(self.root / "manga", "manga"))
        self.assertFalse(partial.exists())

    def test_rejected_range_does_not_loop_or_skip_hash_check(self) -> None:
        for code in (416, 200):
            with self.subTest(code=code):
                (self.root / "manga.part").write_bytes(self.data[:10])
                responses = iter([httpx.Response(416), httpx.Response(code, content=self.data)])
                with httpx.Client(transport=httpx.MockTransport(lambda request: next(responses))) as client:
                    with patch.object(httpx, "stream", wraps=client.stream) as download:
                        components._install("manga", {**self.spec, "sha256": "0" * 64})
                        self.assertEqual(download.call_count, 2)
                self.assertFalse((self.root / "manga").exists())
                self.assertIn("校验失败" if code == 200 else "中断", components.status()[1]["error"])

    def test_larger_partial_from_old_package_does_not_request_invalid_range(self) -> None:
        (self.root / "manga.part").write_bytes(self.data + b"x")

        def handler(request: httpx.Request) -> httpx.Response:
            self.assertNotIn("range", request.headers)
            return httpx.Response(200, content=self.data)

        with httpx.Client(transport=httpx.MockTransport(handler)) as client:
            with patch.object(httpx, "stream", client.stream):
                components._install("manga", self.spec)
        self.assertTrue(components.complete(self.root / "manga", "manga"))

    def test_short_response_is_resumable_and_never_installed_early(self) -> None:
        partial = self.root / "manga.part"
        ranges: list[str | None] = []

        def handler(request: httpx.Request) -> httpx.Response:
            ranges.append(request.headers.get("range"))
            if len(ranges) == 1:
                return httpx.Response(200, content=self.data[:10])
            return httpx.Response(206, content=self.data[10:])

        with httpx.Client(transport=httpx.MockTransport(handler)) as client:
            with patch.object(httpx, "stream", client.stream):
                components._install("manga", self.spec)
                self.assertFalse((self.root / "manga").exists())
                self.assertIn("中断", components.status()[1]["error"])
                self.assertEqual(partial.read_bytes(), self.data[:10])
                components._install("manga", self.spec)
        self.assertEqual(ranges, [None, "bytes=10-"])
        self.assertTrue(components.complete(self.root / "manga", "manga"))

    def test_thread_failure_restores_retry_and_duplicate_requests_are_ignored(self) -> None:
        (self.root / "manga.part").write_bytes(self.data)
        with patch.object(components, "FROZEN", False), patch.object(
            components, "catalog", return_value={"manga": self.spec}
        ):
            revision = components.terms("manga")["revision"]
            with patch.object(components.threading.Thread, "start", side_effect=RuntimeError("synthetic")):
                with self.assertRaisesRegex(ValueError, "重试"):
                    components.install("manga", revision)
            self.assertFalse(components.status()[1].get("busy"))
            with patch.object(components.threading.Thread, "start", autospec=True) as start:
                components.install("manga", revision)
                components.install("manga", revision)
                self.assertTrue(components.status()[1]["busy"])
                start.call_args.args[0].run()
                components.install("manga", revision)
                self.assertEqual(start.call_count, 1)
            self.assertTrue(components.status()[1]["installed"])
            self.assertIsNone(components.status()[1]["error"])

            consent = json.loads((self.root / "manga/consent.json").read_text("utf8"))
            self.assertEqual(consent["revision"], revision)
            self.assertEqual(consent["sha256"], self.spec["sha256"])
            self.assertTrue(consent["acceptedAt"])

    def test_another_install_finishes_during_download(self) -> None:
        installed = self.root / "manga"

        def handler(request: httpx.Request) -> httpx.Response:
            installed.mkdir()
            with zipfile.ZipFile(io.BytesIO(self.data)) as package:
                for name in package.namelist():
                    (installed / name).write_bytes(b"already installed")
            return httpx.Response(200, content=self.data)

        with httpx.Client(transport=httpx.MockTransport(handler)) as client:
            with patch.object(httpx, "stream", client.stream):
                components._install("manga", self.spec)
        self.assertEqual((installed / "encoder.onnx").read_bytes(), b"already installed")
        self.assertFalse((self.root / "manga.part").exists())

    def test_publication_failure_restores_legacy_and_retry_reuses_archive(self) -> None:
        old = self.root / "manga" / "manga-worker.exe"
        old.parent.mkdir()
        old.write_bytes(b"legacy")
        partial = self.root / "manga.part"
        partial.write_bytes(self.data)
        rename = Path.rename

        def refuse_new(path: Path, target: Path) -> Path:
            if path.name == "new":
                raise PermissionError("synthetic")
            return rename(path, target)

        with patch.object(httpx, "stream") as download:
            with patch.object(Path, "rename", refuse_new), patch.dict(sys.modules, logger=Mock()):
                components._install("manga", self.spec)
            self.assertIn("安装失败", components.status()[1]["error"])
            self.assertEqual(old.read_bytes(), b"legacy")
            self.assertEqual(partial.read_bytes(), self.data)
            components._install("manga", self.spec)
            download.assert_not_called()
        self.assertTrue(components.complete(old.parent, "manga"))
        self.assertFalse(old.exists())

    def test_cleanup_error_after_publication_is_not_an_install_error(self) -> None:
        (self.root / "manga.part").write_bytes(self.data)
        with patch.object(Path, "unlink", side_effect=PermissionError("synthetic")):
            components._install("manga", self.spec)
        status = components.status()[1]
        self.assertTrue(status["installed"])
        self.assertIsNone(status["error"])
