"""Reconstruct outlined lettering on coloured panels from nearby paper colours."""
from base64 import b64encode
from collections import OrderedDict
from io import BytesIO
from secrets import token_hex
from threading import Lock
from time import monotonic

from schemas.ocr import ComicDetectionRegion

# Only transparent repair overlays are retained, never full source frames.
_tiles: OrderedDict[str, tuple[float, str]] = OrderedDict()
_lock = Lock()


def _expire() -> None:
    now = monotonic()
    while _tiles and (next(iter(_tiles.values()))[0] < now or len(_tiles) > 32):
        _tiles.popitem(last=False)


def repair_tiles(ids: list[str]) -> dict[str, str]:
    with _lock:
        _expire()
        return {key: _tiles[key][1] for key in ids if key in _tiles}


def _reconstruct(crop, *, protect_top: bool, protect_bottom: bool):
    import numpy as np
    from PIL import Image, ImageFilter

    if crop.height >= crop.width * 1.8:
        crop.thumbnail((320, 960), Image.Resampling.LANCZOS)
        gray = np.asarray(crop.convert("L"))
        # Only remove isolated dark strokes on light, neutral vertical captions.
        # Screen-tone dots are darker than the paper but much thinner than lettering.
        tone = np.asarray(crop.convert("L").filter(ImageFilter.GaussianBlur(1)))
        ink = tone < 112
        if (0.025 < ink.mean() < 0.18 and (gray > 232).mean() > 0.44
                and np.mean(np.ptp(np.asarray(crop), axis=2) > 22) < 0.02
                and ink.mean(axis=0).max() < 0.52 and ink.mean(axis=1).max() < 0.7):
            # Cover ruby and white outlines too. Estimate the light paper gradient
            # from neighbouring pixels instead of leaving white glyph silhouettes.
            ruby = (gray < 170) & (tone < 220) & (tone > 112)
            light = np.asarray(crop.convert("L").filter(ImageFilter.GaussianBlur(7))) > 205
            strokes = ink | (ruby & light)
            mask = Image.fromarray(strokes.astype("uint8") * 255).filter(ImageFilter.MaxFilter(9))
            known = np.asarray(mask) == 0
            blur = ImageFilter.GaussianBlur(16)
            weights = np.asarray(Image.fromarray(known.astype("uint8") * 255).filter(blur))
            sums = np.asarray(Image.fromarray(gray * known).filter(blur))
            estimate = sums.astype("float32") * 255 / np.maximum(weights, 1)
            fill = np.where(weights < 10, 248, estimate).clip(155, 255).astype("uint8")
            # Carry nearby screen texture into the patch without copying letter shapes.
            base = np.asarray(Image.fromarray(fill).filter(ImageFilter.GaussianBlur(6)))
            texture = gray.astype("float32") - tone
            samples = known & (tone < 235) & (tone > 145)
            if samples.sum() > 128:
                residual = np.where(samples, texture, 0)
                for shift in (8, -8, 16, -16, 32, -32):
                    shifted = np.roll(residual, shift, axis=1)
                    residual = np.where(residual != 0, residual, shifted)
                strength = np.clip((245.0 - base) / 60, 0, 1)
                base = np.clip(base + residual * strength, 0, 255).astype("uint8")
            tile = Image.fromarray(base).convert("RGB")
            tile.putalpha(mask.filter(ImageFilter.GaussianBlur(1.3)))
            stream = BytesIO()
            tile.save(stream, format="PNG")
            if stream.tell() <= 192 * 1024:
                return b64encode(stream.getvalue()).decode("ascii")
    crop.thumbnail((640, 320), Image.Resampling.LANCZOS)
    pixels = np.asarray(crop.convert("RGB"))
    low, high = pixels.min(axis=2), pixels.max(axis=2)
    # Reject monochrome panels and crops without a dominant colour background.
    paper = (high - low > 22) & (high > 135)
    if paper.mean() < 0.32:
        return None
    # Reject strongly mixed surfaces (e.g. a title crossing a face and clothing).
    if pixels[paper].std(axis=0).max() > 32:
        return None
    ink = (high < 85) & (high - low < 30)
    if not 0.035 < ink.mean() < 0.48:
        return None
    radius = min(12, max(3, round(min(crop.size) * 0.08)))
    def expand(mask, distance):
        return np.asarray(Image.fromarray(mask.astype("uint8")).filter(
            ImageFilter.MaxFilter(2 * distance + 1))) > 0

    # Include the neutral outline and antialiasing, preserving coloured detail.
    halo = expand(ink, radius)
    outline = (low > 218) & (high - low < 18) & halo
    if outline.sum() < ink.sum() * 0.12:
        return None
    mask = expand(ink | outline | (halo & (high - low < 22)), 3)
    # Keep dark artwork entering the crop from another panel or illustration.
    row = np.arange(len(mask))[:, None]
    # At the outer page edge there is no adjacent panel to protect.
    edge = ((row < radius) & protect_top) | ((row >= len(mask) - radius) & protect_bottom)
    protect = edge & (high < 170) & ~expand(outline, 4)
    mask &= ~protect
    if mask.mean() > 0.72:
        return None
    # Normalised convolution: interpolate masked pixels from known neighbours
    # with progressively larger support, keeping the closest reliable estimate.
    known = paper & ~mask & (high >= np.median(high[paper]) - 36)
    # Blend adjacent scales instead of switching kernels at a fixed contour.
    # Keep accumulated colours in floating point until the final smoothing pass.
    rgb = np.zeros_like(pixels, dtype=np.float32)
    remaining = mask.astype(np.float32)
    source = Image.fromarray(pixels * known[:, :, None])
    weights = Image.fromarray(known.astype("uint8") * 255)
    for size in (3, 8, 16, 32, 64, 128):
        kernel = ImageFilter.GaussianBlur(size)
        counts = np.asarray(weights.filter(kernel))
        fill = (remaining > 0) & (counts > 20)
        if fill.any():
            sums = np.asarray(source.filter(kernel))
            strength = np.minimum((counts[fill].astype(np.float32) - 20) / 64, 1)
            if size == 128:
                strength[:] = 1
            alpha = remaining[fill] * strength
            rgb[fill] += (sums[fill] * (255.0 / counts[fill, None])) * alpha[:, None]
            remaining[fill] -= alpha
        if not remaining.any():
            break
    if remaining.any():
        return None
    output = Image.fromarray(np.clip(rgb.round(), 0, 255).astype("uint8"))
    output.putalpha(Image.fromarray(mask.astype("uint8") * 255))
    stream = BytesIO()
    output.save(stream, format="PNG")
    if stream.tell() > 192 * 1024:
        return None
    return b64encode(stream.getvalue()).decode("ascii")


def prepare_repairs(image, regions: list[ComicDetectionRegion]) -> None:
    if image.mode != "RGB":
        return
    remaining = 4_000_000
    for region in regions:
        b = region.text_bounds
        if region.bubble_bounds or min(b.width, b.height) < 24 or b.width * b.height > 3000000:
            continue
        if b.width * b.height > remaining:
            continue
        remaining -= b.width * b.height
        crop = image.crop((b.x, b.y, b.x + b.width, b.y + b.height))
        tile = _reconstruct(crop, protect_top=b.y > 4, protect_bottom=b.y + b.height < image.height - 4)
        if tile:
            # IDs survive OCR and translation; never match by ordinal across pages.
            region.id = "patch_" + token_hex(10)
            with _lock:
                _tiles[region.id] = (monotonic() + 300, tile)
                _expire()
