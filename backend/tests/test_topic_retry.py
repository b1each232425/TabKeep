"""话题搜索状态和手工补采回归，不读取真实平台。"""
import asyncio
import unittest
from typing import Any
from unittest.mock import AsyncMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from main import app
from routers import news
from services import storage
from services.news import topic_search, video_comment_jobs
from services.news.video_comment_jobs import VideoCommentCollectionError, VideoCommentJobManager
from tests.helpers import IsolatedBackendState


class TopicRetryTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.manager = VideoCommentJobManager()
        self.addAsyncCleanup(self.manager.close)
        interval = patch.object(video_comment_jobs, "MIN_VIDEO_INTERVAL_SECONDS", 0)
        interval.start()
        self.addCleanup(interval.stop)

    async def test_retry_preserves_other_platforms_and_completed_comments(self) -> None:
        items = [
            {"provider": "tieba", "key": "ok", "url": "https://tieba.baidu.com/p/12"},
            {"provider": "tieba", "key": "retry", "url": "https://tieba.baidu.com/p/13?old=1"},
            {"provider": "zhihu", "key": "other"},
        ]

        async def first(provider: str, video: dict[str, Any]) -> list[dict[str, Any]]:
            if video["key"] == "ok":
                return [{"key": "a", "content": "成功"}]
            if provider == "zhihu":
                raise VideoCommentCollectionError("login_required", "需要登录")
            raise VideoCommentCollectionError("failed", "部分可用", partial_comments=[{"key": "b", "content": "保留"}])

        task_id = await self.manager.create(items, first)
        assert task_id
        await self.manager._running[task_id]
        second = AsyncMock(return_value=[{"key": "c", "content": "补充"}])
        with self.assertRaises(ValueError):
            await self.manager.retry(task_id, "weibo", second)
        for _ in range(2):
            self.assertTrue(await self.manager.retry(task_id, "tieba", second))
        await self.manager._running[task_id]
        second.assert_awaited_once()
        self.assertEqual(second.await_args.args[1]["url"], "https://tieba.baidu.com/p/13")
        result = self.manager.get(task_id)
        assert result
        self.assertEqual([row["state"] for row in result["items"]], ["completed", "completed", "login_required"])
        self.assertEqual([c["content"] for c in result["items"][1]["comments"]], ["保留", "补充"])
        self.assertEqual(result["items"][0]["comments"][0]["content"], "成功")
        self.manager._jobs[task_id]["expiresMonotonic"] = 0
        self.assertFalse(await self.manager.retry(task_id, "tieba", second))
        self.assertTrue(self.manager.is_expired(task_id))

    async def test_login_wall_is_not_mislabelled_as_rate_limit(self) -> None:
        first = AsyncMock(side_effect=VideoCommentCollectionError("login_required", "请登录", True))
        task_id = await self.manager.create([{"provider": "zhihu", "key": str(i)} for i in range(3)], first)
        assert task_id
        await self.manager._running[task_id]
        first.assert_awaited_once()
        result = self.manager.get(task_id)
        assert result
        self.assertTrue(all(item["state"] == "login_required" for item in result["items"]))

    async def test_pending_page_scope_expiry_and_retry(self) -> None:
        video = {"provider": "douyin", "key": "first", "url": "https://www.douyin.com/video/42"}
        bad_links = [
            None, "https://www.douyin.com/note/42", "https://www.douyin.com.evil.test/video/42",
            "https://www.douyin.com/video/42?query=x", "https://www.douyin.com/video/１２３",
            "http://www.douyin.com/video/42", "https://www.douyin.com/video/4/more",
        ]
        self.assertIsNone(await self.manager.reserve_douyin_page(
            [{**video, "url": url} for url in bad_links], "paired", "request",
        ))
        with patch.object(video_comment_jobs, "MAX_RETAINED_TASKS", 1):
            old = await self.manager.reserve_douyin_page([video], "paired", "one")
            task_id = await self.manager.reserve_douyin_page([video], "paired", "two")
            assert old and task_id
            self.assertTrue(self.manager.is_expired(old))
            self.assertFalse(self.manager._running)
            self.manager._pending_pages[task_id]["expiresMonotonic"] = 0
            self.assertFalse(await self.manager.retry(task_id, "douyin", AsyncMock(), keys=["first"], client="paired"))
            self.assertTrue(self.manager.is_expired(task_id))
            self.assertFalse(self.manager._pending_pages)

        task_id = await self.manager.reserve_douyin_page([video], "paired", "three")
        assert task_id
        collect = AsyncMock(side_effect=VideoCommentCollectionError("limited", "请完成验证", True))
        self.assertTrue(await self.manager.retry(task_id, "douyin", collect, keys=["first"], client="paired"))
        await self.manager._running[task_id]
        self.assertTrue(await self.manager.retry(task_id, "douyin", collect, keys=["first"], client="paired"))
        self.assertFalse(self.manager._running)
        collect.assert_awaited_once()
        with self.assertRaises(ValueError):
            await self.manager.retry(task_id, "douyin", collect, client="another")
        again = AsyncMock(return_value=[{"key": "c", "content": "成功"}])
        self.assertTrue(await self.manager.retry(task_id, "douyin", again, client="paired"))
        await self.manager._running[task_id]
        again.assert_awaited_once()
        self.assertEqual(self.manager.get(task_id)["state"], "completed")

    async def test_page_comment_checks_current_binding_before_each_video(self) -> None:
        with (
            patch.object(topic_search, "_douyin_comment_client", return_value="new"),
            patch.object(topic_search.topic_extension, "comments") as collect,
        ):
            with self.assertRaises(VideoCommentCollectionError) as raised:
                await topic_search.collect_topic_comments("douyin", {"boundClient": "old"})
            self.assertTrue(raised.exception.stop_provider)
            collect.assert_not_awaited()

    async def test_douyin_verification_stops_remaining_page_requests(self) -> None:
        videos = [
            {"provider": "douyin", "key": str(i), "url": f"https://www.douyin.com/video/{i}"}
            for i in range(41, 44)
        ]
        task_id = await self.manager.reserve_douyin_page(videos, "paired", "one")
        assert task_id

        async def restricted(*args: Any, **kwargs: Any) -> dict[str, str]:
            await asyncio.sleep(0)
            return {"state": "verify", "failure": "restricted"}

        with (
            patch.object(topic_search, "_douyin_comment_client", return_value="paired"),
            patch.object(topic_search.topic_extension, "request", side_effect=restricted) as send,
        ):
            await self.manager.retry(task_id, "douyin", topic_search.collect_topic_comments,
                                     keys=[v["key"] for v in videos], client="paired")
            await self.manager._running[task_id]
            send.assert_awaited_once_with("paired", "douyin", "comments", videoId="41")
            self.assertEqual([item["state"] for item in self.manager.get(task_id)["items"]], ["limited"] * 3)

    def test_public_search_outcomes(self) -> None:
        for raw, expected in [
            ({"http_status": 403}, "limited"), ({"http_status": 429}, "limited"),
            ({"error_code": "RISK_0"}, "limited"), ({"http_status": 401}, "login_required"),
            ({"error_type": "TimeoutError"}, "timeout"), ({"http_status": 500}, "error"),
        ]:
            with self.subTest(raw=raw):
                result = topic_search.ProviderResult([], "error", **raw)
                self.assertEqual(topic_search._search_outcome(result), expected)


