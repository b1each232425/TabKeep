from pathlib import Path

from PyInstaller.utils.hooks import collect_all, collect_submodules, copy_metadata


BACKEND_DIR = Path(SPEC).resolve().parent
NEWS_WEB_DIR = BACKEND_DIR / "web_static"

if not NEWS_WEB_DIR.is_dir():
    raise FileNotFoundError(
        f"资讯网页静态文件不存在: {NEWS_WEB_DIR}，请先运行 desktop 的 build:news-reader。"
    )

datas = [
    (str(BACKEND_DIR.parent / "scripts/ocr-licenses"), "licenses/ocr"),
    (str(BACKEND_DIR.parent / "LICENSE"), "."),
    (str(BACKEND_DIR.parent / ".release" / "ocr-components" / "manifest.json"), "ocr-components"),
    (str(BACKEND_DIR.parent / ".release" / "ocr-components" / "migration"), "ocr-components/migration"),
    (str(BACKEND_DIR.parent / "desktop" / "package.json"), "."),
    (str(NEWS_WEB_DIR), "web_static"),
    (str(BACKEND_DIR / "services" / "news" / "THIRD_PARTY_NOTICES.md"), "services/news"),
]
binaries = []
hiddenimports = []

for package in ("jieba", "lancedb", "playwright", "qrcode", "tldextract", "tzdata"):
    package_datas, package_binaries, package_hiddenimports = collect_all(package)
    datas += package_datas
    binaries += package_binaries
    hiddenimports += package_hiddenimports

for package in (
    "lancedb",
):
    datas += copy_metadata(package)

hiddenimports += [
    "onnxruntime",
    "pyarrow",
    "qrcode",
]
hiddenimports += collect_submodules("uvicorn.protocols.websockets")
hiddenimports += collect_submodules("websockets")

a = Analysis(
    [str(BACKEND_DIR / "release" / "entry.py")],
    pathex=[str(BACKEND_DIR)],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[
        "torch",
        "torchvision",
        "transformers",
        "manga_ocr",
        "IPython",
        "jupyter",
        "matplotlib",
        "pytest",
        "ragas",
        "tensorflow",
    ],
    noarchive=False,
    optimize=1,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name="tabkeep-backend",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
