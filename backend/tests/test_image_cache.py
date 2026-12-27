"""使用独立目录验证缓存上限、阅读优先级及按需补图。"""
import asyncio
import hashlib
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx

from services import storage
from services.news import db, image_cache, images
from services.tab_groups import _connection


class ImageCacheTests(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.enterContext(patch.object(storage, "DATA_DIR", self.root))
        self.assets = self.root / "news_assets"
        self.assets.mkdir()
        db.init_db()
        with db.connect() as conn:
            conn.execute("INSERT INTO news_sources(id,url,title,created_at) VALUES('s','https://example.org','订阅','0')")

    def store(self, index: int) -> Path:
        url = f"https://example.org/{index}"
        path = self.assets / (hashlib.sha256(url.encode()).hexdigest() + ".png")
        path.write_bytes(b"12345678")
        os.utime(path, (index, index))
        with db.connect() as conn:
            conn.execute("""INSERT INTO news_items(id,source_id,dedupe_key,title,url,image_asset,image_url,fetched_at,first_seen_at)
                            VALUES(?,'s',?,'标题',?,?,?,'0','0')""", (str(index), str(index), url, path.name, url))
        return path

    def test_priority_and_recency(self) -> None:
        icon, favorite, pending, viewed, old, recent = [self.store(i) for i in range(1, 7)]
        with db.connect() as conn:
            conn.execute("UPDATE news_sources SET icon_asset=?", (icon.name,))
            conn.execute("CREATE TABLE news_shelf(kind,url)")
            conn.execute("INSERT INTO news_shelf VALUES('favorites','https://example.org/2')")
        with _connection() as conn:
            conn.execute("CREATE TABLE read_later(url,opened)")
            conn.execute("INSERT INTO read_later VALUES('https://example.org/3',NULL)")
        other = self.assets / "unrelated.jpg"
        other.write_bytes(b"abcd")
        self.assertEqual(images.accessed_asset(viewed.name), viewed)
        self.assertEqual(image_cache.prune(40, dry_run=True), 8)
        self.assertTrue(old.exists())
        self.assertEqual(image_cache.prune(40), 8)
        self.assertFalse(old.exists())
        self.assertTrue(recent.exists())
        self.assertEqual(image_cache.prune(24), 16)
        self.assertTrue(all(p.exists() for p in (icon, favorite, pending, other)))
        self.assertEqual(image_cache.prune(24), 0)

    def test_restore_from_matching_url_only(self) -> None:
        path = self.store(1)
        self.assertEqual(image_cache.prune(0), 8)
        png = b"\x89PNG\r\n\x1a\ncontent"
        transport = httpx.MockTransport(lambda _: httpx.Response(200, content=png))
        client = httpx.AsyncClient(transport=transport)
        with patch.object(images, "_is_public_url", AsyncMock(return_value=True)), \
                patch.object(httpx, "AsyncClient", return_value=client) as factory:
            self.assertIsNone(asyncio.run(images.restore_asset("../invalid")))
            self.assertIsNone(asyncio.run(images.restore_asset("0"*64 + ".png")))
            factory.assert_not_called()
            self.assertEqual(asyncio.run(images.restore_asset(path.name)), path)
        self.assertEqual(path.read_bytes(), png)
