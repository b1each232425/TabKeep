"""话题搜索的数据安全、分页和部分失败测试。"""

import asyncio
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from services import storage
from services.news import db, topic_search
from main import app
from tests.helpers import IsolatedBackendState


class TopicSearchTests(unittest.TestCase):
    def setUp(self) -> None:
        self.workspace = IsolatedBackendState(f"topic-search-{self._testMethodName}")
        self.workspace.setup()
        db.init_db()

    def tearDown(self) -> None:
        self.workspace.teardown()

    def seed_item(self, item_id: str, title: str, content: str, url: str, published_at: str) -> None:
        source_id = "topic-search-source"
        if db.get_source(source_id) is None:
            db.create_source(source_id, "https://example.test/feed", "测试来源", published_at)
        db.complete_fetch(
            source_id,
            None,
            None,
            None,
            published_at,
            [{
                "id": item_id,
                "dedupe_key": item_id,
                "title": title,
                "url": url,
                "content": content,
                "image_url": None,
                "image_asset": None,
                "author": "测试作者",
                "published_at": published_at,
            }],
        )

    def test_local_search_matches_title_and_body_and_escapes_wildcards(self) -> None:
        self.seed_item(
            "item-1",
            "TabKeep 话题搜索",
            "本地正文包含推荐算法",
            "https://example.test/post/1",
            "2026-10-29T08:00:00Z",
        )
        self.seed_item(
            "item-2",
            "完全不同",
            "包含 100% 的数据",
            "https://example.test/post/2",
            "2026-10-29T09:00:00Z",
        )

        rows, total = db.search_items("推荐算法", None, 20, 0)
        self.assertEqual(total, 1)
        self.assertEqual(rows[0]["id"], "item-1")

        storage._state.update(apiToken="local-search-test")
        response = TestClient(app).post("/news/local-search", json={"q": "推荐算法"},
                                        headers={"X-TabKeep-Token": "local-search-test"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual([item["url"] for item in response.json()], ["https://example.test/post/1"])

        rows, total = db.search_items("100%", None, 20, 0)
        self.assertEqual(total, 1)
        self.assertEqual(rows[0]["id"], "item-2")

    def test_topic_search_deduplicates_urls_and_keeps_provider_failures_isolated(self) -> None:
        self.seed_item(
            "local-1",
            "兴趣 推荐相关资讯",
            "本地摘要包含兴趣 推荐",
            "https://example.test/shared?utm_source=reader",
            "2026-10-29T08:00:00Z",
        )

        async def anonymous_result(provider: str, _query: str, _page: int, request_id: str | None = None) -> topic_search.ProviderResult:
            if provider == "tieba":
                return topic_search.ProviderResult(
                    [{
                        "providerId": "tieba-1",
                        "title": "贴吧重复结果",
                        "author": None,
                        "publishedAt": "2026-10-29T09:00:00Z",
                        "content": "公开搜索摘要",
                        "imageUrl": None,
                        "url": "https://example.test/shared?utm_medium=web",
                    }],
                    "success",
                )
            if provider == "zhihu":
                return topic_search.ProviderResult([], "timeout", "知乎超时")
            return topic_search.ProviderResult([], "empty", "没有结果")

        with patch("services.news.topic_search._anonymous_search", new=AsyncMock(side_effect=anonymous_result)):
            result = asyncio.run(topic_search.search_topics(
                "  兴趣   推荐 ",
                ["local", "tieba", "zhihu", "weibo", "xiaoheihe"],
                "all",
                None,
            ))

        self.assertEqual(result["query"], "兴趣 推荐")
        self.assertEqual(len(result["items"]), 1)
        self.assertEqual(result["items"][0]["provider"], "local")
        states = {state["provider"]: state for state in result["states"]}
        self.assertEqual(states["tieba"]["state"], "success")
        self.assertEqual(states["zhihu"]["state"], "timeout")
        self.assertEqual(states["xiaoheihe"]["state"], "empty")
        self.assertEqual(states["weibo"]["state"], "empty")

    def test_auth_search_preference_defaults_off_and_is_persisted_separately(self) -> None:
        self.assertEqual(storage.get_news_search_preferences(), dict.fromkeys(("tieba", "zhihu", "weibo", "douyin", "bilibili", "kuaishou"), False))
        preferences = storage.set_news_search_preference("zhihu", True)
        self.assertTrue(preferences["zhihu"])
        self.assertFalse(preferences["weibo"])
        self.assertTrue(storage.CONFIG_FILE.is_file())

    def test_saved_login_reused_for_72_hours_across_restart(self) -> None:
        sessions = topic_search.TopicSearchBrowser()
        for provider in topic_search.AUTH_PROVIDERS:
            with self.subTest(provider=provider):
                now = topic_search.datetime.now(topic_search.timezone.utc)
                with patch.object(topic_search, "_now_iso", return_value=(now - topic_search.timedelta(hours=71)).isoformat()):
                    sessions._save_login(provider, "edge1")
                restarted = topic_search.TopicSearchBrowser()
                with patch.object(topic_search.topic_extension, "online", return_value=True):
                    self.assertTrue(asyncio.run(restarted.check_login(provider))["connected"])
                self.assertIsNone(restarted._playwright)
                with patch.object(topic_search, "_now_iso", return_value=(now - topic_search.timedelta(hours=72)).isoformat()):
                    sessions._save_login(provider, "edge1")
                state = asyncio.run(restarted.check_login(provider))
                self.assertFalse(state["connected"])
                self.assertEqual(state["state"], "unverified")
                restarted._remember_verified(provider)
                self.assertTrue(topic_search.TopicSearchBrowser().status(provider)["connected"])
                self.assertIsNone(restarted._playwright)

    def test_qr_login_requires_working_local_browser_before_scanning(self) -> None:
        for provider in ("tieba", "weibo"):
            with self.subTest(provider=provider):
                sessions = topic_search.TopicSearchBrowser()
                sessions._save_login(provider)
                with (
                    patch.object(sessions, "_profile_page", side_effect=NotImplementedError()),
                    patch.object(topic_search.qr_auth, "start") as start_qr,
                ):
                    with self.assertRaisesRegex(RuntimeError, "重启 TabKeep 后端"):
                        asyncio.run(sessions.start_login(provider))
                    start_qr.assert_not_called()
                    status = asyncio.run(sessions.check_login(provider, reconnect=True))
                self.assertEqual(status["state"], "unavailable")
                self.assertIn("重启 TabKeep 后端", status["message"])
                self.assertTrue(sessions._has_saved_login(provider))

    def test_recheck_distinguishes_offline_from_signed_out(self) -> None:
        provider = "zhihu"
        sessions = topic_search.TopicSearchBrowser()
        sessions._save_login(provider)
        storage.set_news_search_preference(provider, True)
        with patch.object(topic_search.topic_extension, "request", side_effect=RuntimeError("offline")):
            result = asyncio.run(sessions.check_login(provider, reconnect=True))
        self.assertEqual(result["state"], "unavailable")
        self.assertFalse(result["connected"])
        self.assertTrue(sessions._has_saved_login(provider))
        with patch.object(topic_search.topic_extension, "request", side_effect=[
            {"state": "connected"}, {"state": "signedOut"},
        ]):
            sessions._save_login(provider, "edge1")
            self.assertTrue(asyncio.run(sessions.check_login(provider, reconnect=True))["connected"])
            self.assertEqual(asyncio.run(sessions.check_login(provider, reconnect=True))["state"], "login_required")
        self.assertFalse(sessions._has_saved_login(provider))
        self.assertTrue(storage.get_news_search_preferences()[provider])
        self.assertEqual(asyncio.run(sessions.disconnect(provider))["state"], "disconnected")
        self.assertFalse(storage.get_news_search_preferences()[provider])

    def test_video_session_is_limited_to_requested_platform(self) -> None:
        rows = topic_search.topic_extension.items("bilibili", {"items": [
            {"title": "测试", "url": "https://www.bilibili.com/video/BV123"},
            {"title": "错误平台", "url": "https://www.douyin.com/video/123"},
            {"title": "假域名", "url": "https://www.bilibili.com.example.org/video/BV123"},
        ]})
        self.assertEqual([row["providerId"] for row in rows], ["BV123"])

    def test_extension_cancel_does_not_connect(self) -> None:
        sessions = topic_search.TopicSearchBrowser()
        with (
            patch.object(topic_search.topic_extension, "select_client", return_value="edge1"),
            patch.object(topic_search.topic_extension, "request", return_value={"state":"pending", "tabId":42}) as send,
        ):
            asyncio.run(sessions.start_login("zhihu", "edge"))
            asyncio.run(sessions.cancel_login("zhihu"))
            self.assertFalse(asyncio.run(sessions.complete_login("zhihu"))["connected"])
            send.assert_awaited_once_with("edge1", "zhihu", "start")

    def test_user_id_alone_or_expired_cookie_cannot_confirm_login(self) -> None:
        sessions = topic_search.TopicSearchBrowser()
        for provider, name in [("bilibili", "DedeUserID"), ("kuaishou", "userId"), ("weibo", "SSOLoginState")]:
            with self.subTest(provider=provider):
                context = AsyncMock()
                domain = topic_search._LOGIN_COOKIE_DOMAINS[provider][0]
                primary = next(iter(topic_search._LOGIN_COOKIE_NAMES[provider]))
                context.cookies.return_value = [
                    {"name": name, "domain": domain, "value": "fixture"},
                    {"name": primary, "domain": domain, "value": "fixture", "expires": 1},
                ]
                with self.assertRaises(topic_search._LoginExpired):
                    asyncio.run(sessions._checked_cookies(provider, context))

    def test_expired_video_logins_only_allow_anonymous_fallback_outside_douyin(self) -> None:
        sessions = topic_search.TopicSearchBrowser()
        for provider in topic_search.VIDEO_PROVIDERS:
            sessions._save_login(provider)
            storage.set_news_search_preference(provider, True)
        with (
            patch.object(topic_search, "browser_sessions", sessions),
            patch.object(topic_search.topic_extension, "request", return_value={"state": "signedOut"}),
            patch.object(topic_search, "_anonymous_search", side_effect=lambda *args: topic_search.ProviderResult([], "empty")),
        ):
            response = asyncio.run(topic_search.search_topics("测试", sorted(topic_search.VIDEO_PROVIDERS), "all", None))
        for state in response["states"]:
            if state["provider"] in topic_search.VIDEO_PROVIDERS:
                self.assertEqual(state["state"], "login_required" if state["provider"] == "douyin" else "auth_expired_fallback")
                self.assertFalse(state["connected"])
                self.assertFalse(state["useAuthenticated"])
                self.assertEqual(sessions.status(state["provider"])["state"], "login_required")

    def test_browser_failure_preserves_anonymous_success_and_saved_login(self) -> None:
        sessions = topic_search.TopicSearchBrowser()
        sessions._save_login("zhihu")
        storage.set_news_search_preference("zhihu", True)
        fallback = topic_search.ProviderResult([{"providerId": "1", "title": "测试"}], "success")
        with (
            patch.object(topic_search, "browser_sessions", sessions),
            patch.object(sessions, "authenticated_page", side_effect=RuntimeError("offline")),
            patch.object(topic_search, "_anonymous_search", return_value=fallback),
        ):
            response = asyncio.run(topic_search.search_topics("测试", ["zhihu"], "all", None))
        state = response["states"][0]
        self.assertEqual(state["state"], "success")
        self.assertEqual(len(response["items"]), 1)
        self.assertFalse(state["useAuthenticated"])
        self.assertFalse(state["connected"])
        self.assertEqual(sessions.status("zhihu")["state"], "unavailable")
        self.assertTrue(sessions._has_saved_login("zhihu"))

    def test_video_search_keeps_query_parameters_only_for_navigation(self):
        from urllib.parse import parse_qs, urlsplit
        from services.news.video_topic_search import _search_target, _safe_search_url

        for provider, params in (
            ("bilibili", {"keyword": ["BLG & 比赛"], "page": ["2"]}),
            ("kuaishou", {"searchKey": ["BLG & 比赛"]}),
            ("douyin", {"type": ["video"]}),
        ):
            url = _search_target(provider, "BLG & 比赛", 2)
            self.assertEqual(parse_qs(urlsplit(url).query), params)
            self.assertNotIn("?", _safe_search_url(provider, url))

    def test_bilibili_public_preview_ranks_root_comments_and_logs_scan_count(self):
        from services.news import video_topic_search as video

        page = AsyncMock()
        page.url = "https://www.bilibili.com/video/BV11fG1zXEAh"
        page.goto.return_value = SimpleNamespace(status=200)
        context = AsyncMock()
        context.new_page.return_value = page
        replies = [{"rpid": i + 1, "content": {"message": str(i)}, "like": i} for i in range(13)]
        replies[0]["replies"] = [{"rpid": 99, "like": 1000, "content": {"message": "nested"}}]
        with (
            patch.object(video, "_page_body", return_value=""),
            patch.object(video, "_bilibili_api_json", side_effect=[
                (200, {"data": {"aid": 123}}), (200, {"data": {"replies": replies}}),
            ]),
            patch.object(video, "log_topic_search_diagnostic") as log,
        ):
            rows = asyncio.run(video.collect_video_comments("bilibili", {"url": page.url}, context))
            self.assertEqual([row["likeCount"] for row in rows], list(range(12, 2, -1)))
            self.assertEqual(log.call_args.kwargs["scanned_comment_count"], 13)

    def test_legacy_bilibili_extension_discards_navigation_and_uses_public_results(self):
        sessions = topic_search.TopicSearchBrowser()
        sessions._save_login("bilibili", "edge1")
        legacy = {"state": "connected", "items": [
            {"title": "高级弹幕", "url": "https://www.bilibili.com/video/BV1Xx411c7cH/"},
        ]}
        public = topic_search.ProviderResult([{"title": "BLG"}], "success", "")
        with (
            patch.object(topic_search, "browser_sessions", sessions),
            patch.object(topic_search.topic_extension, "request", return_value=legacy),
            patch.object(topic_search, "_anonymous_search", return_value=public) as search,
        ):
            result = asyncio.run(topic_search._search_provider("bilibili", "blg", 1, True))
            search.assert_awaited_once_with("bilibili", "blg", 1, None)
            self.assertEqual(result.items, [{"title": "BLG"}])
            self.assertFalse(result.use_authenticated)
            self.assertIn("扩展尚未更新", result.message)
            self.assertTrue(sessions._has_saved_login("bilibili"))

    def test_relogin_rechecks_new_session_before_account_search(self) -> None:
        sessions = topic_search.TopicSearchBrowser()
        storage.set_news_search_preference("bilibili", True)
        asyncio.run(sessions.expire("bilibili"))
        with (
            patch.object(topic_search, "browser_sessions", sessions),
            patch.object(topic_search.topic_extension, "select_client", return_value="edge1"),
            patch.object(topic_search.topic_extension, "request", side_effect=[
                {"state":"pending", "tabId":42}, {"state":"connected"},
                {"state":"connected", "videoCardsVersion":1, "items":[{"url":"https://www.bilibili.com/video/BV123", "title":"测试"}]},
            ]) as send,
        ):
            self.assertEqual(asyncio.run(sessions.start_login("bilibili", "edge"))["state"], "connecting")
            self.assertTrue(asyncio.run(sessions.complete_login("bilibili"))["connected"])
            result = asyncio.run(topic_search._search_provider("bilibili", "测试", 1, True))
            self.assertTrue(result.use_authenticated)
            self.assertEqual(result.items[0]["providerId"], "BV123")
            send.assert_awaited_with("edge1", "bilibili", "searchExisting", query="测试", page=1)
            self.assertIsNone(sessions._playwright)

    def test_douyin_reconnect_keeps_bound_extension_with_multiple_clients(self) -> None:
        sessions = topic_search.TopicSearchBrowser()
        sessions._save_login("douyin", "edge2")
        clients = [{"browser": "edge", "id": "edge1"}, {"browser": "edge", "id": "edge2"}]
        with (
            patch("routers.tab_groups.clients", return_value=clients),
            patch.object(topic_search.topic_extension, "request", return_value={"state": "pending", "tabId": 42}) as send,
        ):
            asyncio.run(sessions.start_login("douyin", "edge"))
            send.assert_awaited_once_with("edge2", "douyin", "start")

    def test_douyin_reconnect_never_switches_to_another_client(self) -> None:
        sessions = topic_search.TopicSearchBrowser()
        sessions._save_login("douyin", "edge2")
        for bound in ([], [{"browser": "chrome", "id": "edge2"}]):
            with (
                self.subTest(bound=bound),
                patch("routers.tab_groups.clients", return_value=[{"browser": "edge", "id": "edge1"}, *bound]),
                patch.object(topic_search.topic_extension, "request") as send,
            ):
                with self.assertRaisesRegex(RuntimeError, "原先连接"):
                    asyncio.run(sessions.start_login("douyin", "edge"))
                send.assert_not_awaited()
                self.assertEqual(sessions._extension_client("douyin"), "edge2")

    def test_unbound_login_requires_unambiguous_client(self) -> None:
        clients = [{"browser": "chrome", "id": "chrome1"}, {"browser": "edge", "id": "edge1"}]
        with patch("routers.tab_groups.clients", return_value=clients):
            self.assertEqual(asyncio.run(topic_search.topic_extension.select_client("edge")), "edge1")
            clients.append({"browser": "edge", "id": "edge2"})
            with self.assertRaisesRegex(RuntimeError, "多个浏览器连接"):
                asyncio.run(topic_search.topic_extension.select_client("edge"))

    def test_douyin_reconnect_after_verification(self) -> None:
        sessions = topic_search.TopicSearchBrowser()
        sessions._save_login("douyin")
        with (
            patch.object(topic_search.topic_extension, "select_client", return_value="edge1"),
            patch.object(topic_search.topic_extension, "request", side_effect=[
                {"state":"pending", "tabId":42}, {"state":"verify"}, {"state":"connected"},
            ]),
        ):
            asyncio.run(sessions.start_login("douyin", "edge"))
            client, tab, started = sessions._pending_tabs["douyin"]
            sessions._pending_tabs["douyin"] = (client, tab, started - 200)
            pending = asyncio.run(sessions.complete_login("douyin"))
            self.assertEqual(pending["state"], "connecting")
            self.assertIn("安全验证", pending["message"])
            self.assertTrue(asyncio.run(sessions.complete_login("douyin"))["connected"])

    def test_bilibili_timeout_records_interrupted_stage(self) -> None:
        video = topic_search.video_topic_search

        async def interrupt() -> None:
            task = asyncio.create_task(video.timed_search_step("bilibili", "12345678", "navigation", asyncio.sleep(60)))
            await asyncio.sleep(0)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task

        with patch.object(video, "log_topic_search_diagnostic") as log:
            asyncio.run(interrupt())
            self.assertEqual(log.call_args.kwargs["stage"], "navigation")
            self.assertEqual(log.call_args.kwargs["state"], "cancelled")

    def test_bilibili_text_search_keeps_scripts_and_restricts_navigation(self) -> None:
        async def check() -> None:
            page = MagicMock()
            page.route = AsyncMock()
            await topic_search.video_topic_search._install_platform_navigation_guard(page, "bilibili", text_only=True)
            guard = page.route.await_args.args[1]
            for kind in ("image", "media", "font", "script", "xhr", "document"):
                route = MagicMock(abort=AsyncMock(), continue_=AsyncMock())
                route.request.resource_type = kind
                route.request.is_navigation_request.return_value = kind == "document"
                route.request.frame = page.main_frame
                route.request.url = "https://example.invalid/"
                await guard(route)
                self.assertEqual(route.continue_.await_count, int(kind in {"script", "xhr"}))
                self.assertEqual(route.abort.await_count, int(kind not in {"script", "xhr"}))

        asyncio.run(check())

    def test_bilibili_comment_diagnostics_and_limit(self) -> None:
        from services.news.video_comment_jobs import VideoCommentJobManager

        async def check() -> None:
            jobs = VideoCommentJobManager()
            items = [dict(provider="bilibili", key=f"key{i}", title="测试",
                          url=f"https://www.bilibili.com/video/BV{i:010d}") for i in range(15)]
            try:
                task = await jobs.create(items, AsyncMock(return_value=[]))
                self.assertEqual(len(jobs.get(task)["items"]), 10)
            finally:
                await jobs.close()

        asyncio.run(check())
        for fields, expected in [
            ({"httpStatus": 429, "endpoint": "reply"}, "http_status=429"),
            ({"httpStatus": 200, "endpoint": "view", "code": -352}, "platform_code=-352"),
            ({"code": -412}, "endpoint=legacy"),
        ]:
            from services.news import topic_search_diagnostics as logs
            with patch.object(topic_search.topic_extension, "request", return_value={
                **fields, "state": "verify", "message": "private",
            }), patch.object(logs, "_write_line") as write:
                with self.assertRaises(topic_search.VideoCommentCollectionError) as caught:
                    asyncio.run(topic_search.topic_extension.comments("edge", "bilibili", {"url": "private/BV1"}))
                error = caught.exception
                logs.log_topic_search_diagnostic("video_comment_task", error_code=error.error_code, **error.diagnostics)
                line = write.call_args.args[0]
                self.assertIn(expected, line)
                self.assertNotIn("private", line)

    def test_zhihu_comment_task_uses_connected_search_account(self):
        sessions = topic_search.TopicSearchBrowser()
        sessions._save_login("zhihu", "edge1")
        storage.set_news_search_preference("zhihu", True)
        url = "https://www.zhihu.com/question/123/answer/456"
        result = topic_search.ProviderResult([dict(title="测试", url=url, providerId="456")],
                                            "success", use_authenticated=True)
        async def run():
            from services.news.video_comment_jobs import VideoCommentJobManager
            jobs = VideoCommentJobManager()
            try:
                with patch.object(topic_search, "video_comment_jobs", jobs):
                    response = await topic_search.search_topics("测试", ["zhihu"], "all", None)
                    for _ in range(40):
                        task = jobs.get(response["commentTaskId"])
                        if task["state"] not in ("queued", "running"):
                            break
                        await asyncio.sleep(.02)
                    self.assertEqual(task["items"][0]["comments"][0]["content"], "评论")
            finally:
                await jobs.close()
        with (
            patch.object(topic_search, "browser_sessions", sessions),
            patch.object(topic_search, "_search_provider", return_value=result),
            patch.object(topic_search.topic_extension, "request", return_value={
                "state":"connected", "comments":[{"id":"123", "content":"评论"}]}) as call,
        ):
            asyncio.run(run())
            call.assert_awaited_once_with("edge1", "zhihu", "comments", videoId="answers_456")

    def test_tieba_thread_replies(self):
        from types import SimpleNamespace
        from services.news.tieba import _thread_replies
        nested = SimpleNamespace(pid=42, text="楼中楼")
        posts = [SimpleNamespace(pid=i, floor=i, text=str(i), comments=[nested] if i==2 else [])
                 for i in range(1, 20)]
        rows = _thread_replies(posts, 123, 10)
        self.assertEqual(len(rows), 10)
        self.assertNotIn("1", [row["content"] for row in rows])
        self.assertIn("楼中楼", [row["content"] for row in rows])

    def test_bilibili_limited_comments_pause_between_searches(self) -> None:
        sessions = topic_search.TopicSearchBrowser()
        sessions._save_login("bilibili", "edge1")
        storage.set_news_search_preference("bilibili", True)
        limited = topic_search.VideoCommentCollectionError("limited", "平台限制", True)
        with (
            patch.object(topic_search, "browser_sessions", sessions),
            patch.object(topic_search, "_search_provider", return_value=topic_search.ProviderResult([], "success", use_authenticated=True)),
            patch.object(topic_search.video_comment_jobs, "create", new_callable=AsyncMock) as create,
            patch.object(topic_search.topic_extension, "comments", side_effect=limited) as comments,
        ):
            for _ in range(2):
                asyncio.run(topic_search.search_topics("测试", ["bilibili"], "all", None))
                with self.assertRaises(topic_search.VideoCommentCollectionError):
                    asyncio.run(create.await_args.args[1]("bilibili", {}))
            comments.assert_awaited_once()

    def test_search_without_open_tab_uses_public_results(self) -> None:
        sessions = topic_search.TopicSearchBrowser()
        sessions._save_login("bilibili")
        with (
            patch.object(topic_search, "browser_sessions", sessions),
            patch.object(topic_search.topic_extension, "request", return_value={"state": "closed"}) as send,
            patch.object(topic_search, "_anonymous_search", return_value=topic_search.ProviderResult([], "empty")) as public,
        ):
            result = asyncio.run(topic_search._search_provider("bilibili", "测试", 1, True))
            send.assert_awaited_once()
            self.assertEqual(send.await_args.args[2], "searchExisting")
            public.assert_awaited_once()
            self.assertFalse(result.use_authenticated)
            self.assertTrue(sessions._has_saved_login("bilibili"))

    def test_douyin_permission_retry_keeps_binding_and_restores_search(self) -> None:
        sessions = topic_search.TopicSearchBrowser()
        sessions._save_login("douyin", "edge1")
        with (
            patch.object(topic_search, "browser_sessions", sessions),
            patch.object(storage, "get_news_search_preferences", return_value={"douyin": True}),
            patch.object(topic_search.topic_extension, "request") as send,
            patch.object(topic_search, "_anonymous_search") as anonymous,
            patch.object(topic_search.video_comment_jobs, "create", return_value=None),
        ):
            send.return_value = {"state": "unknown", "failure": "permission"}
            first = asyncio.run(topic_search.search_topics("blg", ["douyin"], "7d", None))
            state = next(row for row in first["states"] if row["provider"] == "douyin")
            self.assertIn("允许访问抖音", state["message"])
            self.assertFalse(state["connected"])
            self.assertEqual(sessions._extension_client("douyin"), "edge1")
            self.assertEqual(sessions.status("douyin")["state"], "unavailable")
            video = {"url": "https://www.douyin.com/video/123"}
            with self.assertRaisesRegex(topic_search.VideoCommentCollectionError, "允许访问抖音"):
                asyncio.run(topic_search.topic_extension.comments("edge1", "douyin", video))
            send.return_value = {"state": "connected", "items": [
                {**video, "title": "blg", "time": topic_search._now_iso()},
                {"url": "https://www.douyin.com/video/124", "title": "old", "time": "2020-01-01T00:00:00Z"},
            ]}
            result = asyncio.run(topic_search.search_topics("blg", ["douyin"], "7d", None))
            self.assertEqual([row["url"] for row in result["items"]], [video["url"]])
            self.assertTrue(sessions._is_connected("douyin"))
            anonymous.assert_not_awaited()

    def test_douyin_existing_page_only_reads_matching_tab(self) -> None:
        sessions = topic_search.TopicSearchBrowser()
        sessions._save_login("douyin", "edge2")
        storage.set_news_search_preference("douyin", True)
        storage._state["apiToken"] = "topic-search-test"
        headers = {"X-TabKeep-Token": "topic-search-test"}
        query = {"query": "blg", "providers": ["douyin"], "douyinExistingPage": True, "timeRange": "7d"}
        video = {"title": "比赛", "url": "https://www.douyin.com/video/42", "time": "· 3天前"}
        visible = {"title": "解说", "author": "玩家", "visibleCard": True, "time": "昨天"}
        rows = [video, {**video, "url": video["url"] + "/"}, visible, visible, {**visible, "author": "选手"},
                {"title": "图文", "url": "https://www.douyin.com/note/2", "time": "刚刚"},
                {**visible, "url": "https://example.org/video/123"},
                {**visible, "title": "需要过滤", "visibleCard": False}, None]
        with (
            patch.object(topic_search, "browser_sessions", sessions),
            patch.object(sessions, "_remember_verified") as verify,
            patch.object(topic_search, "_search_provider") as search,
            patch.object(topic_search.video_comment_jobs, "create") as comments,
            patch.object(topic_search.topic_extension, "request",
                         return_value={"state": "unknown", "items": rows, "hasMore": True}) as send,
        ):
            client = TestClient(app)
            for invalid in ({"providers": ["douyin", "local"]}, {"cursor": "bad"}):
                self.assertEqual(client.post("/news/topic-search", headers=headers, json={**query, **invalid}).status_code, 400)
            response = client.post("/news/topic-search", headers=headers, json=query)
            self.assertEqual(response.status_code, 200)
            data = response.json()
            send.assert_awaited_once_with("edge2", "douyin", "searchExisting", query="blg", page=1)
            self.assertEqual(len(data["items"]), 4)
            self.assertEqual({i["author"] for i in data["items"] if i["url"] is None}, {"玩家", "选手"})
            self.assertIn("4 条", data["states"][0]["message"])
            self.assertIsNone(data["nextCursor"])
            self.assertIsNone(data["commentTaskId"])
            search.assert_not_awaited()
            comments.assert_not_awaited()
            verify.assert_not_called()

    def test_douyin_existing_page_requires_opt_in_and_filters_uncertain_dates(self) -> None:
        sessions = topic_search.TopicSearchBrowser()
        read = topic_search.search_topics
        with (
            patch.object(topic_search, "browser_sessions", sessions),
            patch.object(topic_search.topic_extension, "request") as send,
            patch.object(topic_search.video_comment_jobs, "create") as comments,
        ):
            for enabled, client in [(True, ""), (False, "edge2")]:
                storage.set_news_search_preference("douyin", enabled)
                sessions._save_login("douyin", client)
                result = asyncio.run(read("blg", ["douyin"], "7d", None, douyin_existing_page=True))
                self.assertEqual(result["states"][0]["state"], "login_required")
            send.assert_not_awaited()
            storage.set_news_search_preference("douyin", True)
            send.return_value = {"state": "connected", "items": [
                {"title": "未知", "visibleCard": True},
                {"title": "旧", "url": "https://www.douyin.com/video/123", "time": "2001-01-01"},
            ]}
            limited = asyncio.run(read("blg", ["douyin"], "7d", None, douyin_existing_page=True))
            self.assertFalse(limited["items"])
            self.assertIn("不限时间", limited["states"][0]["message"])
            full = asyncio.run(read("blg", ["douyin"], "all", None, douyin_existing_page=True))
            self.assertEqual(len(full["items"]), 2)
            self.assertEqual(topic_search._published_datetime(topic_search._normalize_page_time("12-23"))
                             .astimezone(topic_search.timezone(topic_search.timedelta(hours=8))).strftime("%m-%d"), "12-23")
            comments.assert_not_awaited()

    def test_douyin_existing_page_rejects_challenges_and_keeps_login(self) -> None:
        sessions = topic_search.TopicSearchBrowser()
        sessions._save_login("douyin", "edge2")
        storage.set_news_search_preference("douyin", True)
        with (
            patch.object(topic_search, "browser_sessions", sessions),
            patch.object(topic_search.topic_extension, "request") as send,
            patch.object(sessions, "expire") as expire,
            patch.object(topic_search, "_anonymous_search") as anonymous,
        ):
            for state, failure, retry in [
                ("verify", "verification", False), ("signedOut", None, False),
                ("unknown", "permission", False), ("closed", None, True),
            ]:
                send.return_value = {"state": state, "failure": failure, "message": "private",
                                     "items": [{"title": "private", "visibleCard": True}]}
                result = asyncio.run(topic_search.search_topics("blg", ["douyin"], "all", None, douyin_existing_page=True))
                self.assertFalse(result["items"])
                self.assertNotIn("private", result["states"][0]["message"])
                self.assertEqual(result["states"][0]["canReadExistingPage"], retry)
            self.assertEqual(send.await_count, 4)
            expire.assert_not_awaited()
            anonymous.assert_not_awaited()

    def test_douyin_manual_import_is_offered_only_on_eligible_failures(self) -> None:
        sessions = topic_search.TopicSearchBrowser()
        sessions._save_login("douyin", "edge2")
        storage.set_news_search_preference("douyin", True)
        with (
            patch.object(topic_search, "browser_sessions", sessions),
            patch.object(topic_search, "_search_provider") as search,
            patch.object(topic_search.video_comment_jobs, "create", return_value=None),
        ):
            for code in ["RESTRICTED", "RESTRICTED_0", "NETWORK", "EMPTY_BODY_12",
                         "VERIFICATION", "LOGIN", "PERMISSION", "RATE_LIMIT_429", "RISK"]:
                search.return_value = topic_search.ProviderResult([], "error", error_code=code)
                result = asyncio.run(topic_search.search_topics("blg", ["douyin"], "7d", None))
                self.assertEqual(result["states"][0]["canReadExistingPage"],
                                 code in {"RESTRICTED", "RESTRICTED_0", "NETWORK", "EMPTY_BODY_12"})

    def test_douyin_video_paging(self) -> None:
        sessions = topic_search.TopicSearchBrowser()
        sessions._save_login("douyin", "edge1")
        with (
            patch.object(topic_search, "browser_sessions", sessions),
            patch.object(storage, "get_news_search_preferences", return_value={"douyin": True}),
            patch.object(topic_search.topic_extension, "request") as send,
            patch.object(topic_search.video_comment_jobs, "create", return_value=None),
        ):
            rows = [{"title": "blg", "url": "https://www.douyin.com/video/" + str(i),
                     "time": topic_search._now_iso()} for i in [123, 456]]
            send.return_value = {"state": "connected", "hasMore": True, "searchId": "page_1", "items": rows[:1]}
            first = asyncio.run(topic_search.search_topics("blg", ["douyin"], "7d", None))
            send.assert_awaited_once_with("edge1", "douyin", "searchBackground", query="blg", page=1, timeRange="7d")
            self.assertTrue(first["nextCursor"])
            send.return_value = {"state": "connected", "hasMore": False, "items": rows}
            second = asyncio.run(topic_search.search_topics("blg", ["douyin"], "7d", first["nextCursor"]))
            self.assertEqual(send.await_args.kwargs["searchId"], "page_1")
            self.assertEqual([r["url"] for r in second["items"]], [rows[1]["url"]])
            self.assertIsNone(second["nextCursor"])
            self.assertEqual(topic_search._douyin_search_id("bad&query"), "")
            send.return_value = {"state": "unknown", "failure": "check_login", "code": 8}
            result = asyncio.run(topic_search._search_provider("douyin", "blg", 1, True))
            self.assertEqual(result.error_code, "CHECK_LOGIN_8")
            self.assertTrue(sessions._has_saved_login("douyin"))

    def test_douyin_account_search_background_only(self) -> None:
        sessions = topic_search.TopicSearchBrowser()
        sessions._save_login("douyin", "edge1")
        with (
            patch.object(topic_search, "browser_sessions", sessions),
            patch.object(topic_search.topic_extension, "request") as send,
            patch.object(topic_search, "_anonymous_search") as public,
        ):
            self.assertEqual(asyncio.run(topic_search._search_provider("douyin", "blg", 1, False)).state,
                             "login_required")
            send.assert_not_called()
            send.return_value = {"state": "connected", "hasMore": True, "items": [
                {"title":"blg","url":"https://www.douyin.com/video/123"}]}
            result = asyncio.run(topic_search._search_provider("douyin", "blg", 1, True))
            send.assert_awaited_once_with("edge1", "douyin", "searchBackground", query="blg", page=1)
            self.assertEqual(result.items[0]["title"], "blg")
            self.assertTrue(result.use_authenticated and result.has_more)
            for response, state in [
                ({"state":"connected","items":[]}, "empty"),
                ({"state":"unknown","failure":"empty_body"}, "error"),
                ({"state":"unknown","failure":"redirect"}, "error"),
                ({"state":"unknown","failure":"permission"}, "error"),
                ({"state":"unknown","failure":"body_read","httpStatus":200}, "error"),
                ({"state":"unknown","failure":"timeout"}, "timeout"),
                ({"state":"unknown","failure":"extension_timeout"}, "timeout"),
                ({"state":"verify","failure":"risk","httpStatus":200,"code":0}, "error"),
                ({"state":"verify","httpStatus":429}, "error"),
                ({"state":"verify","failure":"verification"}, "error"),
                ({"state":"closed"}, "error"), ({"state":"signedOut"}, "login_required"),
            ]:
                send.return_value = response
                result = asyncio.run(topic_search._search_provider("douyin", "blg", 1, True))
                self.assertEqual(result.state, state)
                if response.get("failure") in {"redirect", "permission", "body_read"}:
                    self.assertEqual(result.error_code, response["failure"].upper())
                    self.assertTrue(sessions._has_saved_login("douyin"))
                if response["state"] == "verify":
                    self.assertTrue(sessions._has_saved_login("douyin"))
                    self.assertEqual(result.error_code, {"risk":"RISK_0", "verification":"VERIFICATION",
                                                        None:"RATE_LIMIT"}[response.get("failure")])
            public.assert_not_called()

    def test_platform_restriction_does_not_expire_login_or_retry_anonymously(self) -> None:
        sessions = topic_search.TopicSearchBrowser()
        sessions._save_login("douyin")
        with (
            patch.object(topic_search, "browser_sessions", sessions),
            patch.object(topic_search.topic_extension, "request", return_value={"state":"verify"}),
            patch.object(topic_search, "_anonymous_search") as anonymous,
        ):
            result = asyncio.run(topic_search._search_provider("douyin", "测试", 1, True))
        self.assertEqual(result.state, "error")
        self.assertTrue(sessions._has_saved_login("douyin"))
        anonymous.assert_not_called()

    def test_explicit_recheck_requires_news_access_and_does_not_cache(self) -> None:
        storage._state["apiToken"] = "topic-search-test-token"
        path = "/news/topic-search/auth/weibo/check"
        with TestClient(app) as client:
            self.assertEqual(client.post(path).status_code, 401)
            response = client.post(path, headers={"X-TabKeep-Token": "topic-search-test-token"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(response.json()["state"], "disconnected")

    def test_unselected_authentication_never_opens_the_saved_browser_profile(self) -> None:
        anonymous = topic_search.ProviderResult([], "empty", "匿名搜索无结果")
        with (
            patch.object(topic_search.browser_sessions, "_is_connected", return_value=True),
            patch.object(topic_search, "_anonymous_search", new=AsyncMock(return_value=anonymous)) as anonymous_search,
            patch.object(topic_search.browser_sessions, "authenticated_page", new=AsyncMock()) as authenticated_page,
        ):
            result = asyncio.run(topic_search._search_provider("zhihu", "主题", 1, False))

        self.assertEqual(result.state, "empty")
        self.assertTrue(result.connected)
        anonymous_search.assert_awaited_once_with("zhihu", "主题", 1, None)
        authenticated_page.assert_not_awaited()

    def test_topic_search_api_requires_news_auth_and_marks_response_no_store(self) -> None:
        storage._state["apiToken"] = "topic-search-test-token"
        result = {
            "requestId": "a1b2c3d4",
            "query": "独立游戏",
            "items": [],
            "states": [{
                "provider": "local",
                "title": "本地资讯",
                "state": "empty",
                "message": "本地资讯中没有匹配结果。",
                "connected": False,
                "useAuthenticated": False,
            }],
            "nextCursor": None,
        }
        with patch("services.news.topic_search.search_topics", new=AsyncMock(return_value=result)):
            with TestClient(app) as client:
                denied = client.post("/news/topic-search", json={"query": "独立游戏", "providers": ["local"]})
                allowed = client.post(
                    "/news/topic-search",
                    headers={"X-TabKeep-Token": "topic-search-test-token"},
                    json={"query": "独立游戏", "providers": ["local"]},
                )
                defaults = client.get("/news/topic-search/preferences", headers={"X-TabKeep-Token": "topic-search-test-token"})
                enabled = client.post(
                    "/news/topic-search/preferences",
                    headers={"X-TabKeep-Token": "topic-search-test-token"},
                    json={"provider": "zhihu", "useAuthenticated": True},
                )
                account = client.get(
                    "/news/topic-search/auth/zhihu",
                    headers={"X-TabKeep-Token": "topic-search-test-token"},
                )

        self.assertEqual(denied.status_code, 401)
        self.assertEqual(allowed.status_code, 200, allowed.text)
        self.assertEqual(allowed.headers["cache-control"], "no-store")
        self.assertEqual(allowed.json()["query"], "独立游戏")
        self.assertEqual(allowed.json()["requestId"], "a1b2c3d4")
        self.assertFalse(defaults.json()["zhihu"])
        self.assertFalse(defaults.json()["weibo"])
        self.assertTrue(enabled.json()["preferences"]["zhihu"])
        self.assertFalse(account.json()["connected"])
        self.assertTrue(account.json()["useAuthenticated"])
        self.assertNotIn("cookie", " ".join(account.json().keys()).lower())

    def test_provider_diagnostics_include_stage_but_never_search_content(self) -> None:
        query = "private-query-that-must-not-be-logged"
        provider_result = topic_search.ProviderResult(
            [],
            "error",
            diagnostic_stage="http_response",
            http_status=403,
        )
        with (
            patch.object(topic_search, "_search_provider", new=AsyncMock(return_value=provider_result)),
            patch.object(topic_search.logger, "info") as log_info,
        ):
            result = asyncio.run(topic_search.search_topics(query, ["zhihu"], "all", None))

        self.assertRegex(result["requestId"], r"^[a-f0-9]{8}$")
        rendered_log_args = " ".join(
            str(value)
            for call in log_info.call_args_list
            for value in (*call.args, *call.kwargs.values())
        )
        self.assertIn(result["requestId"], rendered_log_args)
        self.assertIn("http_response", rendered_log_args)
        self.assertIn("403", rendered_log_args)
        self.assertNotIn(query, rendered_log_args)
        log_path = storage.DATA_DIR / "logs" / "topic-search.log"
        self.assertTrue(log_path.is_file())
        persisted_log = log_path.read_text(encoding="utf-8")
        self.assertIn(f"request_id={result['requestId']}", persisted_log)
        self.assertIn("provider=zhihu", persisted_log)
        self.assertIn("http_status=403", persisted_log)
        self.assertNotIn(query, persisted_log)

    def test_error_code_is_sanitized_and_browser_initialization_is_serialized(self) -> None:
        error = RuntimeError("Page.goto: net::ERR_NETWORK_ACCESS_DENIED at https://example.test/?q=private")
        self.assertEqual(topic_search._safe_error_code(error), "ERR_NETWORK_ACCESS_DENIED")
        self.assertNotIn("private", topic_search._safe_error_code(error))

        class FakeBrowser:
            def is_connected(self) -> bool:
                return True

        browser = FakeBrowser()
        launch = AsyncMock(return_value=browser)
        playwright = SimpleNamespace(chromium=SimpleNamespace(launch=launch))
        start = AsyncMock(return_value=playwright)
        factory = MagicMock(return_value=SimpleNamespace(start=start))
        manager = topic_search.TopicSearchBrowser()
        with patch.object(topic_search, "async_playwright", factory):
            async def resolve_browsers():
                return await asyncio.gather(*(manager._ensure_browser() for _ in range(3)))

            results = asyncio.run(resolve_browsers())

        self.assertTrue(all(result is browser for result in results))
        start.assert_awaited_once()
        launch.assert_awaited_once_with(channel="msedge", headless=True)

    def test_idle_browser_preserves_active_search_and_login(self) -> None:
        async def check() -> None:
            manager = topic_search.TopicSearchBrowser()
            driver, browser, login = AsyncMock(), AsyncMock(), AsyncMock()
            manager._playwright = driver
            manager._browser = browser
            manager._authenticated_contexts["test"] = login
            with manager.anonymous_use():
                with manager.anonymous_use():
                    await manager._release_idle(0)
                self.assertIsNone(manager._idle_task)
                browser.close.assert_not_awaited()
            pending = manager._idle_task
            with manager.anonymous_use():
                await asyncio.sleep(0)
                self.assertTrue(pending.cancelled())
            manager._idle_task.cancel()
            await manager._release_idle(0)
            browser.close.assert_awaited_once()
            driver.stop.assert_not_awaited()
            login.close.assert_not_awaited()
            manager._authenticated_contexts.clear()
            await manager._release_idle(0)
            driver.stop.assert_awaited_once()

        asyncio.run(check())

    def test_month_local_pages(self) -> None:
        rows = [{"id": str(i), "title": "topic", "url": f"https://example.org/{i}"} for i in range(705)]
        rows[1]["url"] = rows[0]["url"]
        def search(query: str, after: str, limit: int, offset: int) -> tuple[list[dict], int]:
            self.assertTrue(after)
            self.assertEqual(limit, 100)
            return rows[offset:offset + limit], len(rows)

        with patch.object(topic_search.db, "search_items", side_effect=search):
            cursor = None
            for size in [99, 100, 100, 100, 100, 100, 100, 5]:
                page = asyncio.run(topic_search.search_topics("topic", ["local"], "30d", cursor))
                self.assertEqual(page["localTotal"], 705)
                self.assertEqual(len(page["items"]), size)
                cursor = page["nextCursor"]
                self.assertLessEqual(len(cursor or ""), 24000)
            self.assertIsNone(cursor)

    def test_cursor_rejects_other_query_and_retains_seen_keys(self) -> None:
        digest = topic_search._query_hash("python", ["local", "tieba"], "7d")
        cursor = topic_search._SearchCursor(digest, {"local": 0, "tieba": 2, "weibo": 0}, 20, ["url:https://example.test/a"])
        encoded = topic_search._encode_cursor(cursor)
        decoded = topic_search._decode_cursor(encoded, digest)
        self.assertEqual(decoded.pages["tieba"], 2)
        self.assertEqual(decoded.pages["local"], 0)
        self.assertEqual(decoded.pages["weibo"], 0)
        self.assertEqual(decoded.local_offset, 20)
        self.assertEqual(decoded.seen_keys, ["url:https://example.test/a"])
        with self.assertRaises(ValueError):
            topic_search._decode_cursor(encoded, "different-query-hash")

    def test_public_result_time_labels_are_normalized(self) -> None:
        absolute = topic_search._normalize_page_time("2026-10-28 13:45")
        relative = topic_search._normalize_page_time("5 分钟前")
        self.assertEqual(absolute, "2026-10-28T05:45:00Z")
        self.assertIsNotNone(topic_search._published_datetime(relative))
        self.assertIsNone(topic_search._normalize_page_time("未知时间"))

    def test_load_more_advances_tieba_and_does_not_repeat_exhausted_providers(self) -> None:
        calls: list[tuple[str, int]] = []

        async def page_result(provider: str, _query: str, page: int, request_id: str | None = None) -> topic_search.ProviderResult:
            calls.append((provider, page))
            if provider == "tieba" and page == 1:
                items = [{
                    "providerId": f"tieba-{index}",
                    "title": f"话题结果 {index}",
                    "author": None,
                    "publishedAt": f"2026-10-29T09:{index:02d}:00Z",
                    "content": "摘要",
                    "imageUrl": None,
                    "url": f"https://tieba.baidu.com/p/{index + 1}",
                } for index in range(20)]
                return topic_search.ProviderResult(items, "success", has_more=True)
            return topic_search.ProviderResult([], "empty", "没有更多结果。")

        with patch("services.news.topic_search._anonymous_search", new=AsyncMock(side_effect=page_result)):
            first_page = asyncio.run(topic_search.search_topics("topic", ["tieba", "weibo"], "all", None))
            self.assertIsNotNone(first_page["nextCursor"])
            calls.clear()
            second_page = asyncio.run(topic_search.search_topics(
                "topic", ["tieba", "weibo"], "all", first_page["nextCursor"],
            ))

        self.assertEqual(calls, [("tieba", 2)])
        self.assertIsNone(second_page["nextCursor"])


if __name__ == "__main__":
    unittest.main()
