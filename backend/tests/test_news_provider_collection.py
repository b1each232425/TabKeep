"""GitHub Releases 与 Civitai 模型版本采集回归测试。"""

import asyncio
import json
import sys
import unittest
from pathlib import Path
from typing import Any, Callable
from unittest.mock import AsyncMock, patch

import httpx
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from main import app
from services import storage
from services.news import collector, db, provider_credentials
from tests.helpers import IsolatedBackendState

RealAsyncClient = httpx.AsyncClient

ATOM_RELEASES = '''<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>TabKeep Releases</title>
  <link href="https://github.com/openwikii/tabkeep" />
  <entry>
    <id>tag:github.com,2008:Repository/123/v1.2.0</id>
    <title>TabKeep v1.2.0</title>
    <link href="https://github.com/openwikii/tabkeep/releases/tag/v1.2.0" />
    <content type="html">&lt;p&gt;新增模型版本跟踪。&lt;/p&gt;</content>
    <updated>2020-11-20T10:00:00Z</updated>
  </entry>
</feed>'''.encode("utf-8")


def civitai_model(version_ids: list[int]) -> dict[str, object]:
    versions = [
        {
            "id": version_id,
            "name": f"v{version_id}",
            "publishedAt": f"2026-11-{version_id - 700:02d}T00:00:00Z",
            "status": "Published",
            "availability": "Public",
            "baseModel": "SDXL",
            "trainedWords": ["tabkeep"],
            "description": f"模型版本 {version_id} 更新说明",
            "files": [{"name": f"model-{version_id}.safetensors"}],
        }
        for version_id in version_ids
    ]
    return {
        "id": 2048,
        "name": "Example Checkpoint",
        "type": "Checkpoint",
        "creator": {"username": "example-author"},
        "description": "测试用模型",
        "modelVersions": versions,
    }


class NewsProviderCollectionTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.workspace = IsolatedBackendState(f"news-provider-{self._testMethodName}")
        self.workspace.setup()
        db.init_db()
        collector.clear_source_locks()
        storage._state["apiToken"] = "news-provider-test-token"

    def tearDown(self) -> None:
        collector.clear_source_locks()
        self.workspace.teardown()

    def patch_transport(
        self,
        handler: Callable[[httpx.Request], httpx.Response],
    ) -> Any:
        def create_client(*args: Any, **kwargs: Any) -> httpx.AsyncClient:
            return RealAsyncClient(
                *args,
                transport=httpx.MockTransport(handler),
                **kwargs,
            )

        return patch("services.news.collector.httpx.AsyncClient", side_effect=create_client)

    def test_github_background_subscription_is_idempotent(self) -> None:
        headers = {"X-TabKeep-Token": "news-provider-test-token"}
        url = "/news/github/star-list/subscribe?background=true"
        payload = {"repositories": ["example/a", "example/b", "example/c"]}
        # Exercise the HTTP route without starting the periodic collection loop.
        client = TestClient(app)
        self.addCleanup(client.close)
        with patch.object(collector, "refresh_sources", new=AsyncMock(return_value=[])) as refresh:
            first = client.post(url, headers=headers, json=payload)
            self.assertEqual(first.status_code, 200, first.text)
            self.assertTrue(first.json()["syncPending"])
            ids = [row["id"] for row in first.json()["sources"]]
            self.assertEqual(len(ids), 3)
            refresh.assert_awaited_once_with(ids)
            duplicate = client.post(url, headers=headers, json=payload).json()
            self.assertEqual(duplicate["alreadySubscribed"], 3)
            self.assertFalse(duplicate["syncPending"])
            self.assertEqual(duplicate["sources"], [])
            refresh.assert_awaited_once_with(ids)

    def test_github_star_import_subscribe_and_release_refresh(self) -> None:
        requests: list[httpx.Request] = []
        release_fetches = 0
        saved_credentials: list[tuple[str, str]] = []
        headers = {"X-TabKeep-Token": "news-provider-test-token"}

        def handler(request: httpx.Request) -> httpx.Response:
            nonlocal release_fetches
            requests.append(request)
            if request.url.host == "api.github.com" and request.url.path == "/graphql":
                self.assertEqual(request.method, "POST")
                self.assertEqual(request.headers.get("authorization"), "Bearer ghp-test-value")
                payload = json.loads(request.content)
                self.assertIn("starredRepositories(", payload["query"])
                self.assertNotIn("watching(", payload["query"])
                self.assertNotIn("mutation", payload["query"])
                cursor = payload["variables"]["cursor"]
                if cursor is None:
                    return httpx.Response(
                        200,
                        json={
                            "data": {
                                "viewer": {
                                    "login": "reader",
                                    "starredRepositories": {
                                        "nodes": [
                                            {
                                                "nameWithOwner": "openwikii/tabkeep",
                                                "description": "TabKeep",
                                                "url": "https://github.com/openwikii/tabkeep",
                                                "isPrivate": False,
                                                "isArchived": False,
                                            }
                                        ],
                                        "pageInfo": {"hasNextPage": True, "endCursor": "star-page-2"},
                                    },
                                }
                            }
                        },
                    )
                self.assertEqual(cursor, "star-page-2")
                return httpx.Response(
                    200,
                    json={
                        "data": {
                            "viewer": {
                                "login": "reader",
                                "starredRepositories": {
                                    "nodes": [
                                        {
                                            "nameWithOwner": "openwikii/second-project",
                                            "description": None,
                                            "url": "https://github.com/openwikii/second-project",
                                            "isPrivate": False,
                                            "isArchived": True,
                                        }
                                    ],
                                    "pageInfo": {"hasNextPage": False, "endCursor": None},
                                },
                            }
                        }
                    },
                )

            if request.url.host == "api.github.com":
                self.assertEqual(request.method, "GET")
                self.assertEqual(request.headers.get("authorization"), "Bearer ghp-test-value")
                rest_paths = {
                    "/repos/openwikii/tabkeep": {"default_branch": "main"},
                    "/repos/openwikii/tabkeep/issues": [],
                    "/repos/openwikii/tabkeep/issues/comments": [],
                    "/repos/openwikii/tabkeep/pulls/comments": [],
                    "/repos/openwikii/tabkeep/commits": [],
                }
                self.assertIn(request.url.path, rest_paths)
                return httpx.Response(200, json=rest_paths[request.url.path])

            if request.url.path == "/openwikii/tabkeep/releases.atom":
                release_fetches += 1
                if request.headers.get("if-none-match") == '"release-v1"':
                    return httpx.Response(304, headers={"etag": '"release-v1"'})
                return httpx.Response(200, headers={"etag": '"release-v1"'}, content=ATOM_RELEASES)

            self.fail(f"unexpected request: {request.method} {request.url}")
            return httpx.Response(500)

        with (
            self.patch_transport(handler),
            patch.object(
                provider_credentials,
                "save_provider_secret",
                side_effect=lambda provider, secret: saved_credentials.append((provider, secret)),
            ),
            patch.object(provider_credentials, "get_provider_secret", return_value="ghp-test-value"),
            patch("services.news.collector._cache_source_icon", new=AsyncMock()),
            TestClient(app) as client,
        ):
            imported = client.post(
                "/news/github/star-list",
                headers=headers,
                json={"token": "ghp-test-value"},
            )
            self.assertEqual(imported.status_code, 200, imported.text)
            imported_json = imported.json()
            self.assertEqual(imported_json["viewerLogin"], "reader")
            self.assertEqual(len(imported_json["items"]), 2)
            self.assertTrue(imported_json["credentialSaved"])
            self.assertNotIn("ghp-test-value", imported.text)

            subscribed = client.post(
                "/news/github/star-list/subscribe",
                headers=headers,
                json={"repositories": ["openwikii/tabkeep"]},
            )
            self.assertEqual(subscribed.status_code, 200, subscribed.text)
            subscribed_json = subscribed.json()
            source_id = subscribed_json["sources"][0]["id"]
            refreshed = client.post(f"/news/sources/{source_id}/refresh", headers=headers)

        self.assertEqual(saved_credentials, [("github", "ghp-test-value")])
        self.assertEqual(subscribed_json["newItems"], 0)
        self.assertEqual(subscribed_json["historicalItems"], 1)
        self.assertEqual(subscribed_json["failedSources"], 0)
        self.assertEqual(refreshed.status_code, 200, refreshed.text)
        self.assertTrue(refreshed.json()["notModified"])
        self.assertEqual(release_fetches, 2)
        self.assertEqual(
            sum(request.method == "POST" and request.url.path == "/graphql" for request in requests),
            2,
        )
        self.assertGreater(
            sum(request.method == "GET" and request.url.host == "api.github.com" for request in requests),
            0,
        )

        rows, total = db.list_items(source_id, 10, 0)
        source = db.get_source(source_id)
        self.assertEqual(total, 1)
        self.assertEqual(rows[0]["title"], "TabKeep v1.2.0")
        self.assertEqual(rows[0]["content"], "新增模型版本跟踪。")
        self.assertEqual(rows[0]["dedupe_key"], "guid:tag:github.com,2008:Repository/123/v1.2.0")
        self.assertEqual(source["source_type"], "github")

    def test_civitai_favorites_subscribe_and_collect_only_new_public_versions(self) -> None:
        saved_credentials: list[tuple[str, str]] = []
        refresh_model = civitai_model([701, 702])
        refresh_model["modelVersions"] = [
            *refresh_model["modelVersions"],
            {
                "id": 703,
                "name": "private-version",
                "publishedAt": "2026-11-30T00:00:00Z",
                "status": "Published",
                "availability": "Private",
            },
        ]
        headers = {"X-TabKeep-Token": "news-provider-test-token"}

        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/api/v1/me":
                self.assertEqual(request.headers.get("authorization"), "Bearer civitai-test-value")
                return httpx.Response(200, json={"username": "model-reader"})
            if request.url.path == "/api/v1/models" and request.url.params.get("favorites") == "true":
                self.assertEqual(request.headers.get("authorization"), "Bearer civitai-test-value")
                if request.url.params.get("cursor") == "favorites-page-2":
                    return httpx.Response(
                        200,
                        json={"items": [], "metadata": {"nextCursor": None}},
                    )
                return httpx.Response(
                    200,
                    json={
                        "items": [civitai_model([701])],
                        "metadata": {"nextCursor": "favorites-page-2"},
                    },
                )
            if request.url.path == "/api/v1/models" and request.url.params.get("ids") == "2048":
                return httpx.Response(200, json={"items": [civitai_model([701])]})
            if request.url.path == "/api/v1/models/2048":
                return httpx.Response(200, json=refresh_model)
            self.fail(f"unexpected request: {request.method} {request.url}")
            return httpx.Response(500)

        with (
            self.patch_transport(handler),
            patch.object(
                provider_credentials,
                "save_provider_secret",
                side_effect=lambda provider, secret: saved_credentials.append((provider, secret)),
            ),
            TestClient(app) as client,
        ):
            imported = client.post(
                "/news/civitai/favorites",
                headers=headers,
                json={"token": "civitai-test-value"},
            )
            self.assertEqual(imported.status_code, 200, imported.text)
            imported_json = imported.json()
            self.assertEqual(imported_json["username"], "model-reader")
            self.assertEqual(len(imported_json["items"]), 1)
            self.assertEqual(imported_json["items"][0]["latestVersionId"], 701)
            self.assertTrue(imported_json["credentialSaved"])
            self.assertNotIn("civitai-test-value", imported.text)

            subscribed = client.post(
                "/news/civitai/favorites/subscribe",
                headers=headers,
                json={"modelIds": [2048]},
            )
            self.assertEqual(subscribed.status_code, 200, subscribed.text)
            source_id = subscribed.json()["sources"][0]["id"]
            first_refresh = client.post(f"/news/sources/{source_id}/refresh", headers=headers)
            self.assertEqual(first_refresh.status_code, 200, first_refresh.text)
            second_refresh = client.post(f"/news/sources/{source_id}/refresh", headers=headers)

        self.assertEqual(saved_credentials, [("civitai", "civitai-test-value")])
        self.assertEqual(first_refresh.json()["newItems"], 1)
        self.assertEqual(second_refresh.status_code, 200, second_refresh.text)
        self.assertEqual(second_refresh.json()["newItems"], 0)

        rows, total = db.list_items(source_id, 10, 0)
        subscription = db.get_civitai_subscription(source_id)
        self.assertEqual(total, 2)
        self.assertTrue(rows[1]["is_historical"])
        self.assertEqual(rows[1]["dedupe_key"], "civitai-version:701")
        self.assertFalse(rows[0]["is_historical"])
        self.assertEqual(rows[0]["title"], "Example Checkpoint · v702")
        self.assertIn("底模：SDXL", rows[0]["content"])
        self.assertIn("触发词：tabkeep", rows[0]["content"])
        self.assertEqual(rows[0]["dedupe_key"], "civitai-version:702")
        self.assertEqual(subscription["last_seen_version_id"], 702)


if __name__ == "__main__":
    unittest.main()