class TopicRetryRouteTests(unittest.TestCase):
    def test_page_read_requires_explicit_video_keys_and_original_binding(self) -> None:
        state = IsolatedBackendState("topic-retry-douyin-page")
        state.setup()
        self.addCleanup(state.teardown)
        storage._state["apiToken"] = "topic-test"
        token = {"X-TabKeep-Token": "topic-test"}
        sessions = topic_search.TopicSearchBrowser()
        sessions._save_login("douyin", "paired")
        storage.set_news_search_preference("douyin", True)
        body = {"query": "blg", "providers": ["douyin"], "douyinExistingPage": True, "timeRange": "7d"}
        result = {"state": "unknown", "items": [
            {"title": "甲", "url": "https://www.douyin.com/video/42/", "time": "2秒前"},
            {"title": "乙", "url": "https://www.douyin.com/video/43", "time": "前天"},
            {"title": "图文", "url": "https://www.douyin.com/note/42", "time": "昨天"},
            {"title": "无链接", "visibleCard": True, "time": "刚刚"},
        ]}
        isolated = FastAPI()
        isolated.include_router(news.router)
        jobs = VideoCommentJobManager()
        with (
            patch.object(topic_search, "video_comment_jobs", jobs),
            patch.object(topic_search, "browser_sessions", sessions),
            patch.object(topic_search.topic_extension, "request", return_value=result) as send,
            TestClient(isolated) as client,
        ):
            response = client.post("/news/topic-search", headers=token, json=body)
            self.assertEqual(response.status_code, 200)
            data = response.json()
            task_id = data["douyinPageCommentTaskId"]
            self.assertTrue(task_id)
            self.assertIsNone(data["commentTaskId"])
            keys = {row["title"]: row["key"] for row in data["items"]}
            self.assertEqual(len(keys), 4)
            send.assert_awaited_once_with("paired", "douyin", "searchExisting", query="blg", page=1)
            send.reset_mock()
            endpoint = f"/news/topic-search/comments/{task_id}"
            url = endpoint + "/retry?provider=douyin"
            selection = {"keys": [keys["甲"]]}
            self.assertEqual(client.post(url, json=selection).status_code, 401)
            for invalid in (None, {}, {"url": "https://example.org"}, {"keys": ["unknown"]},
                            {"keys": [keys["甲"], keys["图文"]]}, {"keys": [keys["无链接"]]}):
                self.assertEqual(client.post(url, headers=token, json=invalid).status_code, 400)
            self.assertEqual(client.post(url, headers=token, json={"keys": ["x"] * 21}).status_code, 422)
            storage.set_news_search_preference("douyin", False)
            self.assertEqual(client.post(url, headers=token, json=selection).status_code, 400)
            storage.set_news_search_preference("douyin", True)
            sessions._save_login("douyin", "other")
            self.assertEqual(client.post(url, headers=token, json=selection).status_code, 400)
            send.assert_not_awaited()
            self.assertFalse(jobs._running)
            sessions._save_login("douyin", "paired")
            send.return_value = {"state": "connected", "comments": [
                {"id": str(i), "content": "评论"} for i in range(15)
            ]}
            for _ in range(2):
                started = client.post(url, headers=token, json=selection)
                self.assertEqual(started.status_code, 200)
                self.assertEqual(started.headers["cache-control"], "no-store")
            snapshot = client.get(endpoint, headers=token).json()
            self.assertNotIn("paired", str(snapshot))
            self.assertEqual(snapshot["state"], "completed")
            self.assertEqual([v["key"] for v in snapshot["items"]], selection["keys"])
            self.assertEqual(len(snapshot["items"][0]["comments"]), 10)
            send.assert_awaited_once_with("paired", "douyin", "comments", videoId="42")

    def test_route_requires_session_and_checks_job_scope(self) -> None:
        state = IsolatedBackendState("topic-retry-route")
        state.setup()
        self.addCleanup(state.teardown)
        storage._state["apiToken"] = "topic-test"
        url = "/news/topic-search/comments/task/retry?provider=tieba"
        token = {"X-TabKeep-Token": "topic-test"}
        job = {"taskId": "task", "state": "queued", "createdAt": "start", "expiresAt": "end"}
        with patch.object(topic_search, "video_comment_jobs", autospec=True) as manager, TestClient(app) as client:
            manager.retry = AsyncMock(return_value=True)
            manager.get.return_value = job
            self.assertEqual(client.post(url).status_code, 401)
            manager.retry.assert_not_awaited()
            response = client.post(url, headers=token, json={"url": "https://example.org"})
            manager.retry.assert_awaited_once_with("task", "tieba", topic_search.collect_topic_comments)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.headers["cache-control"], "no-store")
            manager.get.return_value = None
            manager.is_expired.return_value = True
            self.assertEqual(client.post(url, headers=token).status_code, 410)
            manager.is_expired.return_value = False
            self.assertEqual(client.post(url, headers=token).status_code, 404)
            manager.retry.side_effect = ValueError("平台不匹配")
            self.assertEqual(client.post(url, headers=token).status_code, 400)
