"""对资讯缩略图执行有容量上限的本地清理。"""
import os
import sqlite3
import time
from contextlib import closing
from threading import Lock

from services import storage
from services.news import db, images

LIMIT = 300 * 1024 * 1024
_guard = Lock()
_last_scan = 0.0


def _priority() -> tuple[set[str], set[str]]:
    later = storage.DATA_DIR / "tab_groups.sqlite3"
    saved: set[str] = set()
    if later.is_file():
        with closing(sqlite3.connect(later.resolve().as_uri() + "?mode=ro", uri=True)) as conn:
            if conn.execute("SELECT 1 FROM sqlite_master WHERE name='read_later'").fetchone():
                saved.update(row[0] for row in conn.execute("SELECT url FROM read_later WHERE opened IS NULL"))
    with db.connect() as conn:
        if conn.execute("SELECT 1 FROM sqlite_master WHERE name='news_shelf'").fetchone():
            saved.update(row[0] for row in conn.execute("SELECT url FROM news_shelf WHERE kind='favorites'"))
        icons = {row[0] for row in conn.execute("SELECT icon_asset FROM news_sources WHERE icon_asset IS NOT NULL")}
        pinned = {asset for url, asset in conn.execute("SELECT url, image_asset FROM news_items WHERE image_asset IS NOT NULL")
                  if url in saved} if saved else set()
    return icons, pinned


def prune(limit: int = LIMIT, *, dry_run: bool = False) -> int:
    """仅处理本应用的缓存文件。先清理普通旧图，再处理收藏图，保留订阅源图标。"""
    root = images._asset_directory()
    if not root.is_dir() or root.is_symlink() or root.resolve().parent != storage.DATA_DIR.resolve():
        return 0
    entries = []
    total = 0
    with os.scandir(root) as files:
        for entry in files:
            if not images._ASSET_NAME.fullmatch(entry.name) or not entry.is_file(follow_symlinks=False):
                continue
            try:
                stat = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            entries.append((stat.st_mtime_ns, entry.name, stat.st_size))
            total += stat.st_size
    if total <= limit:
        return 0
    icons, pinned = _priority()
    entries.sort(key=lambda item: (item[1] in pinned, item[0]))
    removed = 0
    for stamp, name, size in entries:
        if total - removed <= limit:
            break
        if name in icons:
            continue
        path = root / name
        try:
            if not dry_run:
                if path.is_symlink() or path.stat().st_mtime_ns != stamp:
                    continue
                path.unlink()
            removed += size
        except OSError:
            continue
    return removed


def maintain() -> None:
    """在独立线程中定期执行，避免每次读取图片时遍历目录。"""
    global _last_scan
    with _guard:
        now = time.monotonic()
        if _last_scan and now - _last_scan < 600:
            return
        prune()
        _last_scan = now
