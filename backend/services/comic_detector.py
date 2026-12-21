"""Lazy RT-DETR-v2 ONNX inference for comic text and speech bubbles."""

import base64
import binascii
import hashlib
import os
from dataclasses import dataclass
from io import BytesIO
from pathlib import Path
from threading import Lock
from typing import Any

import httpx

from schemas.ocr import ComicDetectionBounds, ComicDetectionRegion
from services import storage
from services.comic_repair import prepare_repairs

MODEL_URL = (
    "https://huggingface.co/ogkalu/comic-text-and-bubble-detector/"
    "resolve/main/detector-v4-s_int8.onnx"
)
MODEL_SHA256 = "5fe9e4f576e49d4e7e8b0e029d6d3cdc252abd4694113e1cae120e62c931ea79"
MODEL_FILENAME = "detector-v4-s_int8.onnx"
MAX_IMAGE_BYTES = 16 * 1024 * 1024
MAX_IMAGE_PIXELS = 40_000_000
MAX_REGIONS = 64
CONFIDENCE_THRESHOLD = 0.3

_SESSION: Any | None = None
_SESSION_LOCK = Lock()
_INFERENCE_LOCK = Lock()
_DOWNLOAD_LOCK = Lock()


class ComicDetectorError(RuntimeError):
    """An error safe to expose to the local desktop process."""


class ComicDetectorUnavailableError(ComicDetectorError):
    """The model or ONNX runtime could not be prepared."""


@dataclass(frozen=True)
class _Box:
    x1: float
    y1: float
    x2: float
    y2: float
    score: float

    @property
    def width(self) -> float:
        return max(0.0, self.x2 - self.x1)

    @property
    def height(self) -> float:
        return max(0.0, self.y2 - self.y1)

    @property
    def area(self) -> float:
        return self.width * self.height


def detect_regions(image_base64: str, source_lang: str) -> list[ComicDetectionRegion]:
    """Detect comic text blocks and associate them with speech bubbles."""
    image = _decode_image(image_base64)
    session = _get_session()
    labels, boxes, scores = _run_inference(session, image)
    regions = build_regions(labels, boxes, scores, source_lang, image=image)
    prepare_repairs(image, regions)
    return regions


def _reading_order(items: list, spread_center: float | None) -> list:
    """Read each page separately, then horizontal tiers from top to bottom."""
    if spread_center and not any(b.x1 < spread_center < b.x2 for b, *_ in items):
        right = [item for item in items if item[0].x1 >= spread_center]
        left = [item for item in items if item[0].x2 <= spread_center]
        return _reading_order(right, None) + _reading_order(left, None)
    result = []
    pending = sorted(items, key=lambda item: item[0].y1)
    while pending:
        anchor = pending[0][0]
        row, rest = [], []
        for item in pending:
            box = item[0]
            overlap = min(anchor.y2, box.y2) - box.y1
            (row if overlap >= 0.3 * min(anchor.height, box.height) else rest).append(item)
        result.extend(sorted(row, key=lambda item: -item[0].x2))
        pending = rest
    return result


