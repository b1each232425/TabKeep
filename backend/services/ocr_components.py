"""Owner-initiated installation of the two optional, release-pinned OCR packages."""
from datetime import datetime, timezone
import hashlib
import json
import os
import shutil
import sys
import tempfile
import threading
import zipfile
from pathlib import Path

import httpx

FROZEN = bool(getattr(sys, "frozen", False))
CATALOG = (Path(sys._MEIPASS) if FROZEN else Path(__file__).resolve().parents[2] / ".release") / "ocr-components"
ROOT = Path(os.getenv("TABKEEP_APP_LOCAL_DATA_DIR") or Path(os.environ.get("LOCALAPPDATA", Path.home())) / "com.tabkeep.desktop") / "ocr-components"
NAMES = ("paddle", "manga")
_lock = threading.Lock()
_state = {name: {} for name in NAMES}


def catalog():
    path = CATALOG / "manifest.json"
    return json.loads(path.read_text(encoding="utf8")) if path.is_file() else {}


def complete(folder: Path, name: str) -> bool:
    if name == "paddle":
        files = ["ppocr.exe", "paddle_inference.dll", "common.dll", "opencv_world470.dll",
                 "polyclipping.dll", "abseil_dll.dll", "mklml.dll", "mkldnn.dll", "libiomp5md.dll",
                 "vcomp140.dll", "msvcp140.dll", "vcruntime140.dll", "vcruntime140_1.dll"]
        files += [f"models/PP-OCRv6_small_{task}_infer/inference.{ext}"
                  for task in ("det", "rec") for ext in ("json", "pdiparams", "yml")]
    else:
        files = ["encoder.onnx", "project.onnx", "step.onnx", "detector.onnx", "vocab.txt"]
    return all((folder / f).is_file() and (folder / f).stat().st_size for f in files)


def reuse_legacy_paddle() -> bool:
    """仅迁移安装目录中与内置清单匹配的文件，不执行或复制额外程序。"""
    if not FROZEN:
        return False
    dest = ROOT / "paddle"
    legacy = Path(sys.executable).parent / "ocr-v6"
    if dest.exists() or not complete(legacy, "paddle"):
        return False
    spec = catalog().get("paddle", {})
    files = spec.get("files")
    if not files:
        return False
    ROOT.mkdir(parents=True, exist_ok=True)
    if shutil.disk_usage(ROOT).free < spec.get("unpackedSize", 0) + 32 * 1024**2:
        return False
    with tempfile.TemporaryDirectory(dir=_staging_root()) as tmp:
        stage = Path(tmp) / "new"
        for name, digest in files.items():
            config = CATALOG / "migration" / name
            source = config if name.startswith("models/") and config.suffix in {".json", ".yml"} else legacy / name
            if not source.is_file():
                return False
            target = stage / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, target)
            with target.open("rb") as stream:
                if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
                    return False
        if not complete(stage, "paddle"):
            return False
        stage.rename(dest)
    return True


def _staging_root() -> Path:
    # 第三方许可证的嵌套路径可能超过 Windows MAX_PATH。
    root = ROOT.resolve()
    if os.name == "nt" and root.drive.endswith(":"):
        return Path("\\\\?\\" + str(root))
    return root


def status():
    packages = catalog()
    with _lock:
        return [{
            "id": name, "size": packages.get(name, {}).get("size", 0),
            "installed": complete(ROOT / name, name),
            **_state[name],
        } for name in NAMES]


def _download(name, spec, archive):
    url = spec["url"]
    if not url.startswith("https://"):
        raise ValueError("组件下载地址无效")
    local = CATALOG / url.rsplit("/", 1)[-1]
    if not FROZEN and local.is_file():
        shutil.copyfile(local, archive)
    else:
        offset = archive.stat().st_size if archive.exists() else 0
        if offset != spec["size"]:
            headers = {"Range": f"bytes={offset}-"} if offset else {}
            with httpx.stream("GET", url, headers=headers, follow_redirects=True, timeout=60) as reply:
                reply.raise_for_status()
                if reply.url.scheme != "https":
                    raise ValueError("组件下载地址无效")
                if reply.status_code != 206:
                    offset = 0
                with archive.open("ab" if offset else "wb") as out:
                    for chunk in reply.iter_bytes(256 * 1024):
                        offset += len(chunk)
                        if offset > spec["size"]:
                            raise ValueError("组件大小不符，请重新下载")
                        out.write(chunk)
                        with _lock:
                            _state[name]["received"] = offset
    with archive.open("rb") as stream:
        if archive.stat().st_size != spec["size"] or hashlib.file_digest(stream, "sha256").hexdigest() != spec["sha256"]:
            raise ValueError("组件校验失败，请重新下载")


