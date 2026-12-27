import tempfile
import unittest
import ssl
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx

from routers import tab_groups
from services import storage
from services.news import civitai, collector, db, forums, github_activity, tracking


class RefreshRecoveryTests(unittest.IsolatedAsyncioTestCase):
    url = "https://steamcommunity.com/app/1091500/discussions/0/"
    clients = [{"id": "old", "browser": "edge", "version": "1.2.0"},
               {"id": "new", "browser": "edge", "version": "1.10.0"}]

    async def test_steam_uses_first_valid_response(self) -> None:
        ok = {"state": "ok", "items": [{"url": self.url + "123/", "title": "帖子"}]}
        with patch.object(tab_groups, "clients", return_value=self.clients), \
                patch.object(tab_groups, "tab_tool", return_value=ok) as tool:
            await forums.browser_posts(self.url)
            tool.assert_awaited_once_with("new", {"action": "steam-forum", "url": self.url})
            for bad in ({"state": "verify"}, {"error": "未知操作"}, TimeoutError(),
                        {"state": "ok", "items": [{"url": "https://example.org/", "title": "其他"}]}):
                tool.reset_mock()
                tool.side_effect = [bad, ok]
                _, entries = await forums.browser_posts(self.url)
                self.assertEqual([row["title"] for row in entries], ["帖子"])
                self.assertEqual([call.args[0] for call in tool.await_args_list], ["new", "old"])
            tool.side_effect = [{"state": "verify"}, {"error": "未知操作"}]
            with self.assertRaisesRegex(ValueError, "内容偏好"):
                await forums.browser_posts(self.url)

    async def test_steam_connection_loss_and_certificate_error(self) -> None:
        with tempfile.TemporaryDirectory() as directory, patch.object(storage, "DATA_DIR", Path(directory)):
            db.init_db()
            db.create_source("steam", self.url, "游戏", "2026-01-01T00:00:00Z", "steam_forum")
            ok = {"state": "ok", "items": [{"url": self.url + "123/", "title": "帖子"}]}
            with patch.object(collector, "_download_response", side_effect=httpx.ConnectError("EOF")) as read, \
                    patch.object(tab_groups, "clients", return_value=self.clients), \
                    patch.object(tab_groups, "tab_tool", return_value=ok) as tool:
                self.assertEqual((await collector._refresh_source("steam"))["newItems"], 1)
                cert = httpx.ConnectError("certificate")
                cert.__cause__ = ssl.SSLCertVerificationError()
                read.side_effect = cert
                self.assertIsNotNone((await collector._refresh_source("steam"))["error"])
                tool.assert_awaited_once()
                self.assertEqual(read.await_count, 2)

    async def test_retry_reads_once_and_respect_platform_errors(self) -> None:
        handler = AsyncMock()
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            for payload, read in (
                ({}, lambda: github_activity._get_json(client, "https://api.github.com/repos/a/b", {})),
                ({}, lambda: civitai._request_json(client, "/models/1")),
                ([], lambda: tracking._hub(client, collector._read_response_content, "https://huggingface.co/a/b", "a/b")),
            ):
                handler.reset_mock()
                handler.side_effect = [httpx.ConnectError("offline"), httpx.Response(200, json=payload)]
                await read()
                self.assertEqual(handler.await_count, 2)
                handler.reset_mock()
                handler.side_effect = httpx.ReadTimeout("timeout")
                with self.assertRaises((github_activity.GitHubActivityError, civitai.CivitaiError, httpx.ReadTimeout)):
                    await read()
                self.assertEqual(handler.await_count, 2)
                for status in (403, 429):
                    handler.reset_mock()
                    handler.side_effect = [httpx.Response(status)]
                    with self.assertRaises((github_activity.GitHubActivityError, civitai.CivitaiError, httpx.HTTPStatusError)):
                        await read()
                    self.assertEqual(handler.await_count, 1)

    async def test_github_success_requires_activity_sync(self) -> None:
        with tempfile.TemporaryDirectory() as directory, patch.object(storage, "DATA_DIR", Path(directory)):
            db.init_db()
            url = "https://github.com/example/repo/releases.atom"
            old = "2026-01-01T00:00:00Z"
            db.create_source("gh", url, "repo", old, "github")
            db.complete_fetch("gh", None, "original", None, old, [], github_history_loaded=True)
            response = dict(not_modified=False, etag="latest", last_modified=None, url=url,
                            content=b'<feed xmlns="http://www.w3.org/2005/Atom"><title>Releases</title></feed>')
            with patch.object(collector, "_download_response", side_effect=[httpx.ConnectError("offline"), response,
                    dict(response, not_modified=True), dict(response, not_modified=True)]) as download, \
                    patch.object(collector, "_cache_source_icon"), \
                    patch.object(github_activity, "collect_github_activity_with_history") as activity:
                activity.side_effect = github_activity.GitHubActivityError("连接 GitHub 超时")
                activity.side_effect.__cause__ = httpx.ReadTimeout("timeout")
                for delay in (5, 30):
                    result = await collector._refresh_source("gh")
                    self.assertIn("GitHub 超时", result["error"])
                    self.assertEqual(db.get_source("gh")["last_success_at"], old)
                    self.assertEqual(db.get_source("gh")["retry_after_minutes"], delay)
                activity.side_effect = None
                activity.return_value = (0, 0)
                self.assertIsNone((await collector._refresh_source("gh"))["error"])
                self.assertEqual(download.await_count, 4)
                self.assertIsNone(db.get_source("gh")["last_error"])
                self.assertNotEqual(db.get_source("gh")["last_success_at"], old)
                self.assertEqual(db.get_source("gh")["retry_after_minutes"], 0)

    async def test_tracking_network_failures_only(self) -> None:
        with tempfile.TemporaryDirectory() as directory, patch.object(storage, "DATA_DIR", Path(directory)):
            db.init_db()
            stamp = "2026-01-01T00:00:00Z"
            for kind in db.TRACKED_TYPES:
                db.create_source(kind, "https://example.org/" + kind, kind, stamp, kind)
            wrapped = civitai.CivitaiError("无法连接", 502)
            wrapped.__cause__ = httpx.ConnectError("offline")
            limited = httpx.Response(429, request=httpx.Request("GET", "https://example.org"))
            with patch.object(collector, "_refresh_civitai_source", side_effect=[
                    wrapped, civitai.CivitaiError("暂时限流", 429)]), \
                    patch.object(collector, "_download_response", side_effect=httpx.ConnectError("offline")), \
                    patch.object(tracking, "fetch", side_effect=[
                        httpx.ReadTimeout("timeout"), httpx.ConnectError("offline"),
                        httpx.HTTPStatusError("limit", request=limited.request, response=limited),
                    ]):
                for kind in db.TRACKED_TYPES:
                    await collector._refresh_source(kind)
                    self.assertEqual(db.get_source(kind)["retry_after_minutes"], 5)
                for kind in ("civitai", "steam"):
                    await collector._refresh_source(kind)
                    self.assertEqual(db.get_source(kind)["retry_after_minutes"], 0)
