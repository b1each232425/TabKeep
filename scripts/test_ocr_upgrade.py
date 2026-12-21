"""使用真实发布资源，在独立目录测试首次安装、升级与离线识别。"""
import json
import shutil
import sys
import tempfile
import time
from pathlib import Path
from unittest.mock import patch

import httpx

import package_ocr
from prepare_paddleocr_v6 import smoke_test

sys.path.insert(0, str(package_ocr.ROOT / "backend"))
from services import ocr_components as components


def check_release(base: Path) -> None:
    out = base / "catalog"
    out.mkdir()
    with patch.object(package_ocr, "OUT", out):
        folder = package_ocr.RELEASE / "ocr-v6/package"
        files = {p.relative_to(folder).as_posix(): p for p in folder.rglob("*") if p.is_file()}
        spec = package_ocr.package("paddle", files, "paddle")
    (out / "manifest.json").write_text(json.dumps({"paddle": spec}), encoding="utf8")
    archive = out / spec["url"].split("/")[-1]
    shutil.copytree(package_ocr.LICENSES, base / "licenses/ocr")
    install_dir = base / "program"
    legacy = install_dir / "ocr-v6"
    with patch.object(sys, "_MEIPASS", str(base), create=True), patch.object(components, "FROZEN", True), patch.object(components, "CATALOG", out), \
            patch.object(sys, "executable", str(install_dir / "tabkeep-backend.exe")), \
            patch.object(components, "ROOT", base / "clean"), patch.object(httpx, "stream") as network:
        assert not components.reuse_legacy_paddle()
        assert not components.status()[0]["installed"]
        network.assert_not_called()
        with archive.open("rb") as stream:
            network.return_value.__enter__.return_value = httpx.Response(
                200, request=httpx.Request("GET", spec["url"]), stream=httpx.ByteStream(stream.read()))
            components.install("paddle", components.terms("paddle")["revision"])
            deadline = time.monotonic() + 120
            while components.status()[0].get("busy"):
                if time.monotonic() > deadline:
                    raise TimeoutError("安装超时")
                time.sleep(.1)
        assert components.status()[0]["installed"], components.status()
        components.install("paddle", components.terms("paddle")["revision"])
        assert network.call_count == 1
        smoke_test(components.ROOT / "paddle")
        print("Fresh install + repeated install + real OCR passed")

        old = package_ocr.ROOT / "desktop/src-tauri/target/release/ocr-v6"
        shutil.copytree(old if old.is_dir() else package_ocr.RELEASE / "ocr-v6/package", legacy)
        (legacy / "extra.dll").write_bytes(b"ignored")
        with patch.object(components, "ROOT", base / "upgraded"):
            assert components.reuse_legacy_paddle()
            assert components.status()[0]["installed"]
            assert not (components.ROOT / "paddle/extra.dll").exists()
            assert not components.reuse_legacy_paddle()
            smoke_test(components.ROOT / "paddle")
            print("Offline legacy upgrade + repeated startup + real OCR passed")
        with patch.object(components, "ROOT", base / "damaged"):
            (legacy / "ppocr.exe").write_bytes(b"corrupt")
            assert not components.reuse_legacy_paddle()
            assert not components.status()[0]["installed"]
            assert network.call_count == 1
            print("Corrupt legacy files rejected")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="tk-ocr-", dir=package_ocr.RELEASE) as temp:
        check_release(Path(temp))