def _split_columns(image: Any, box: _Box) -> list[_Box]:
    """Split dense vertical annotations only at low-ink column gutters."""
    tall = box.height >= 200 and box.height > box.width * 2.6 and box.width >= 70
    if not tall and (box.height < 100 or box.width < max(220, box.height * 1.6)):
        return [box]
    import numpy as np
    left, top = max(0, int(box.x1)), max(0, int(box.y1))
    right, bottom = min(image.width, int(box.x2)), min(image.height, int(box.y2))
    if right <= left or bottom <= top:
        return [box]
    pixels = np.asarray(image.crop((left, top, right, bottom)).convert("L"))
    if tall:
        # A short byline beside a much taller title should not be decoded as
        # one stretched sentence. Require a clear gutter and a blank lower half.
        width = pixels.shape[1]
        if width < 70 or len(pixels) < 200:
            return [box]
        dark = pixels < 110
        lo, hi = width // 3, width // 2
        gutter = lo + int(dark[:, lo:hi].mean(axis=0).argmin())
        side = dark[:, gutter + 2:]
        if (dark[:, gutter].mean() < 0.1 and side[:len(side)//3].mean() > 0.18
                and side[len(side)//2:,:-width//5].mean() < 0.025
                and dark[len(side)//2:, :gutter].mean() > 0.15):
            rows = np.flatnonzero(side[:len(side)//2].mean(axis=1) > 0.15)
            if len(rows):
                return [_Box(left, top, left + gutter, bottom, box.score),
                        _Box(left + gutter, top, right, top + int(rows[-1]) + 1, box.score)]
        return [box]
    ink = (pixels < 150).mean(axis=0)
    if not 0.08 < ink.mean() < 0.42:
        return [box]
    count = min(5, round(box.width / (box.height * 0.7)))
    step = len(ink) / count
    cuts = [0]
    for i in range(1, count):
        lo, hi = int((i - 0.25) * step), int((i + 0.25) * step)
        if hi <= lo:
            continue
        pos = lo + int(ink[lo:hi].argmin())
        if ink[pos] < 0.085:
            cuts.append(pos)
    if len(cuts) == 1:
        return [box]
    cuts.append(len(ink))
    return [_Box(left + a, top, left + b, bottom, box.score) for a, b in zip(cuts, cuts[1:])]


def build_regions(
    labels: Any,
    boxes: Any,
    scores: Any,
    source_lang: str,
    *, image: Any = None,
) -> list[ComicDetectionRegion]:
    """Convert RT-DETR output into stable bubble-level regions."""
    effects: list[_Box] = []
    bubble_boxes: list[_Box] = []
    text_boxes: list[_Box] = []
    for label, coordinates, score in zip(
        _flatten_values(labels),
        _flatten_boxes(boxes),
        _flatten_values(scores),
    ):
        confidence = float(score)
        if len(coordinates) < 4 or confidence < 0.02:
            continue
        box = _Box(
            x1=float(coordinates[0]),
            y1=float(coordinates[1]),
            x2=float(coordinates[2]),
            y2=float(coordinates[3]),
            score=confidence,
        )
        if box.width < 4 or box.height < 4:
            continue
        if confidence < CONFIDENCE_THRESHOLD:
            if (image is not None and int(label) == 2 and _is_japanese(source_lang)
                    and box.height >= 28 and 2.5 <= box.width / box.height <= 8
                    and 0 <= box.x1 < box.x2 <= image.width and 0 <= box.y1 < box.y2 <= image.height):
                effects.append(box)
            continue
        if int(label) == 0:
            bubble_boxes.append(box)
        elif int(label) in (1, 2):
            text_boxes.append(box)

    # Recover low-score outlined lettering only when multiple proposals agree.
    for candidate in _suppress_duplicates(effects):
        if candidate.score < 0.04 or any(_intersection_area(candidate, b) > 0 for b in text_boxes + bubble_boxes):
            continue
        if sum(_intersection_over_union(candidate, other) > 0.85 for other in effects) < 3:
            continue
        from PIL import ImageFilter
        import numpy as np
        crop = image.crop((candidate.x1, candidate.y1, candidate.x2, candidate.y2)).convert("L")
        pixels = np.asarray(crop)
        white = pixels > 225
        outlined = np.asarray(crop.filter(ImageFilter.MinFilter(11))) < 70
        if (0.05 < white.mean() < 0.42 and (white & outlined).sum() > white.sum() * 0.5
                and (pixels < 70).mean() > 0.04
                and (np.asarray(crop.filter(ImageFilter.MinFilter(3))) > 210).mean() > 0.015):
            text_boxes.append(candidate)

    bubble_boxes = _suppress_duplicates(bubble_boxes)
    text_boxes = _suppress_duplicates(text_boxes)
    grouped: dict[str, tuple[list[_Box], _Box | None]] = {}
    for index, text_box in enumerate(text_boxes[:MAX_REGIONS]):
        bubble_index = _best_bubble_index(text_box, bubble_boxes)
        key = f"bubble:{bubble_index}" if bubble_index is not None else f"text:{index}"
        if key not in grouped:
            grouped[key] = ([], bubble_boxes[bubble_index] if bubble_index is not None else None)
        grouped[key][0].append(text_box)

    candidates: list[tuple[_Box, _Box | None, float, str]] = []
    for group, bubble in grouped.values():
        text_bounds = _union_boxes(group)
        confidence = sum(item.score for item in group) / len(group)
        direction = _infer_direction(text_bounds, source_lang)
        candidates.append((text_bounds, bubble, confidence, direction))

    page_vertical = _is_japanese(source_lang) and sum(
        direction == "vertical" for _, _, _, direction in candidates
    ) * 2 >= max(1, len(candidates))
    if page_vertical:
        center = None
        if image is not None:
            if image.width > image.height * 1.15:
                center = image.width / 2
            expanded = []
            fragments = []
            for box, bubble, score, direction in candidates:
                parts = _split_columns(image, box) if bubble is None else [box]
                if len(parts) > 1:
                    fragments.extend(parts)
                expanded.extend((part, bubble, score, "vertical" if len(parts) > 1 else direction)
                                for part in parts)
            if len(expanded) <= MAX_REGIONS:
                candidates = [item for item in expanded if not any(
                    part.score > item[2] and item[1] is None and
                    item[0].area < part.area and _intersection_area(item[0], part) > item[0].area * 0.95
                    for part in fragments)]
        candidates = _reading_order(candidates, center)
    else:
        candidates.sort(key=lambda item: (item[0].y1, item[0].x1))

    regions: list[ComicDetectionRegion] = []
    for index, (text_bounds, bubble, confidence, direction) in enumerate(candidates[:MAX_REGIONS]):
        if image is not None:
            interior = _bubble_contour(image, text_bounds, bubble)
            if interior and not any(
                other is not text_bounds and _intersection_area(interior, other) > other.area * 0.5
                for other, *_ in candidates
            ):
                bubble = interior
        regions.append(
            ComicDetectionRegion(
                id=f"region_{index + 1:02}",
                textBounds=_to_bounds(text_bounds),
                bubbleBounds=_to_bounds(bubble) if bubble is not None else None,
                direction=direction,
                readingOrder=index,
                confidence=confidence,
            )
        )
    return regions


def _bubble_contour(image: Any, text: _Box, hint: _Box | None) -> _Box | None:
    """Estimate the usable white interior. Keep the model box for open outlines."""
    import numpy as np
    from PIL import Image, ImageDraw

    base = hint or text
    pad = max(12, min(base.width, base.height) * 0.8)
    left, top = max(0, int(base.x1 - pad)), max(0, int(base.y1 - pad))
    right, bottom = min(image.width, int(base.x2 + pad)), min(image.height, int(base.y2 + pad))
    if right - left < 12 or bottom - top < 12:
        return None
    # Bound the cost of tracing large panels and retain thin outlines.
    scale = min(1, 192 / max(right - left, bottom - top))
    w, h = round((right - left) * scale), round((bottom - top) * scale)
    if min(w, h) < 10:
        return None
    sx, sy = w / (right - left), h / (bottom - top)
    crop = image.crop((left, top, right, bottom)).convert("L")
    pixels = np.asarray(crop.resize((w, h), Image.Resampling.BOX))
    mask = Image.fromarray((pixels >= 215).astype("uint8"))
    # Remove lettering inside the OCR box without erasing the balloon edge.
    x1, x2 = round((text.x1 - left) * sx), round((text.x2 - left) * sx)
    y1, y2 = round((text.y1 - top) * sy), round((text.y2 - top) * sy)
    if not (0 < x1 < x2 < w and 0 < y1 < y2 < h):
        return None
    ImageDraw.Draw(mask).rectangle((x1, y1, x2 - 1, y2 - 1), fill=1)
    ImageDraw.floodfill(mask, (x1, y1), 2)
    inside = np.asarray(mask) == 2
    if inside[[0, -1]].any() or inside[:, [0, -1]].any():
        return None
    area = inside.sum()
    if not 1.12 * (x2 - x1) * (y2 - y1) <= area <= 5 * base.area * sx * sy:
        return None
    # Trim thin tails and the narrow tips of rounded balloons.
    xs = np.flatnonzero(inside.sum(axis=0) >= inside.sum(axis=0).max() * 0.5)
    ys = np.flatnonzero(inside.sum(axis=1) >= inside.sum(axis=1).max() * 0.5)
    if not len(xs) or not len(ys):
        return None
    box = _Box(left + xs[0] / sx, top + ys[0] / sy,
               left + (xs[-1] + 1) / sx, top + (ys[-1] + 1) / sy, base.score)
    if _intersection_area(box, text) < text.area * 0.85:
        return None
    if hint and _intersection_area(box, hint) < max(box.area, hint.area) * 0.55:
        return None
    return box


def _decode_image(image_base64: str) -> Any:
    try:
        raw = base64.b64decode(image_base64, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ComicDetectorError("图片 Base64 数据无效") from exc
    if not raw:
        raise ComicDetectorError("图片内容为空")
    if len(raw) > MAX_IMAGE_BYTES:
        raise ComicDetectorError("图片过大，无法进行漫画区域检测")

    try:
        from PIL import Image

        image = Image.open(BytesIO(raw))
        image.load()
        if image.width * image.height > MAX_IMAGE_PIXELS:
            raise ComicDetectorError("图片像素尺寸过大，无法进行漫画区域检测")
        return image.convert("RGB")
    except ComicDetectorError:
        raise
    except ImportError as exc:
        raise ComicDetectorUnavailableError("漫画区域检测依赖 Pillow 未安装") from exc
    except Exception as exc:
        raise ComicDetectorError("无法解析漫画区域检测图片") from exc


def _get_session() -> Any:
    from services.ocr_components import ROOT, complete
    folder = ROOT / "manga"
    if not complete(folder, "manga"):
        raise ComicDetectorUnavailableError("请在「翻译 → 截图与区域」安装 MangaOCR 组件。")
    global _SESSION
    if _SESSION is not None:
        return _SESSION
    with _SESSION_LOCK:
        if _SESSION is not None:
            return _SESSION
        try:
            import onnxruntime as ort

            options = ort.SessionOptions()
            options.intra_op_num_threads = min(4, os.cpu_count() or 1)
            options.inter_op_num_threads = 1
            options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
            options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
            _SESSION = ort.InferenceSession(
                str(folder / "detector.onnx"),
                sess_options=options,
                providers=["CPUExecutionProvider"],
            )
        except ImportError as exc:
            raise ComicDetectorUnavailableError("漫画区域检测依赖 onnxruntime 未安装") from exc
        except ComicDetectorError:
            raise
        except Exception as exc:
            raise ComicDetectorUnavailableError(f"漫画区域检测模型加载失败: {exc}") from exc
    return _SESSION


def _run_inference(session: Any, image: Any) -> tuple[Any, Any, Any]:
    try:
        import numpy as np

        resized = image.resize((640, 640))
        image_data = np.asarray(resized, dtype=np.float32) / 255.0
        image_data = np.transpose(image_data, (2, 0, 1))[np.newaxis, ...]
        original_size = np.array([[image.width, image.height]], dtype=np.int64)
        with _INFERENCE_LOCK:
            outputs = session.run(
                None,
                {"images": image_data, "orig_target_sizes": original_size},
            )
        if len(outputs) < 3:
            raise ComicDetectorError("漫画区域检测模型输出字段不足")
        return outputs[0], outputs[1], outputs[2]
    except ComicDetectorError:
        raise
    except ImportError as exc:
        raise ComicDetectorUnavailableError("漫画区域检测依赖 numpy 未安装") from exc
    except Exception as exc:
        raise ComicDetectorError(f"漫画区域检测推理失败: {exc}") from exc


def _model_path() -> Path:
    override = os.getenv("TABKEEP_COMIC_DETECTOR_MODEL", "").strip()
    if override:
        return Path(override).expanduser()
    return storage.DATA_DIR / "models" / "detection" / MODEL_FILENAME


def _ensure_model() -> Path:
    path = _model_path()
    if path.is_file() and _sha256(path) == MODEL_SHA256:
        return path
    with _DOWNLOAD_LOCK:
        if path.is_file() and _sha256(path) == MODEL_SHA256:
            return path
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_suffix(".download")
        try:
            with httpx.stream("GET", MODEL_URL, follow_redirects=True, timeout=300.0) as response:
                response.raise_for_status()
                with temporary.open("wb") as output:
                    for chunk in response.iter_bytes():
                        output.write(chunk)
            if _sha256(temporary) != MODEL_SHA256:
                raise ComicDetectorUnavailableError("漫画区域检测模型校验失败")
            temporary.replace(path)
        except ComicDetectorError:
            temporary.unlink(missing_ok=True)
            raise
        except Exception as exc:
            temporary.unlink(missing_ok=True)
            raise ComicDetectorUnavailableError(f"漫画区域检测模型下载失败: {exc}") from exc
    return path


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _flatten_values(values: Any) -> list[Any]:
    result = values.tolist() if hasattr(values, "tolist") else list(values)
    while len(result) == 1 and isinstance(result[0], list):
        result = result[0]
    return result


def _flatten_boxes(values: Any) -> list[list[float]]:
    result = values.tolist() if hasattr(values, "tolist") else list(values)
    while len(result) == 1 and isinstance(result[0], list) and result[0] and isinstance(result[0][0], list):
        result = result[0]
    return [list(item) for item in result]


def _suppress_duplicates(boxes: list[_Box], threshold: float = 0.65) -> list[_Box]:
    kept: list[_Box] = []
    for box in sorted(boxes, key=lambda item: item.score, reverse=True):
        if all(_intersection_over_union(box, existing) < threshold for existing in kept):
            kept.append(box)
    return kept


def _best_bubble_index(text: _Box, bubbles: list[_Box]) -> int | None:
    best: tuple[int, float] | None = None
    center_x = (text.x1 + text.x2) / 2
    center_y = (text.y1 + text.y2) / 2
    for index, bubble in enumerate(bubbles):
        overlap = _intersection_area(text, bubble) / max(1.0, text.area)
        contains_center = (
            bubble.x1 <= center_x <= bubble.x2 and bubble.y1 <= center_y <= bubble.y2
        )
        if not contains_center and overlap < 0.15:
            continue
        score = overlap + (1.0 if contains_center else 0.0) - bubble.area * 1e-10
        if best is None or score > best[1]:
            best = (index, score)
    return best[0] if best is not None else None


def _union_boxes(boxes: list[_Box]) -> _Box:
    return _Box(
        x1=min(item.x1 for item in boxes),
        y1=min(item.y1 for item in boxes),
        x2=max(item.x2 for item in boxes),
        y2=max(item.y2 for item in boxes),
        score=max(item.score for item in boxes),
    )


def _intersection_area(first: _Box, second: _Box) -> float:
    width = max(0.0, min(first.x2, second.x2) - max(first.x1, second.x1))
    height = max(0.0, min(first.y2, second.y2) - max(first.y1, second.y1))
    return width * height


def _intersection_over_union(first: _Box, second: _Box) -> float:
    intersection = _intersection_area(first, second)
    union = first.area + second.area - intersection
    return intersection / union if union > 0 else 0.0


def _to_bounds(box: _Box) -> ComicDetectionBounds:
    return ComicDetectionBounds(x=box.x1, y=box.y1, width=box.width, height=box.height)


def _infer_direction(box: _Box, source_lang: str) -> str:
    if _is_japanese(source_lang) and box.height > box.width * 1.2:
        return "vertical"
    return "horizontal"


def _is_japanese(source_lang: str) -> bool:
    return source_lang.strip().lower() in {"ja", "ja-jp", "jp", "日本語", "日语"}


def reset_session_for_tests() -> None:
    """Clear the singleton without exposing model lifecycle as a public API."""
    global _SESSION
    with _SESSION_LOCK:
        _SESSION = None
