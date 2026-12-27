"""已打开的抖音视频评论只读路径，不调用真实扩展或平台接口。"""
import unittest
from typing import Any
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import news
from services import storage
from services.news import topic_search
from tests.helpers import IsolatedBackendState


class DouyinPageCommentsTests(unittest.TestCase):
    path = "/news/topic-search/douyin-page-comments"
    headers = {"X-TabKeep-Token": "page-comments-test"}
    video_id = "7000000000000000123"

    def setUp(self) -> None:
        state = IsolatedBackendState("douyin-read-visible-comments")
        state.setup()
        self.addCleanup(state.teardown)
        storage._state["apiToken"] = self.headers["X-TabKeep-Token"]
        storage.set_news_search_preference("douyin", True)
        self.sessions = topic_search.TopicSearchBrowser()
        self.sessions._save_login("douyin", "paired")
        self.enterContext(patch.object(topic_search, "browser_sessions", self.sessions))
        self.send = self.enterContext(patch("routers.tab_groups.tab_tool"))
        self.jobs = self.enterContext(patch.object(topic_search, "video_comment_jobs", autospec=True))
        self.collect = self.enterContext(patch.object(topic_search.topic_extension, "comments"))
        self.search = self.enterContext(patch.object(topic_search, "search_topics"))
        application = FastAPI()
        application.include_router(news.router)
        self.client = self.enterContext(TestClient(application))

    def tearDown(self) -> None:
        self.assertFalse(self.jobs.mock_calls)
        self.collect.assert_not_called()
        self.search.assert_not_called()

    def read(self, result: Any) -> dict[str, Any]:
        self.send.reset_mock()
        self.send.return_value = result
        response = self.client.post(self.path, headers=self.headers, json={"query": " blg   决赛 "})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.send.assert_awaited_once_with("paired", {
            "action": "topic", "provider": "douyin", "mode": "commentsExisting", "query": "blg 决赛",
        })
        return response.json()

    def test_only_whitelisted_query_and_connected_account(self) -> None:
        self.assertEqual(self.client.post(self.path, json={"query": "blg"}).status_code, 401)
        for body in ({"query": " "}, {"query": "a" * 161}, {"query": "x", "videoId": "42"},
                     {"query": "x", "url": "https://example.org"}, {"query": "x", "tabId": 7}):
            self.assertEqual(self.client.post(self.path, headers=self.headers, json=body).status_code, 422)
        for client, enabled in (("paired", False), ("", True)):
            self.sessions._save_login("douyin", client)
            storage.set_news_search_preference("douyin", enabled)
            result = self.client.post(self.path, headers=self.headers, json={"query": "blg"}).json()
            self.assertEqual(result["state"], "login_required")
        self.send.assert_not_called()

    def test_read_deduplicates_current_video_and_preserves_search_key(self) -> None:
        valid = {"content": " 好   视频 ", "author": "A", "time": "3分钟前", "likeCount": 1}
        payload = {
            "state": "connected", "source": "search", "videoId": self.video_id, "author": "作者",
            "url": "https://example.org", "comments": [
                None, {"content": {}}, {"content": " "}, valid, {**valid, "likeCount": 3},
                {**valid, "author": "B", "likeCount": True}, {"content": "另一条", "time": "9" * 60 + "天前"},
                *({"content": str(i)} for i in range(25)),
            ],
        }
        data = self.read(payload)
        url = "https://www.douyin.com/video/" + self.video_id
        self.assertEqual(data["state"], "success")
        self.assertEqual(data["source"], "search")
        self.assertEqual(data["item"]["title"], "抖音视频")
        self.assertEqual(data["item"]["url"], url)
        self.assertEqual(data["item"]["key"], topic_search._result_key("douyin", url, self.video_id))
        comments = data["comments"]
        self.assertEqual(len(comments), 20)
        self.assertEqual(len({row["key"] for row in comments}), 20)
        self.assertTrue(all(row["url"] == url for row in comments))
        self.assertEqual(comments[0]["content"], "好 视频")
        self.assertTrue(comments[0]["publishedAt"])
        self.assertIsNone(comments[1]["likeCount"])
        self.assertIsNone(comments[2]["publishedAt"])
        updated = self.read({**payload, "source": "video", "comments": [{**valid, "time": "昨天", "likeCount": 9}]})
        self.assertEqual(updated["source"], "video")
        self.assertIn("当前视频", updated["message"])
        self.assertEqual(updated["comments"][0]["key"], comments[0]["key"])
        other = self.read({**payload, "videoId": "987"})
        self.assertNotEqual(other["comments"][0]["key"], comments[0]["key"])

    def test_errors_never_retry_or_publish_unverified_data(self) -> None:
        for state, failure, expected, hint in [
            ("unknown", "no_comments", "empty", "展开"),
            ("closed", "multiple_videos", "error", "只保留一个"),
            ("closed", "no_video", "error", "打开"),
            ("closed", "different_query", "error", "关键词"),
            ("closed", "page_changed", "error", "变化"),
            ("closed", "loading", "error", "加载"),
            ("unknown", "ambiguous", "error", "无法确认"),
            ("unknown", "permission", "error", "允许访问"),
            ("unknown", "read_failed", "error", "无法读取"),
            ("unknown", "unsupported", "error", "重新加载"),
            ("error", None, "error", "重新加载"),
            ("verify", None, "limited", "验证"),
            ("signedOut", None, "login_required", "登录"),
        ]:
            with self.subTest(state=state, failure=failure):
                data = self.read({"state": state, "failure": failure, "message": "private", "title": "private",
                                  "videoId": self.video_id, "source": "video", "comments": [{"content": "private"}]})
                self.assertEqual(data["state"], expected)
                self.assertIn(hint, data["message"])
                self.assertNotIn("private", str(data))
                self.assertIsNone(data["item"])
                self.assertEqual(data["comments"], [])

    def test_incomplete_responses_do_not_invent_link_or_add_empty_item(self) -> None:
        base = {"state": "connected", "source": "video", "comments": [{"content": "private"}]}
        for video_id in (None, 42, "１２３", "../123", "8" * 25):
            result = self.read({**base, "videoId": video_id})
            self.assertEqual(result["state"], "error")
            self.assertNotIn("private", str(result))
        empty = self.read({**base, "videoId": self.video_id, "comments": []})
        self.assertEqual(empty["state"], "empty")
        self.assertIsNone(empty["item"])

    def test_account_changed_during_read_discards_comments(self) -> None:
        with patch.object(topic_search, "_douyin_comment_client", side_effect=["paired", "other"]):
            data = self.read({"state": "connected", "videoId": self.video_id, "source": "video",
                              "comments": [{"content": "private"}]})
        self.assertEqual(data["state"], "login_required")
        self.assertNotIn("private", str(data))
