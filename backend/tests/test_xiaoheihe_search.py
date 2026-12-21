import asyncio
import unittest
from unittest.mock import AsyncMock, patch

from services.news import topic_search, xiaoheihe_search as xh
from services.news.video_comment_jobs import VideoCommentCollectionError, VideoCommentJobManager


class XiaoheiheSearchTests(unittest.TestCase):
    def test_search_only_keeps_posts_and_builds_first_party_links(self):
        post = {"type": "link", "info": {
            "linkid": 199521811, "title": "<em>BLG</em> 比赛", "description": "比赛摘要",
            "share_url": "https://example.invalid", "topics": [{"name": "英雄联盟"}],
            "user": {"username": "测试作者"}, "comment_num": 753, "up": 0, "create_at": 1797337629,
        }}
        rows = xh.posts({"items": [{"type": "space"}, post, post, {"type": "link", "info": {"linkid": "../"}}]})
        self.assertEqual(len(rows), 1)
        row = rows[0]
        self.assertEqual(row["title"], "BLG 比赛")
        self.assertEqual(row["url"], xh.ORIGIN + "/app/bbs/link/199521811")
        self.assertEqual(row["author"], "测试作者")
        self.assertEqual(row["topicName"], "英雄联盟")
        self.assertEqual(row["commentCount"], 753)
        self.assertEqual(row["publishedAt"], "2026-12-15T12:27:09Z")

    def test_rank_only_root_comments(self):
        replies = [{"comment": [{"commentid": i, "text": str(i), "up": i},
                                {"commentid": 99, "text": "楼中楼", "up": 900}]} for i in range(1, 14)]
        replies += [replies[-1], {"id": 90, "text": "回复", "parent_id": 13, "up": 901}]
        rows = xh.top_comments({"comments": replies})
        self.assertEqual([row["likeCount"] for row in rows], list(range(13, 3, -1)))
        self.assertEqual(xh.top_comments({"comments": []}), [])
        with self.assertRaises(xh.PublicPageError):
            xh.top_comments({"comments": [{"unexpected": True}]})

    def test_pagination_deduplicates_and_remembers_finished_providers(self):
        async def run():
            def post(key):
                return {"providerId": str(key), "title": "测试", "url": f"{xh.ORIGIN}/app/bbs/link/{key}"}
            with (
                patch.object(topic_search.storage, "get_news_search_preferences", return_value={}),
                patch.object(topic_search.browser_sessions, "_ensure_browser", return_value=AsyncMock()),
                patch.object(topic_search.video_comment_jobs, "create", return_value=None),
                patch.object(xh, "search", side_effect=[([post(1)], True), ([post(1), post(2)], False)]) as search,
            ):
                first = await topic_search.search_topics("blg", ["xiaoheihe"], "all", None)
                second = await topic_search.search_topics("blg", ["xiaoheihe"], "all", first["nextCursor"])
                self.assertEqual(search.await_args.args[-1], 2)
                self.assertEqual([x["providerId"] for x in second["items"]], ["2"])
                self.assertIsNone(second["nextCursor"])
        asyncio.run(run())

    def test_challenge_pauses_collection(self):
        async def run():
            with self.assertRaises(xh.PublicPageError) as err:
                xh._result({"status": "show_captcha"})
            manager = VideoCommentJobManager()
            collect = AsyncMock(side_effect=VideoCommentCollectionError(err.exception.state, str(err.exception), True))
            try:
                items = [{"provider": "xiaoheihe", "key": f"key:{i}", "title": "帖子",
                          "url": f"{xh.ORIGIN}/app/bbs/link/{i}"} for i in range(3)]
                task = await manager.create(items, collect)
                await manager._running[task]
                self.assertEqual(collect.await_count, 1)
                self.assertEqual([r["state"] for r in manager.get(task)["items"]], ["limited"] * 3)
            finally:
                await manager.close()
        asyncio.run(run())
