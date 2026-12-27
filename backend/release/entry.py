"""Packaged server and offline data maintenance share this entry point."""
import argparse
import json
import os
import sqlite3
import sys
from multiprocessing import freeze_support
from pathlib import Path

from release.upgrade import Upgrade, exclusive, read_json


def main() -> None:
    parser = argparse.ArgumentParser()
    actions = parser.add_mutually_exclusive_group()
    actions.add_argument("--preview-upgrade", nargs="?", const="", metavar="DIR")
    actions.add_argument("--import-legacy", type=Path, help="用开发版替换冲突数据组，先备份正式版")
    actions.add_argument("--fill-missing", type=Path, help="仅导入正式版不存在的数据组")
    actions.add_argument("--restore-upgrade", metavar="ID")
    actions.add_argument("--list-backups", action="store_true")
    actions.add_argument("--upgrade-only", action="store_true")
    args = parser.parse_args()
    if "TABKEEP_DATA_DIR" in os.environ:
        target = Path(os.environ["TABKEEP_DATA_DIR"])
    else:
        target = Path(os.environ["LOCALAPPDATA"]) / "com.tabkeep.desktop" / "backend" / "data"
    if not target.is_absolute() or target.name != "data":
        parser.error("需要绝对路径，且目录名必须为 data")
    os.environ["TABKEEP_DATA_DIR"] = str(target)
    with exclusive(target.parent):
        # Recovery must work without importing the web app or loading AI runtimes.
        assets = Path(sys._MEIPASS) if getattr(sys, "frozen", False) else Path(__file__).resolve().parents[2] / "desktop"
        upgrade = Upgrade(target, read_json(assets / "package.json")["version"])
        upgrade.recover()
        marker = target.parent.parent / "legacy-backend-data-path.txt"
        registered = os.getenv("TABKEEP_LEGACY_DATA_DIR") or (
            marker.read_text(encoding="utf-8-sig").strip() if marker.exists() else "")
        if args.list_backups:
            result = {p.parent.name: read_json(p)["created"] for p in
                      upgrade.store.glob("*/backup.json") if (p.parent / "data").exists()}
        elif args.preview_upgrade is not None:
            source = args.preview_upgrade or registered
            if not source:
                parser.error("请选择开发版数据目录")
            result = upgrade.plan(Path(source))
        elif args.restore_upgrade:
            result = upgrade.run(restore=args.restore_upgrade)
        elif args.import_legacy:
            result = upgrade.run(args.import_legacy, prefer_source=True)
        elif args.fill_missing:
            result = upgrade.run(args.fill_missing)
        else:
            empty = not target.exists() or not any(target.iterdir())
            source = Path(registered) if registered and empty else None
            if registered and not empty and not (target / "data-version.json").exists():
                print("已保留正式版数据，可退出后运行 --preview-upgrade 查看开发版差异。", flush=True)
            result = upgrade.run(source)
        print(json.dumps(result, ensure_ascii=False), flush=True)
        if len(sys.argv) == 1:
            import uvicorn
            from main import app, backend_host, backend_port
            uvicorn.run(app, host=backend_host(), port=backend_port(), access_log=False)


if __name__ == "__main__":
    freeze_support()
    try:
        main()
    except (OSError, ValueError, RuntimeError, sqlite3.Error) as exc:
        print(f"本地数据检查失败 {exc}", file=sys.stderr, flush=True)
        raise SystemExit(72) from exc
