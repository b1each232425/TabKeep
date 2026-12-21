"""Install the built archives into a disposable profile and recognize local fixtures."""
import base64
import hashlib
import zipfile
import io
import os
from pathlib import Path
import sys
import tempfile
import time

from PIL import Image, ImageDraw, ImageFont

from prepare_paddleocr_v6 import smoke_test

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))


def test_packages():
    with tempfile.TemporaryDirectory(prefix="tk-components-") as directory:
        from services import ocr_components, manga_ocr, comic_detector
        from schemas.ocr import MangaOcrRegionRequest
        from unittest.mock import patch

        with patch.object(ocr_components, "ROOT", Path(directory) / "ocr-components"):
            assert not any(item["installed"] for item in ocr_components.status())
            for name in ("manga", "paddle"):
                package = ocr_components.catalog()[name]
                assert (ocr_components.CATALOG / package["url"].split("/")[-1]).is_file()
                archive = ocr_components.CATALOG / package["url"].split("/")[-1]
                with zipfile.ZipFile(archive) as z:
                    members = z.namelist()
                    assert len(set(n.casefold() for n in members)) == len(members)
                    assert sum(m.file_size for m in z.infolist()) == package["unpackedSize"]
                    assert {"licenses/NOTICE.md", "licenses/Apache-2.0.txt", "SHA256SUMS.txt"} <= set(members)
                    hashes = dict(line.split("  ", 1)[::-1] for line in z.read("SHA256SUMS.txt").decode().splitlines())
                    assert set(hashes) == set(members) - {"SHA256SUMS.txt"}
                revision = ocr_components.terms(name)["revision"]
                ocr_components.install(name, revision)
                deadline = time.monotonic() + 180
                while any(item.get("busy") for item in ocr_components.status()):
                    if time.monotonic() > deadline:
                        raise TimeoutError(name)
                    time.sleep(0.2)
                status = {item["id"]: item for item in ocr_components.status()}
                assert status[name]["installed"], status
                assert revision in (ocr_components.ROOT / name / "consent.json").read_text("utf8")
                for path, expected in hashes.items():
                    with (ocr_components.ROOT / name / path).open("rb") as f:
                        assert hashlib.file_digest(f, "sha256").hexdigest() == expected, path
                print(name, "installed and verified", len(hashes), "files", flush=True)
                if name == "paddle":
                    smoke_test(ocr_components.ROOT / name)
                    continue
                assert not status["paddle"]["installed"]
                image = Image.new("RGB", (320, 85), "white")
                ImageDraw.Draw(image).text((9, 0), "こんにちは", fill="black",
                                          font=ImageFont.truetype("msgothic.ttc", 60))
                buffer = io.BytesIO()
                image.save(buffer, "PNG")
                encoded = base64.b64encode(buffer.getvalue()).decode()
                assert comic_detector._get_session()
                region = MangaOcrRegionRequest(id="test", x=0, y=0, width=320, height=85)
                try:
                    for _ in range(2):
                        result = manga_ocr.recognize_regions(encoded, [region])
                        assert result[0].text == "こんにちは", result
                    print("MangaOCR passed")
                finally:
                    manga_ocr.reset_model_for_tests()


if __name__ == "__main__":
    os.environ["HF_HUB_OFFLINE"] = "1"
    test_packages()
