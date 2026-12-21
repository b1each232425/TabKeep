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
from schemas.ocr import ComicDetectionBounds, ComicDetectionRegion
from services.comic_detector import build_regions


class ComicDetectorGroupingTestCase(unittest.TestCase):
    def test_closed_balloon_ignores_tail_and_open_outline_falls_back(self) -> None:
        from PIL import Image, ImageDraw
        image = Image.new("L", (200, 200), 255)
        draw = ImageDraw.Draw(image)
        draw.ellipse((50, 45, 150, 155), outline=0, width=3)
        draw.rectangle((97, 146, 103, 172), fill=255, outline=0)
        draw.rectangle((98, 144, 102, 168), fill=255)
        def detect():
            return build_regions([1], [[72, 68, 128, 132]], [0.9], "ja", image=image)[0].bubble_bounds

        bounds = detect()
        self.assertIsNotNone(bounds)
        self.assertGreater(bounds.width, 70)
        self.assertLess(bounds.y + bounds.height, 155)
        draw.rectangle((45, 85, 75, 115), fill=255)
        self.assertIsNone(detect())

    def test_spread_reads_right_page_then_left_in_tiers(self) -> None:
        from PIL import Image
        boxes = [[20, 15, 50, 115], [300, 10, 330, 110],
                 [440, 160, 470, 260], [390, 5, 420, 105]]
        regions = build_regions([1]*4, boxes, [0.9]*4, "ja", image=Image.new("L", (500, 300)))
        self.assertEqual([r.text_bounds.x for r in regions], [390, 300, 440, 20])

    def test_dense_annotation_splits_at_gutters_only(self) -> None:
        from PIL import Image, ImageDraw
        image = Image.new("L", (500, 500), 255)
        draw = ImageDraw.Draw(image)
        for x in range(20, 300, 20):
            draw.rectangle((x, 20, x + 4, 139), fill=0)
        boxes = [[10, 20, 300, 140], [400, 20, 440, 140]]
        split = build_regions([1, 1], boxes, [0.8, 0.9], "ja", image=image)
        self.assertGreater(len(split), 2)
        self.assertEqual(sum(r.text_bounds.width for r in split), 330)
        self.assertEqual(len(build_regions([1, 1], boxes, [0.8, 0.9], "en", image=image)), 2)

    def test_groups_multiple_text_boxes_inside_one_bubble(self) -> None:
        regions = build_regions(
            labels=[0, 1, 1, 0, 1],
            boxes=[
                [0, 0, 120, 100],
                [20, 20, 90, 42],
                [24, 48, 95, 72],
                [200, 10, 300, 120],
                [220, 30, 280, 90],
            ],
            scores=[0.95, 0.91, 0.89, 0.94, 0.88],
            source_lang="en-US",
        )

        self.assertEqual(len(regions), 2)
        self.assertEqual(regions[0].id, "region_01")
        self.assertEqual(regions[0].text_bounds.x, 20)
        self.assertEqual(regions[0].text_bounds.width, 75)
        self.assertEqual(regions[0].bubble_bounds, ComicDetectionBounds(x=0, y=0, width=120, height=100))
        self.assertEqual(regions[1].bubble_bounds, ComicDetectionBounds(x=200, y=10, width=100, height=110))

    def test_sorts_vertical_japanese_regions_right_to_left(self) -> None:
        regions = build_regions(
            labels=[1, 1],
            boxes=[[20, 10, 40, 100], [100, 20, 125, 120]],
            scores=[0.9, 0.92],
            source_lang="ja-JP",
        )

        self.assertEqual([region.text_bounds.x for region in regions], [100, 20])
        self.assertTrue(all(region.direction == "vertical" for region in regions))

    def test_suppresses_duplicate_detections(self) -> None:
        regions = build_regions(
            labels=[1, 1],
            boxes=[[10, 10, 100, 60], [12, 11, 99, 59]],
            scores=[0.93, 0.85],
            source_lang="en-US",
        )

        self.assertEqual(len(regions), 1)


class ComicDetectorApiTestCase(unittest.TestCase):
    def test_repair_only_returns_requested_coloured_overlay(self) -> None:
        from PIL import Image, ImageDraw
        from services.comic_repair import prepare_repairs, repair_tiles
        from io import BytesIO
        from base64 import b64decode

        region = ComicDetectionRegion(
            id="region_01", textBounds=ComicDetectionBounds(x=0, y=0, width=100, height=80),
            direction="horizontal", readingOrder=0, confidence=0.95,
        )
        canvas = Image.new("RGB", (100, 80), "white")
        prepare_repairs(canvas, [region])
        self.assertEqual(region.id, "region_01")
        draw = ImageDraw.Draw(canvas)
        draw.rectangle((0, 0, 99, 79), fill="#ffcc99")
        draw.rectangle((30, 20, 65, 55), fill="black", outline="white", width=4)
        prepare_repairs(canvas, [region])
        self.assertTrue(region.id.startswith("patch_"))
        with patch.dict(os.environ, {"TABKEEP_DISABLE_AUTH": "1"}):
            response = TestClient(app).post("/ocr/comic/repairs", json=[region.id, "missing"])
        self.assertEqual(list(response.json()), [region.id])
        patch_image = Image.open(BytesIO(b64decode(response.json()[region.id])))
        self.assertEqual(patch_image.getpixel((0, 0))[3], 0)
        self.assertEqual(patch_image.getpixel((47, 36))[3], 255)
        self.assertGreater(patch_image.getpixel((47, 36))[0], 240)
        with patch("services.comic_repair.monotonic", return_value=float("inf")):
            self.assertFalse(repair_tiles([region.id]))

    def test_endpoint_returns_structured_regions(self) -> None:
        region = ComicDetectionRegion(
            id="region_01",
            textBounds=ComicDetectionBounds(x=10, y=20, width=100, height=50),
            bubbleBounds=ComicDetectionBounds(x=5, y=10, width=120, height=80),
            direction="horizontal",
            readingOrder=0,
            confidence=0.91,
        )
        with (
            patch.dict(os.environ, {"TABKEEP_DISABLE_AUTH": "1"}),
            patch("routers.ocr.detect_regions", return_value=[region]),
        ):
            response = TestClient(app).post(
                "/ocr/comic/detect",
                json={"imageBase64": "ignored", "sourceLang": "en-US"},
            )

        self.assertEqual(response.status_code, 200, response.text)
        payload = response.json()
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["engine"], "RT-DETR-v2 INT8 ONNX")
        self.assertEqual(payload["regions"][0]["id"], "region_01")
        self.assertEqual(payload["regions"][0]["bubbleBounds"]["width"], 120)


if __name__ == "__main__":
    unittest.main()
