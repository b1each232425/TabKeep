import unittest
from unittest.mock import AsyncMock, patch

from services.news import topic_search as ts, weibo_search as wb
from services.news.video_comment_jobs import VideoCommentCollectionError


class WeiboTests(unittest.IsolatedAsyncioTestCase):
    def test_access(self):
        self.assertEqual(wb.access_state("https://passport.weibo.com/", "登录 - 微博",
                                         "扫描二维码登录 验证码登录", 200), "login_required")
        self.assertEqual(wb.access_state("https://s.weibo.com/", "", "请完成安全验证", 200), "limited")
        self.assertEqual(wb.access_state("https://s.weibo.com/", "", "", 429), "limited")

    def test_labels(self):
        self.assertEqual(wb.published("2025年12月12日 13:20 来自网页"), "2025-12-12T05:20:00Z")
        self.assertEqual(wb.count_label("评论 1.2万"), "1.2万")
        self.assertIsNone(wb.count_label("评论"))

    def test_comments(self):
        rows = [{"id": i, "like_counts": i, "text": "<b>内容</b>"} for i in range(1, 15)]
        rows.extend([rows[-1], {"id": 15, "rootid": 1, "text": "回复", "like_counts": 99}])
        comments = wb.ranked_comments({"ok": 1, "data": rows})
        self.assertEqual([c["likeCount"] for c in comments], list(range(14, 4, -1)))
        self.assertEqual(comments[0]["content"], "内容")
        self.assertEqual(wb.ranked_comments({"data": []}), [])
        with self.assertRaises(VideoCommentCollectionError) as err:
            wb.ranked_comments({"ok": 0})
        self.assertTrue(err.exception.stop_provider)

    async def test_bad_link(self):
        context = AsyncMock()
        with self.assertRaises(VideoCommentCollectionError):
            await wb.comments(context, {"url": "https://weibo.com.example.org/123/Abcdef"})
        context.new_page.assert_not_called()

    async def test_restricted_account_keeps_login(self):
        sessions = ts.browser_sessions
        context = AsyncMock()
        with (
            patch.object(sessions, "_is_connected", return_value=True),
            patch.object(sessions, "authenticated_page", return_value=(context, None)),
            patch.object(sessions, "expire") as expire,
            patch.object(ts, "_anonymous_search") as fallback,
            patch.object(wb, "search", return_value=([], False, "limited")) as search,
        ):
            result = await ts._search_provider("weibo", "blg", 2, True)
            self.assertEqual(result.state, "error")
            self.assertIn("page=2", search.await_args.args[1])
            context.new_page.return_value.close.assert_awaited_once()
            expire.assert_not_called()
            fallback.assert_not_called()

    async def test_account_disabled(self):
        with (
            patch.object(ts.browser_sessions, "_is_connected", return_value=True),
            patch.object(ts.browser_sessions, "authenticated_page") as auth,
            patch.object(ts, "_anonymous_search", return_value=ts.ProviderResult([], "login_required")),
        ):
            result = await ts._search_provider("weibo", "blg", 1, False)
            self.assertFalse(result.use_authenticated)
            auth.assert_not_called()
