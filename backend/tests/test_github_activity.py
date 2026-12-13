"""GitHub 动态增量采集和每日摘要测试。"""

import asyncio
import json
import sys
import unittest
from datetime import date, datetime, time, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, patch

import httpx

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from routers.news import list_github_activity_events
from services.news import db, github_activity
from tests.helpers import IsolatedBackendState

RealAsyncClient = httpx.AsyncClient


class GitHubActivityTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.workspace = IsolatedBackendState(f"github-activity-{self._testMethodName}")
        self.workspace.setup()
        db.init_db()
        self.source_id = "github-activity-source"
        self.source_url = "https://github.com/example/project/releases.atom"
        created_at = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
        db.create_source(self.source_id, self.source_url, "example/project", created_at, "github")

    def tearDown(self) -> None:
        self.workspace.teardown()

    def test_collects_full_activity_and_upserts_one_daily_digest(self) -> None:
        local_zone = datetime.now().astimezone().tzinfo
        target_day = datetime.now().astimezone().date() - timedelta(days=1)
        since = datetime.combine(target_day, time.min, tzinfo=local_zone).astimezone(timezone.utc)
        event_time = datetime.combine(target_day, time(hour=12), tzinfo=local_zone).astimezone(timezone.utc)
        timestamp = event_time.isoformat(timespec="seconds").replace("+00:00", "Z")
        db.get_or_create_github_activity_state(
            self.source_id,
            since.isoformat(timespec="seconds").replace("+00:00", "Z"),
        )
        with db.connect() as connection:
            connection.execute(
                "UPDATE github_activity_state SET cursor_at = ? WHERE source_id = ?",
                (since.isoformat(timespec="seconds").replace("+00:00", "Z"), self.source_id),
            )

        requests: list[httpx.Request] = []

        def issue(number: int, title: str, updated_at: str, *, pull: bool = False) -> dict[str, Any]:
            value: dict[str, Any] = {
                "number": number,
                "title": title,
                "body": f"Description for {title}",
                "state": "open",
                "updated_at": updated_at,
                "closed_at": None,
                "labels": [{"name": "enhancement"}],
                "user": {"login": "maintainer"},
                "html_url": f"https://github.com/example/project/{'pull' if pull else 'issues'}/{number}",
            }
            if pull:
                value["pull_request"] = {"url": f"https://api.github.com/repos/example/project/pulls/{number}"}
            return value

        def handler(request: httpx.Request) -> httpx.Response:
            requests.append(request)
            path = request.url.path
            if path == "/repos/example/project":
                return httpx.Response(200, json={"default_branch": "main"})
            if path == "/repos/example/project/issues":
                return httpx.Response(
                    200,
                    json=[
                        issue(12, "Issue update", timestamp),
                        issue(13, "PR update", timestamp, pull=True),
                    ],
                )
            if path == "/repos/example/project/issues/12/timeline":
                return httpx.Response(
                    200,
                    json=[{
                        "id": 801,
                        "event": "labeled",
                        "created_at": timestamp,
                        "actor": {"login": "maintainer"},
                        "label": {"name": "enhancement"},
                        "html_url": "https://github.com/example/project/issues/12#event-801",
                    }],
                )
            if path == "/repos/example/project/issues/13/timeline":
                return httpx.Response(
                    200,
                    json=[{
                        "id": 905,
                        "event": "reviewed",
                        "created_at": timestamp,
                        "actor": {"login": "reviewer"},
                    }],
                )
            if path == "/repos/example/project/issues/comments":
                return httpx.Response(
                    200,
                    json=[
                        {
                            "id": 901,
                            "body": "Issue discussion",
                            "updated_at": timestamp,
                            "html_url": "https://github.com/example/project/issues/12#issuecomment-901",
                            "issue_url": "https://api.github.com/repos/example/project/issues/12",
                            "user": {"login": "reader"},
                        },
                        {
                            "id": 902,
                            "body": "PR discussion",
                            "updated_at": timestamp,
                            "html_url": "https://github.com/example/project/pull/13#issuecomment-902",
                            "issue_url": "https://api.github.com/repos/example/project/issues/13",
                            "user": {"login": "reviewer"},
                        },
                    ],
                )
            if path == "/repos/example/project/pulls/comments":
                return httpx.Response(
                    200,
                    json=[{
                        "id": 903,
                        "body": "Use a safer approach",
                        "path": "src/main.py",
                        "updated_at": timestamp,
                        "html_url": "https://github.com/example/project/pull/13#discussion_r903",
                        "pull_request_url": "https://api.github.com/repos/example/project/pulls/13",
                        "user": {"login": "reviewer"},
                    }],
                )
            if path == "/repos/example/project/pulls/13/reviews":
                return httpx.Response(
                    200,
                    json=[{
                        "id": 904,
                        "state": "APPROVED",
                        "body": "Looks good",
                        "submitted_at": timestamp,
                        "html_url": "https://github.com/example/project/pull/13#pullrequestreview-904",
                        "user": {"login": "reviewer"},
                    }],
                )
            if path == "/repos/example/project/commits":
                self.assertEqual(request.url.params.get("sha"), "main")
                return httpx.Response(
                    200,
                    json=[{
                        "sha": "abc123",
                        "html_url": "https://github.com/example/project/commit/abc123",
                        "commit": {
                            "message": "Add image model support",
                            "author": {"name": "dev", "date": timestamp},
                            "committer": {"date": timestamp},
                        },
                        "author": {"login": "dev"},
                    }],
                )
            self.fail(f"unexpected request: {request.method} {request.url}")
            return httpx.Response(500)

        def client_factory(*args: Any, **kwargs: Any) -> httpx.AsyncClient:
            return RealAsyncClient(*args, transport=httpx.MockTransport(handler), **kwargs)

        model_response = json.dumps({"summary": "- 新增图像模型支持。\n- Issue/PR 讨论集中在兼容性改进。"})
        fixed_today = target_day + timedelta(days=1)

        class FixedDate(date):
            @classmethod
            def today(cls) -> date:
                return fixed_today

        with (
            patch("services.news.github_activity.httpx.AsyncClient", side_effect=client_factory),
            patch("services.news.github_activity.provider_credentials.get_provider_secret", return_value=None),
            patch("services.news.github_activity.storage.get_model_config", return_value=SimpleNamespace(model="test-model")),
            patch("services.news.github_activity.chat_completion", new=AsyncMock(return_value=model_response)) as summarize,
            patch("services.news.github_activity.date", FixedDate),
        ):
            created = asyncio.run(github_activity.collect_github_activity(self.source_id, self.source_url))
            repeated = asyncio.run(github_activity.collect_github_activity(self.source_id, self.source_url))

        self.assertEqual(created, 1)
        self.assertEqual(repeated, 0)
        self.assertEqual(summarize.await_count, 1)
        self.assertTrue(any(request.url.path.endswith("/pulls/comments") for request in requests))
        rows, total = db.list_items(self.source_id, 10, 0)
        self.assertEqual(total, 1)
        self.assertEqual(rows[0]["github_activity_day"], target_day.isoformat())
        self.assertEqual(rows[0]["github_activity_event_count"], 8)
        self.assertIn("新增图像模型支持", str(rows[0]["content"]))

        response = asyncio.run(list_github_activity_events(self.source_id, target_day.isoformat()))
        self.assertEqual(response.total, 8)
        self.assertEqual({item.eventType for item in response.items}, {
            "issue_updated",
            "timeline_labeled",
            "pull_request_updated",
            "issue_comment",
            "pull_request_comment",
            "pull_request_review_comment",
            "pull_request_review",
            "commit",
        })
        self.assertTrue(all(item.url and item.url.startswith("https://github.com/") for item in response.items))


if __name__ == "__main__":
    unittest.main()
