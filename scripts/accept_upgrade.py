"""Read originals only. All writes and NSIS payloads go to an isolated temporary folder."""
from __future__ import annotations

import hashlib
import json
import os
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile
from contextlib import closing

ROOT = Path(__file__).resolve().parents[1]
BACKEND = ROOT / "backend"
sys.path.insert(0, str(BACKEND))
from release.upgrade import INDEXES, TABLES, copy_entry, digest, inventory, readonly, version, VERSION


def require(value: bool, message: str) -> None:
    if not value:
        raise RuntimeError(message)


def clone(source: Path, dest: Path) -> None:
    dest.mkdir(parents=True)
    for name in (*INDEXES, "config.json", "knowledge.lance", "migration-receipt.json"):
        if (source / name).exists():
            copy_entry(source / name, dest / name)


def rows(root: Path) -> dict[str, str]:
    result = {}
    for name in INDEXES:
        if not (root / name).exists():
            continue
        with closing(readonly(root / name)) as db:
            for table, in db.execute("SELECT name FROM sqlite_master WHERE type='table'"):
                if table in TABLES:
                    h = hashlib.sha256()
                    for row in db.execute(f'SELECT * FROM "{table}" NOT INDEXED'):
                        h.update(repr(row).encode())
                    result[table] = h.hexdigest()
    return result


def overlay(lab: Path, label: str) -> None:
    # Use only the payload directives. Never execute registry, uninstall or process hooks.
    nsi = ROOT / "desktop/src-tauri/target/release/nsis/x64/installer.nsi"
    lines = [line.strip() for line in nsi.read_text(encoding="utf-8-sig").splitlines()]
    main = 'File "$' + '{MAINBINARYSRCPATH}"'
    prefix = 'File /a "/oname=tabkeep-backend.exe" '
    require(main in lines and any(line.startswith(prefix) for line in lines), "NSIS payload changed")
    program = lab / "TabKeep.exe"
    program.write_text(label)
    installer = lab / (label + ".exe")
    directory = lab / "program"
    script = lab / (label + ".nsi")
    script.write_text(f'''Unicode true
RequestExecutionLevel user
SilentInstall silent
SetCompress off
Name "TabKeep isolated upgrade"
OutFile "{installer}"
InstallDir "{directory}"
!define MAINBINARYSRCPATH "{program}"
Section Install
  SetOutPath $INSTDIR
  {main}
  {prefix}"{program}"
SectionEnd
''', encoding="utf-8-sig")
    compiler = Path(os.environ["LOCALAPPDATA"]) / "tauri/NSIS/makensis.exe"
    subprocess.run([compiler, "/V1", script], check=True, cwd=lab)
    subprocess.run([installer, "/S"], check=True, timeout=60, cwd=lab)
    for name in ("TabKeep.exe", "tabkeep-backend.exe"):
        require((directory / name).read_text() == label, "NSIS overlay failed")


def accept(lab: Path) -> None:
    source = lab / "legacy"
    live = lab / "profile/backend/data"
    os.environ.update(OPENBLAS_NUM_THREADS="1", OMP_NUM_THREADS="1", PYTHONUTF8="1",
                      TABKEEP_DATA_DIR=str(live), TABKEEP_LEGACY_DATA_DIR=str(source),
                      TABKEEP_APP_LOCAL_DATA_DIR=str(live.parent.parent), TMP=str(lab), TEMP=str(lab))
    formal = Path(os.environ["LOCALAPPDATA"]) / "com.tabkeep.desktop/backend/data"
    require((formal / "knowledge.db").exists(), "Missing old release database")
    clone(formal, live)
    clone(BACKEND / "data", source)
    expected = rows(source)
    baseline = digest(live)
    legacy = digest(source)
    print("正式版副本", inventory(live, True), "开发版副本", inventory(source, True), flush=True)

    def cli(*args: str) -> dict:
        output = subprocess.check_output([sys.executable, "-B", "-m", "release.entry", *args],
                                         cwd=BACKEND, encoding="utf-8", timeout=240)
        return json.loads(output.strip().splitlines()[-1])

    overlay(lab, "old")
    overlay(lab, "new")
    require(digest(live) == baseline, "Installer changed data")
    preview = cli("--preview-upgrade")
    require("knowledge.db" in preview["conflicts"] and digest(live) == baseline, "Preview failed")
    print("NSIS 文件覆盖与冲突预览通过", preview["conflicts"], flush=True)
    old = cli("--upgrade-only")
    require(inventory(live)["documents"] == preview["current"]["documents"], "Silent overwrite")
    require(cli("--upgrade-only")["status"] == "current", "Startup not idempotent")
    cli("--restore-upgrade", old["backup"])
    require(digest(live) == baseline, "Release rollback changed files")
    for at in ("news.sqlite3:1", "archived", "published"):
        code = """import os,sys
from pathlib import Path
from release.upgrade import Upgrade,exclusive
target = Path(os.environ['TABKEEP_DATA_DIR'])
with exclusive(target.parent):
    Upgrade(target,'accept',lambda step: os._exit(73) if step==sys.argv[1] else None).run(
        Path(os.environ['TABKEEP_LEGACY_DATA_DIR']), prefer_source=True)
"""
        proc = subprocess.run([sys.executable, "-B", "-c", code, at], cwd=BACKEND, timeout=240)
        require(proc.returncode == 73, f"Did not interrupt at {at}")
        cli("--list-backups")
        require(digest(live) == baseline, "Interrupted upgrade damaged original")
        print("进程中断后恢复通过", at, flush=True)
    imported = cli("--import-legacy", str(source))
    require(all(version(live / n) == VERSION for n in INDEXES), "Schema mismatch")
    actual = rows(live)
    mismatches = [k for k in expected if expected[k] != actual.get(k)]
    require(not mismatches, f"Changed records {mismatches}")
    for name in ("config.json", "knowledge.lance"):
        require(digest(source / name) == digest(live / name), f"{name} mismatch")
    print("迁移后", inventory(live, True), "逐行摘要一致", len(expected), flush=True)
    require(cli("--upgrade-only")["status"] == "current", "Repeated migration")
    restored = cli("--restore-upgrade", imported["backup"])
    require(digest(live) == baseline, "Rollback mismatch")
    cli("--restore-upgrade", restored["backup"])
    require(rows(live) == actual, "Reverse restoration failed")
    require(digest(source) == legacy, "Changed source")
    print("回退、反向恢复、源副本校验通过")
    # One extra cold start covers the media folder without multiplying it for every fault.
    assets = BACKEND / "data/news_assets"
    if assets.is_dir():
        shutil.copytree(assets, source / "news_assets")
    fresh = lab / "empty/backend/data"
    os.environ.update(TABKEEP_DATA_DIR=str(fresh), TABKEEP_APP_LOCAL_DATA_DIR=str(fresh.parent.parent))
    first = cli("--upgrade-only")
    require("knowledge.db" in first["imported"] and rows(fresh) == actual, "Fresh import failed")
    if assets.is_dir():
        require(digest(source / "news_assets") == digest(fresh / "news_assets"), "Media mismatch")
        print("首次启动自动导入及资讯附件校验通过", sum(p.is_file() for p in assets.rglob("*")))


if __name__ == "__main__":
    base = ROOT / ".tmp/upgrade-lab"
    base.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=base) as scratch:
        accept(Path(scratch))
