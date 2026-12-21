"""Stage standalone archives and the trusted catalog embedded in the backend."""
import hashlib
import shutil
import json
import os
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RELEASE = ROOT / ".release"
OUT = RELEASE / "ocr-components"
VERSION = (ROOT / "VERSION").read_text().strip()
BASE = os.environ.get("TABKEEP_OCR_RELEASE_URL", f"https://github.com/b1each232425/TabKeep/releases/download/v{VERSION}").rstrip("/")
if not BASE.startswith("https://"):
    raise ValueError("OCR release URL must use HTTPS")


def sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()

LICENSES = ROOT / "scripts/ocr-licenses"


def package(name, files, kind):
    # 固定归档顺序和时间，保证相同输入可复现。上游声明按原始字节核验。
    if kind == "paddle":
        # 本地编译的三个文件随构建发生变化，厂商运行库按已审核的字节匹配。
        pins = json.loads((LICENSES / "runtime.json").read_text("utf8"))
        allowed = set(pins) | {"ppocr.exe", "abseil_dll.dll", "polyclipping.dll"}
        binaries = {key for key in files if key.lower().endswith((".dll", ".exe"))}
        if binaries != allowed:
            raise ValueError(f"Review changed OCR runtime list: {sorted(binaries ^ allowed)}")
        for key, expected in pins.items():
            if sha(files[key]) != expected:
                raise ValueError(f"Review runtime version and license: {key}")
    inventory = json.loads((LICENSES / "inventory.json").read_text("utf8"))
    for key, expected in inventory.items():
        if key.split("/")[0] not in {"common", kind}:
            continue
        path = LICENSES / key
        if sha(path) != expected:
            raise ValueError(f"License mismatch: {key}")
        member = "licenses/" + key.split("/", 1)[1]
        if member in files:
            raise ValueError(f"Duplicate license: {member}")
        files[member] = path
    required = {"licenses/Apache-2.0.txt", "licenses/NOTICE.md"}
    if kind == "paddle":
        required.update({"licenses/PaddleOCR-LICENSE", "licenses/THIRD_PARTY_LICENSES/tensorRT_Pro/LICENSE",
                         "licenses/Intel-license.txt", "licenses/opencv-4.7/ippicv-EULA.rtf"})
    if not required.issubset(files):
        raise ValueError("Missing OCR license")
    archive = OUT / f"TabKeep-{name}-{VERSION}-x64.zip"
    hashes = []
    with zipfile.ZipFile(archive, "w") as dest:
        for key, file in sorted(files.items()):
            data = file.read_bytes() if isinstance(file, Path) else file
            if not data:
                raise ValueError(f"Empty file: {key}")
            hashes.append(hashlib.sha256(data).hexdigest() + "  " + key)
            dest.writestr(zipfile.ZipInfo(key), data, zipfile.ZIP_DEFLATED, 3)
        dest.writestr(zipfile.ZipInfo("SHA256SUMS.txt"), "\n".join(hashes) + "\n")
    for key, file in files.items():
        if key.startswith("models/") and key.endswith(("inference.json","inference.yml")):
            target = OUT / "migration" / key
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(file, target)
    with zipfile.ZipFile(archive) as bundle: return {"url": BASE + "/" + archive.name, "sha256": sha(archive),
            "files": {entry.filename: hashlib.sha256(bundle.read(entry.filename)).hexdigest() for entry in dest.infolist() if kind != "paddle" or (not entry.filename.startswith("licenses/") and entry.filename != "SHA256SUMS.txt")},
            "unpackedSize": sum(entry.file_size for entry in dest.infolist()),
            "size": archive.stat().st_size, "version": VERSION}


if __name__ == "__main__":
    OUT.mkdir(exist_ok=True, parents=True)
    paddle = RELEASE / "ocr-v6/package"
    # Reuse the pinned conversion output. Never ship the old Python/Torch environment.
    manga = Path(os.getenv("TABKEEP_MANGA_INT8_ARCHIVE") or RELEASE / "manga-onnx/int8-payload.zip")
    if not (paddle / "ppocr.exe").is_file() or not manga.is_file():
        raise RuntimeError("Build Paddle and prepare .release/manga-onnx/int8-payload.zip first")
    expected = {
        "encoder.onnx": "b55aed80dd12a3b06b5601c9a765a63c380a86f12b6d7bdc1bff4bf4df3c99bc",
        "project.onnx": "e4e0e1308fdd323c91b618fe371b37816dbb22ce2da85066dfe06adc449bbae6",
        "step.onnx": "5451a82d79518416e92fe7d9ea996db435397136c5e927b3a8bfe39e4dbb568a",
        "vocab.txt": "344fbb6b8bf18c57839e924e2c9365434697e0227fac00b88bb4899b78aa594d",
        "detector.onnx": "5fe9e4f576e49d4e7e8b0e029d6d3cdc252abd4694113e1cae120e62c931ea79",
    }
    with zipfile.ZipFile(manga) as archive:
        if sorted(archive.namelist()) != sorted(expected):
            raise RuntimeError("Unexpected MangaOCR files")
        for name, digest in expected.items():
            with archive.open(name) as stream:
                if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
                    raise RuntimeError(f"Unverified MangaOCR file: {name}")
        manga_files = {key: archive.read(key) for key in expected}
    paddle_files = {p.relative_to(paddle).as_posix(): p for p in paddle.rglob("*") if p.is_file()}
    catalog = {"paddle": package("paddle", paddle_files, "paddle"),
               "manga": package("manga-int8", manga_files, "manga")}
    (OUT / "manifest.json").write_text(json.dumps(catalog, indent=2), encoding="utf8")
    print(OUT)