def _install(name, spec):
    archive = ROOT / (name + ".part")
    dest = ROOT / name
    error = None
    try:
        ROOT.mkdir(parents=True, exist_ok=True)
        partial = archive.stat().st_size if archive.exists() and FROZEN else 0
        required = spec["size"] + spec.get("unpackedSize", 0) - partial + 32 * 1024**2
        if shutil.disk_usage(ROOT).free < required:
            error = f"{ROOT.drive} 空间不足，安装需要约 {required / 1024**2:.0f} MB 可用空间"
            return
        _download(name, spec, archive)
        with tempfile.TemporaryDirectory(dir=_staging_root()) as tmp:
            stage = Path(tmp) / "new"
            with zipfile.ZipFile(archive) as package:
                package.extractall(stage)
            if not complete(stage, name):
                raise ValueError("组件文件不完整，请重新下载")
            if "consent" in spec:
                (stage / "consent.json").write_text(json.dumps(spec["consent"]), encoding="utf8")
            with _lock:
                if dest.exists():
                    if complete(dest, name):
                        return
                    dest.rename(Path(tmp) / "incomplete")
                try:
                    stage.rename(dest)
                except OSError:
                    if (Path(tmp) / "incomplete").exists():
                        (Path(tmp) / "incomplete").rename(dest)
                    raise
        archive.unlink(missing_ok=True)
    except (ValueError, zipfile.BadZipFile):
        error = "组件校验失败，请重新下载"
        try:
            archive.unlink(missing_ok=True)
        except OSError:
            pass
    except httpx.HTTPError:
        error = "下载中断，请检查网络后重试"
    except OSError as exc:
        from logger import logger
        logger.warning(f"OCR 安装失败 {name} errno={exc.errno} winerror={getattr(exc, 'winerror', None)}")
        error = "安装失败，请检查磁盘空间和目录权限"
    finally:
        with _lock:
            _state[name] = {"error": error}


def terms(name, spec=None):
    """只展示本机随应用提供的条款，不在同意前访问下载地址。"""
    spec = spec if spec is not None else catalog().get(name, {})
    root = Path(sys._MEIPASS) / "licenses/ocr" if FROZEN else Path(__file__).resolve().parents[2] / "scripts/ocr-licenses"
    files = [root / "common/Apache-2.0.txt"]
    if name == "paddle":
        text = (
            "本组件包含微软 Visual C++ 运行库和 Intel 数学库，仅供随 TabKeep 使用。"
            "除适用法律或权利人许可另有规定外，不得单独复制、修改、转售、出租、转授权或分发这些专有运行库，"
            "不得逆向工程、反编译、反汇编、移除权利声明或规避其技术限制。"
            "不得以微软、Intel 或其供应商的名义为产品背书。"
            "如需再分发 TabKeep，请先取得相应授权，并确保下游分发者和用户接受同等保护条件。"
            "这些限制不改变开源组件各自许可授予的权利。"
        )
        files += [root / name / "Intel-license.txt", root / name / "clipper_ver6.4.2.txt", root / name / "nlohmann.txt"]
    else:
        text = "漫画识别模型和检测模型采用 Apache 2.0 许可。再分发时请保留许可和适用的权利声明，并标明修改。"
        files.append(root / name / "ONNXRuntime-LICENSE")
    result = {
        "summary": text,
        "notice": (root / name / "NOTICE.md").read_text("utf8"),
        "documents": {f.name: f.read_text("utf-8-sig") for f in files},
    }
    raw = json.dumps([name, spec.get("sha256"), result], ensure_ascii=False, sort_keys=True)
    return {**result, "revision": hashlib.sha256(raw.encode()).hexdigest()}


def install(name, accepted_revision):
    spec = catalog().get(name)
    if not spec:
        raise ValueError("当前版本没有可用的组件包")
    if not accepted_revision or accepted_revision != terms(name, spec)["revision"]:
        raise ValueError("请查看并同意当前版本的组件许可条款")
    spec = {**spec, "consent": {"revision": accepted_revision, "sha256": spec["sha256"],
                                 "acceptedAt": datetime.now(timezone.utc).isoformat()}}
    with _lock:
        if _state[name].get("busy") or complete(ROOT / name, name):
            return
        _state[name] = {"busy": True, "received": 0}
        threading.Thread(target=_install, args=(name, spec), daemon=True).start()
