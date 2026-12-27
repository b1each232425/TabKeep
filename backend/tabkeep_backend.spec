import sys
from pathlib import Path

from PyInstaller.utils.hooks import collect_all, collect_data_files, collect_submodules, copy_metadata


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
# Conda 的标准库扩展依赖 Library/bin，不能依靠可选科学计算包偶然带入。
conda_bin = Path(sys.prefix) / "Library" / "bin"
binaries = [
    (str(dll), ".")
    for pattern in ("sqlite3.dll", "ffi-*.dll", "libexpat.dll", "libbz2.dll", "libssl-*.dll",
                    "libcrypto-*.dll", "zlib1.dll")
    for dll in conda_bin.glob(pattern)
]
hiddenimports = []

# 普通分词只用主词典，finalseg 概率表通过 Python 模块加载。
datas += collect_data_files("jieba", includes=["dict.txt"])
for package in ("lancedb", "playwright", "qrcode", "tldextract", "tzdata"):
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
        # 业务只使用普通分词与 NumPy，不启用 Paddle 分词或 SciPy 算法。
        "jieba.lac_small",
        "jieba.analyse",
        "jieba.posseg",
        "tkinter",
        "_tkinter",
        "datasets",
        "scipy",
    ],
    noarchive=False,
    optimize=1,
)
# Arrow 的链接库和头文件仅供编译扩展，运行时保留 DLL 和 Python 扩展。
def runtime_file(entry):
    path = entry[0].replace(chr(92), "/").lower()
    return not (path.startswith("pyarrow/") and (path.endswith(".lib") or path.startswith("pyarrow/include/")))


a.datas = [entry for entry in a.datas if runtime_file(entry)]
a.binaries = [entry for entry in a.binaries if runtime_file(entry)]
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    contents_directory="backend-runtime",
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

# 安装时由 NSIS 展开依赖，后端启动时直接从同级运行目录加载。
dist = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    name="tabkeep-backend",
)
