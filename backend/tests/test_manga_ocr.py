import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from fastapi.testclient import TestClient

from main import app
from schemas.ocr import MangaOcrRegionRequest, MangaOcrRegionResult
from services import manga_ocr


class FakeImage:
    size = (100, 80)

    def __init__(self) -> None:
        self.crops: list[tuple[int, int, int, int]] = []

    def crop(self, bounds: tuple[int, int, int, int]) -> tuple[int, int, int, int]:
        self.crops.append(bounds)
        return bounds


class MangaOcrServiceTestCase(unittest.TestCase):
    def test_cuda_failure_switches_encoder_to_cpu_once(self):
        from unittest.mock import Mock
        from services.manga_onnx import _encoder

        ort = Mock()
        ort.get_available_providers.return_value = ["CUDAExecutionProvider", "CPUExecutionProvider"]
        gpu, cpu = Mock(), Mock()
        gpu.run.side_effect = RuntimeError("out of memory")
        cpu.run.return_value = ["encoded"]
        ort.InferenceSession.side_effect = [gpu, cpu]
        encode = _encoder(ort, "encoder.onnx", None)
        for _ in range(2):
            self.assertEqual(encode(None, {}), ["encoded"])
        gpu.run.assert_called_once()
        self.assertEqual(ort.InferenceSession.call_count, 2)

    def test_disconnect_signals_worker_and_skips_vision(self):
        import asyncio
        from threading import Event
        from unittest.mock import AsyncMock
        from routers.ocr import recognize_manga
        from schemas.ocr import MangaOcrRequest

        stopped = Event()

        def worker(data, regions, stop):
            if stop.wait(2):
                stopped.set()
            return []

        request = MangaOcrRequest(imageBase64="ignored", regions=[])
        connection = AsyncMock()
        connection.is_disconnected.return_value = True
        with patch("routers.ocr.recognize_regions", worker), patch("routers.ocr.refine") as refine:
            response = asyncio.run(recognize_manga(request, connection))
        self.assertTrue(stopped.is_set())
        self.assertFalse(response.ok)
        refine.assert_not_called()

    def test_reuses_only_matching_model_inputs_and_nonempty_results(self):
        from PIL import Image
        from services.manga_onnx import _reuse_recognition

        calls = []

        @_reuse_recognition
        def read(image):
            calls.append(image.mode)
            return "" if len(calls) == 1 else str(len(calls))

        crop = Image.new("RGB", (48, 90), "white")
        self.assertEqual(read(crop), "")
        self.assertEqual(read(crop), "2")
        self.assertEqual(read(crop.copy()), "2")
        crop.putpixel((5, 5), (0, 0, 0))
        self.assertEqual(read(crop), "3")
        self.assertEqual(calls, ["RGB"] * 3)
        self.assertEqual(_reuse_recognition(lambda _: "new")(crop), "new")

    def test_recognizes_regions_in_order_and_clamps_crop_bounds(self) -> None:
        image = FakeImage()
        model_calls: list[tuple[int, int, int, int]] = []

        def model(crop: tuple[int, int, int, int]) -> str:
            model_calls.append(crop)
            return f" text-{len(model_calls)} "

        regions = [
            MangaOcrRegionRequest(id="region_01", x=0, y=0, width=20, height=20),
            MangaOcrRegionRequest(id="region_02", x=70, y=50, width=30, height=30),
        ]
        with (
            patch.object(manga_ocr, "_decode_image", return_value=image),
            patch.object(manga_ocr, "_get_model", return_value=model),
        ):
            result = manga_ocr.recognize_regions("ignored", regions)

        self.assertEqual(
            result,
            [
                MangaOcrRegionResult(id="region_01", text="text-1"),
                MangaOcrRegionResult(id="region_02", text="text-2"),
            ],
        )
        self.assertEqual(image.crops[0][0:2], (0, 0))
        self.assertEqual(image.crops[1][2:4], (100, 80))

    def test_batch_restores_original_region_order(self) -> None:
        regions = [MangaOcrRegionRequest(id=str(n), x=15, y=15, width=n, height=n)
                   for n in (30, 10, 40, 20, 50)]
        with (
            patch.object(manga_ocr, "_decode_image", return_value=FakeImage()),
            patch.object(manga_ocr, "_get_model", return_value=object()),
            patch.object(manga_ocr, "_read_batch", side_effect=[["a","b","c","d"],["e"]]) as read,
        ):
            results = manga_ocr.recognize_regions("ignored", regions)
        self.assertEqual(read.call_count, 2)
        self.assertEqual([r.text for r in results], ["c", "a", "d", "b", "e"])

    def test_rejects_invalid_region_size(self) -> None:
        region = MangaOcrRegionRequest(id="bad", x=1, y=1, width=0, height=10)
        with (
            patch.object(manga_ocr, "_decode_image", return_value=FakeImage()),
            patch.object(manga_ocr, "_get_model", return_value=lambda _crop: "unused"),
        ):
            with self.assertRaisesRegex(manga_ocr.MangaOcrError, "尺寸无效"):
                manga_ocr.recognize_regions("ignored", [region])


class MangaOcrApiTestCase(unittest.TestCase):
    def test_endpoint_returns_structured_regions(self) -> None:
        with (
            patch.dict(os.environ, {"TABKEEP_DISABLE_AUTH": "1"}),
            patch(
                "routers.ocr.recognize_regions",
                return_value=[MangaOcrRegionResult(id="region_01", text="こんにちは")],
            ),
        ):
            response = TestClient(app).post(
                "/ocr/manga",
                json={
                    "imageBase64": "ignored",
                    "regions": [
                        {
                            "id": "region_01",
                            "x": 10,
                            "y": 20,
                            "width": 100,
                            "height": 50,
                        }
                    ],
                },
            )

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(
            response.json(),
            {
                "ok": True,
                "engine": "MangaOCR",
                "regions": [{"id": "region_01", "text": "こんにちは"}],
                "error": None,
            },
        )


if __name__ == "__main__":
    unittest.main()
