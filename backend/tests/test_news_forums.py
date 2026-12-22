import tempfile
import unittest
import httpx
from pathlib import Path
from unittest.mock import patch

from routers import news
from schemas.news import NewsSourceCreateRequest
from services import storage
from services.news import collector, db, forums


class ForumTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.enterContext(patch.object(storage, "DATA_DIR", Path(directory.name)))
        self.assertEqual(db.get_db_path().parent, Path(directory.name))
        db.init_db()

    def test_links(self) -> None:
        self.assertEqual(forums.subscription("https://www.coolapk.com/u/3177668?share=1"),
                         ("coolapk", "https://rsshub.app/coolapk/user/3177668/dynamic", "酷安 · 3177668"))
        self.assertIsNone(forums.subscription("https://coolapk.com.example.org/u/123"))
        with self.assertRaises(ValueError):
            forums.subscription("https://www.coolapk.com/feed/123")
        self.assertEqual(forums.subscription("https://steamcommunity.com/app/620/discussions/?l=english")[1],
                         "https://steamcommunity.com/app/620/discussions/0/")
        self.assertEqual(forums.subscription("https://nga.178.com/thread.php?stid=123&page=2")[1],
                         "https://bbs.nga.cn/thread.php?stid=123")
        self.assertIsNone(forums.subscription("https://store.steampowered.com/app/620/"))
        self.assertIsNone(forums.subscription("https://steamcommunity.com.example.org/app/620/discussions/"))
        for url in ("https://steamcommunity.com/app/620/discussions/1/123/", "https://bbs.nga.cn/read.php?tid=55"):
            with self.assertRaises(ValueError):
                forums.subscription(url)

    def test_restricted(self) -> None:
        with self.assertRaisesRegex(ValueError, "访客"):
            forums.parse("nga", "", "<title>未登录</title>".encode("gb18030"))
        with self.assertRaisesRegex(ValueError, "内容偏好"):
            forums.parse("steam_forum", "", b"THIS GAME CONTAINS CONTENT YOU HAVE ASKED NOT TO SEE")

    async def test_steam_browser_fallback(self) -> None:
        from routers import tab_groups

        url = "https://steamcommunity.com/app/1091500/discussions/0/"
        denied = dict(content=b"<title>Cyberpunk 2077 :: Steam Community</title>agegate",
                      not_modified=False, etag="gate", last_modified=None)
        with patch.object(collector, "_download_response", return_value=denied), \
                patch.object(tab_groups, "clients", return_value=[]) as clients, \
                patch.object(tab_groups, "tab_tool") as tool:
            source = (await news.create_source(NewsSourceCreateRequest(url=url))).source
            self.assertEqual(source.title, "Cyberpunk 2077")
            self.assertIn("扩展", source.lastError)
            tool.assert_not_called()
            clients.return_value = [{"id": "paired"}]
            tool.return_value = {"state": "verify"}
            self.assertIn("内容偏好", (await collector.refresh_source(source.id))["error"])
            tool.return_value = {"state": "ok", "title": "Steam 社区 :: 赛博朋克 2077", "items": [
                {"url": url+"123/", "title": "玩家讨论", "replies": "3"},
                {"url": "https://example.org/", "title": "无关页面"},
            ]}
            result = await collector.refresh_source(source.id)
            tool.assert_awaited_with("paired", {"action": "steam-forum", "url": url})
            self.assertEqual(result["newItems"], 1, result["error"])
            self.assertEqual(result["sourceTitle"], "赛博朋克 2077")
            self.assertEqual((await collector.refresh_source(source.id))["newItems"], 0)

    async def test_nga_fallback_and_recovery(self) -> None:
        nga = "https://bbs.nga.cn/thread.php?stid=489"
        hub = "https://rsshub.rssforever.com/nga/forum/489"
        self.assertEqual(forums.nga_feed_url("https://bbs.nga.cn/thread.php?fid=-7&page=2"),
                         "https://rsshub.rssforever.com/nga/forum/-7")
        calls = []
        replies = iter([403, b"<rss><channel><title>NGA</title><item><title>Post</title>"
                       b"<link>https://nga.178.com/read.php?tid=42</link></item></channel></rss>",
                       "<title>未登录</title>".encode("gb18030"), 503,
                       b'<table><tr class="topicrow"><td><a href="/read.php?tid=42">Post</a></td></tr></table>'])

        async def download(client, url, headers):
            calls.append(url)
            payload = next(replies)
            if isinstance(payload, int):
                httpx.Response(payload, request=httpx.Request("GET", url)).raise_for_status()
            return dict(content=payload, url=url, etag=None, last_modified=None, not_modified=False)

        with patch.object(collector, "_download_response", download):
            result = await news.create_source(NewsSourceCreateRequest(url=nga))
            self.assertEqual(result.newItems, 1, result.source.lastError)
            failed = await collector.refresh_source(result.source.id)
            self.assertIn("备用订阅源", failed["error"])
            recovered = await collector.refresh_source(result.source.id)
            self.assertIsNone(recovered["error"])
            self.assertEqual(recovered["newItems"], 0)
            self.assertEqual(calls, [nga, hub, nga, hub, nga])
            self.assertEqual(db.list_items(None, 10, 0, ["nga"])[1], 1)

    async def test_subscription_and_refresh(self) -> None:
        steam = "https://steamcommunity.com/app/620/discussions/1/"
        nga = "https://bbs.nga.cn/thread.php?fid=-7"
        rss = "https://example.org/nga/forum/489/1"
        coolapk = "https://example.org/hub/coolapk/user/123/dynamic"
        pages = {
            coolapk: b'<rss version="2.0"><channel><title>Coolapk</title><item><title>Post</title>'
                     b'<link>https://www.coolapk.com/feed/123</link></item></channel></rss>',
            steam + "?l=schinese": f"""<title>Portal 2 :: Steam 社区</title>
                <div class="forum_topic sticky"><a class="forum_topic_overlay" href="{steam}8/"></a>
                <div class="forum_topic_name">置顶</div></div>
                <div class="forum_topic"><a class="forum_topic_overlay" href="{steam}9/"></a>
                <div class="forum_topic_name">讨论</div><div class="forum_topic_op">玩家</div>
                <div class="forum_topic_reply_count">3</div>
                <div class="forum_topic_lastpost" data-timestamp="1797856949"></div></div>""".encode(),
            nga: """<title>板块</title><table><tr class="topicrow"><td>
                <a class="topic" href="/read.php?tid=42">新帖子</a>
                <a class="author">访客</a></td></tr></table>""".encode("gb18030"),
            rss: b'<rss version="2.0"><channel><title>NGA</title><item><title>Test</title>'
                 b'<link>https://bbs.nga.cn/read.php?tid=70</link></item></channel></rss>',
        }

        async def download(client: object, url: str, headers: dict[str, str]) -> dict[str, object]:
            return dict(content=pages[url], url=url, etag=None, last_modified=None, not_modified=False)

        with patch.object(collector, "_download_response", download), patch.object(collector, "_cache_source_icon"):
            for link, kind in [(steam, "steam_forum"), (nga, "nga"), (rss, "nga"), (coolapk, "coolapk")]:
                result = await news.create_source(NewsSourceCreateRequest(url=link))
                self.assertEqual(result.source.sourceType, kind)
                self.assertEqual(result.newItems, 1, result.source.lastError)
                pages[steam + "?l=schinese"] = pages[steam + "?l=schinese"].replace(b">3<", b">5<")
                again = await collector.refresh_source(result.source.id)
                self.assertIsNone(again["error"])
                self.assertEqual(again["newItems"], 0)
            rows, total = db.list_items(None, 10, 0, ["steam_forum"])
            self.assertEqual(total, 1)
            self.assertIn("5 条回复", rows[0]["content"])
            self.assertEqual(db.list_items(None, 10, 0, ["nga"])[1], 2)
            self.assertEqual(db.list_items(None, 10, 0, ["coolapk"])[1], 1)
            self.assertEqual(db.list_items(None, 10, 0, ["steam"])[1], 0)
            recommended = await news.list_items(None, ["nga", "steam_forum"], "recommended", None, 10, 0, None)
            self.assertTrue(recommended.items)
