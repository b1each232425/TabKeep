import sys
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from main import app
from services import storage, tab_groups
from tests.helpers import IsolatedBackendState


class TabGroupsApiTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.workspace = IsolatedBackendState(f"tab-groups-{self._testMethodName}")
        self.workspace.setup()
        self.client = TestClient(app)
        storage.bootstrap_local_service()
        self.token = storage.get_api_token()
        self.headers = {"X-TabKeep-Token": self.token}

    def tearDown(self) -> None:
        self.client.close()
        self.workspace.teardown()

    @staticmethod
    def group_snapshot(
        *,
        native_group_id: int = 8,
        title: str = "调研",
        tabs: list[dict[str, object]] | None = None,
    ) -> dict[str, object]:
        return {
            "nativeGroupId": native_group_id,
            "title": title,
            "color": "blue",
            "collapsed": False,
            "windowId": 4,
            "tabs": tabs
            or [
                {
                    "url": "https://example.test/one",
                    "title": "资料一",
                    "favIconUrl": "https://example.test/favicon.ico",
                    "index": 2,
                    "active": False,
                },
                {
                    "url": "https://example.test/two",
                    "title": "资料二",
                    "index": 3,
                    "active": True,
                },
            ],
        }

    def snapshot_payload(
        self,
        *,
        instance_id: str = "chrome-profile-a",
        browser: str = "chrome",
        session_id: str = "session-a",
        complete: bool = True,
        groups: list[dict[str, object]] | None = None,
    ) -> dict[str, object]:
        return {
            "browserInstanceId": instance_id,
            "browser": browser,
            "browserSessionId": session_id,
            "complete": complete,
            "groups": groups if groups is not None else [self.group_snapshot()],
        }

    def test_group_changes_update_persistent_record_and_group_close_keeps_last_snapshot(self) -> None:
        saved = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(),
            headers=self.headers,
        )
        self.assertEqual(saved.status_code, 200, saved.text)
        archive_id = saved.json()["assignments"][0]["archiveId"]

        updated_group = self.group_snapshot(
            title="调研第二版",
            tabs=[
                {
                    "url": "https://example.test/updated",
                    "title": "更新后的资料",
                    "index": 1,
                    "active": True,
                }
            ],
        )
        updated = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(groups=[updated_group]),
            headers=self.headers,
        )
        self.assertEqual(updated.status_code, 200, updated.text)
        self.assertEqual(updated.json()["assignments"][0]["archiveId"], archive_id)

        closed = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(groups=[]),
            headers=self.headers,
        )
        self.assertEqual(closed.status_code, 200, closed.text)

        listing = self.client.get("/tab-groups", headers=self.headers)
        self.assertEqual(listing.status_code, 200, listing.text)
        items = listing.json()["items"]
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["id"], archive_id)
        self.assertEqual(items[0]["title"], "调研第二版")
        self.assertFalse(items[0]["isOpen"])
        self.assertEqual(items[0]["tabs"][0]["url"], "https://example.test/updated")

    def test_incomplete_snapshot_does_not_overwrite_a_saved_archive(self) -> None:
        saved = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(),
            headers=self.headers,
        )
        archive_id = saved.json()["assignments"][0]["archiveId"]
        partial_group = self.group_snapshot(
            native_group_id=21,
            title="部分加载",
            tabs=[
                {
                    "url": "https://example.test/partial",
                    "title": "加载中的标签",
                    "index": 1,
                }
            ],
        )
        partial = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(
                session_id="session-b",
                complete=False,
                groups=[partial_group],
            ),
            headers=self.headers,
        )
        self.assertEqual(partial.status_code, 200, partial.text)
        self.assertIsNone(partial.json()["assignments"][0]["archiveId"])

        archive = self.client.get("/tab-groups", headers=self.headers).json()["items"][0]
        self.assertEqual(archive["id"], archive_id)
        self.assertEqual(archive["title"], "调研")
        self.assertEqual(archive["tabs"][0]["url"], "https://example.test/one")

    def test_non_restorable_live_group_keeps_last_archive_snapshot_open(self) -> None:
        saved = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(),
            headers=self.headers,
        )
        archive_id = saved.json()["assignments"][0]["archiveId"]
        self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(groups=[]),
            headers=self.headers,
        )
        self.assertFalse(
            self.client.get("/tab-groups", headers=self.headers).json()["items"][0]["isOpen"]
        )
        unsupported_group = self.group_snapshot(
            tabs=[
                {
                    "url": "chrome://extensions",
                    "title": "扩展管理",
                    "index": 2,
                }
            ]
        )
        unsupported_group["archiveId"] = archive_id
        updated = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(groups=[unsupported_group]),
            headers=self.headers,
        )
        self.assertEqual(updated.status_code, 200, updated.text)
        self.assertEqual(updated.json()["assignments"][0]["archiveId"], archive_id)
        archive = self.client.get("/tab-groups", headers=self.headers).json()["items"][0]
        self.assertTrue(archive["isOpen"])
        self.assertEqual(archive["tabs"][0]["url"], "https://example.test/one")

    def test_settings_and_same_name_local_file_remain_recoverable(self) -> None:
        urls = ["chrome://settings", "file:///C:/test.pdf"]
        groups = [self.group_snapshot(native_group_id=i, tabs=[{"url": url, "title": "测试", "index": i}])
                  for i, url in enumerate(urls, 1)]
        for batch in (groups, []):
            self.client.post("/tab-groups/snapshot", json=self.snapshot_payload(groups=batch),
                             headers=self.headers).raise_for_status()
        items = self.client.get("/tab-groups", headers=self.headers).json()["items"]
        self.assertEqual(len(items), 1)
        self.assertCountEqual([g["tabs"][0]["url"] for g in [items[0], *items[0]["variants"]]], urls)

    def test_new_group_reuses_a_closed_archive_with_the_same_fingerprint(self) -> None:
        first = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(),
            headers=self.headers,
        )
        first_archive_id = first.json()["assignments"][0]["archiveId"]
        closed = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(groups=[]),
            headers=self.headers,
        )
        self.assertEqual(closed.status_code, 200, closed.text)

        second = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(
                session_id="session-b",
                groups=[self.group_snapshot(native_group_id=19)],
            ),
            headers=self.headers,
        )
        self.assertEqual(second.status_code, 200, second.text)
        second_archive_id = second.json()["assignments"][0]["archiveId"]
        self.assertEqual(first_archive_id, second_archive_id)
        self.assertEqual(len(self.client.get("/tab-groups", headers=self.headers).json()["items"]), 1)

    def test_open_group_is_reassociated_after_browser_session_restart(self) -> None:
        first = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(),
            headers=self.headers,
        )
        archive_id = first.json()["assignments"][0]["archiveId"]

        restarted = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(
                session_id="session-b",
                groups=[self.group_snapshot(native_group_id=21)],
            ),
            headers=self.headers,
        )
        self.assertEqual(restarted.status_code, 200, restarted.text)
        self.assertEqual(restarted.json()["assignments"][0]["archiveId"], archive_id)

    def test_empty_startup_snapshot_does_not_close_previous_session_archive(self) -> None:
        first = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(),
            headers=self.headers,
        )
        archive_id = first.json()["assignments"][0]["archiveId"]

        empty_startup = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(session_id="session-b", complete=False, groups=[]),
            headers=self.headers,
        )
        self.assertEqual(empty_startup.status_code, 200, empty_startup.text)
        self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(session_id="session-b", complete=False, groups=[]),
            headers=self.headers,
        )

        restored = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(
                session_id="session-b",
                groups=[self.group_snapshot(native_group_id=21)],
            ),
            headers=self.headers,
        )
        self.assertEqual(restored.status_code, 200, restored.text)
        self.assertEqual(restored.json()["assignments"][0]["archiveId"], archive_id)
        self.assertEqual(len(self.client.get("/tab-groups", headers=self.headers).json()["items"]), 1)

    def test_same_native_group_id_from_two_browser_instances_stays_separate(self) -> None:
        chrome = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(),
            headers=self.headers,
        )
        edge = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(
                instance_id="edge-profile-a",
                browser="edge",
                session_id="edge-session-a",
            ),
            headers=self.headers,
        )

        self.assertEqual(chrome.status_code, 200, chrome.text)
        self.assertEqual(edge.status_code, 200, edge.text)
        listing = self.client.get("/tab-groups", headers=self.headers)
        self.assertEqual(len(listing.json()["items"]), 2)
        self.assertEqual(
            {item["browser"] for item in listing.json()["items"]}, {"chrome", "edge"}
        )

    def test_deleting_one_of_two_identical_groups_does_not_suppress_the_other(self) -> None:
        first = self.group_snapshot(native_group_id=8)
        second = self.group_snapshot(native_group_id=9)
        saved = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(groups=[first, second]),
            headers=self.headers,
        )
        self.assertEqual(saved.status_code, 200, saved.text)
        first_archive_id = saved.json()["assignments"][0]["archiveId"]
        self.assertNotEqual(first_archive_id, saved.json()["assignments"][1]["archiveId"])

        deleted = self.client.delete(
            f"/tab-groups/{first_archive_id}",
            headers=self.headers,
        )
        self.assertEqual(deleted.status_code, 200, deleted.text)

        remaining = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(groups=[second]),
            headers=self.headers,
        )
        self.assertEqual(remaining.status_code, 200, remaining.text)
        self.assertIsNotNone(remaining.json()["assignments"][0]["archiveId"])
        listing = self.client.get("/tab-groups", headers=self.headers)
        self.assertEqual(len(listing.json()["items"]), 1)

    def test_snapshot_endpoint_requires_local_api_token(self) -> None:
        response = self.client.post("/tab-groups/snapshot", json=self.snapshot_payload())
        self.assertEqual(response.status_code, 401)

    def test_live_tabs_isolated_by_connection(self) -> None:
        def connect(name: str) -> dict[str, str]:
            return {"type": "authenticate", "token": self.token, "browserInstanceId": name,
                    "browser": "chrome", "browserSessionId": "current"}

        def push(name: str, titles: list[str], session: str = "current") -> int:
            return self.client.post("/tabs/", headers=self.headers,
                                    params={"instance": name, "session": session},
                                    json=[{"id": i, "title": t, "url": "https://example.org/"}
                                          for i, t in enumerate(titles)]).status_code

        def titles() -> list[str]:
            return [t["title"] for t in self.client.get("/tabs/", headers=self.headers).json()]

        with self.client.websocket_connect("/tab-groups/bridge?browserInstanceId=profile-a") as a:
            a.send_json(connect("profile-a"))
            self.assertEqual(a.receive_json()["type"], "connected")
            self.assertEqual(push("profile-a", ["A", "B"]), 200)
            with self.client.websocket_connect("/tab-groups/bridge?browserInstanceId=profile-b") as b:
                b.send_json(connect("profile-b"))
                self.assertEqual(b.receive_json()["type"], "connected")
                a.send_json({"type": "ready"})
                b.send_json({"type": "ready"})
                self.assertEqual(push("profile-b", ["C"]), 200)
                self.assertEqual(titles(), ["A", "B", "C"])
                opened = self.client.get("/tab-groups/open-tabs", headers=self.headers).json()
                self.assertEqual([(t["client"], t["title"]) for t in opened],
                                 [("profile-a", "A"), ("profile-a", "B"), ("profile-b", "C")])
                self.assertEqual(push("profile-a", [], "old"), 409)
                self.assertEqual(push("profile-a", ["D"]), 200)
                self.assertEqual(titles(), ["D", "C"])
            self.assertEqual(titles(), ["D"])
            self.assertEqual(push("profile-b", ["E"]), 409)
            self.assertEqual(push("profile-a", []), 200)
            self.assertEqual(titles(), [])

    def test_empty_archive_list_reports_connected_browser_status(self) -> None:
        with self.client.websocket_connect("/tab-groups/bridge?browserInstanceId=chrome-profile-a") as ws:
            ws.send_json(
                {
                    "type": "authenticate",
                    "token": self.token,
                    "browserInstanceId": "chrome-profile-a",
                    "browser": "chrome",
                    "browserSessionId": "session-a",
                }
            )
            self.assertEqual(ws.receive_json()["type"], "connected")
            ws.send_json({"type": "ready", "complete": True})
            ws.send_json({"type": "heartbeat"})
            self.assertEqual(ws.receive_json()["type"], "heartbeat_ack")

            listing = self.client.get("/tab-groups", headers=self.headers)
            self.assertEqual(listing.status_code, 200, listing.text)
            self.assertEqual(listing.json()["items"], [])
            self.assertEqual(
                listing.json()["browsers"],
                [
                    {
                        "browser": "chrome",
                        "online": True,
                        "ready": True,
                        "lastSeenAt": listing.json()["browsers"][0]["lastSeenAt"],
                    }
                ],
            )

    def test_restore_is_rejected_when_source_browser_is_offline(self) -> None:
        saved = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(),
            headers=self.headers,
        )
        archive_id = saved.json()["assignments"][0]["archiveId"]

        response = self.client.post(
            f"/tab-groups/{archive_id}/restore",
            json={"target": "current"},
            headers=self.headers,
        )
        self.assertEqual(response.status_code, 409)

    def test_restore_command_is_delivered_after_browser_snapshot_handshake(self) -> None:
        saved = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(),
            headers=self.headers,
        )
        archive_id = saved.json()["assignments"][0]["archiveId"]

        with self.client.websocket_connect("/tab-groups/bridge?browserInstanceId=chrome-profile-a") as ws:
            ws.send_json(
                {
                    "type": "authenticate",
                    "token": self.token,
                    "browserInstanceId": "chrome-profile-a",
                    "browser": "chrome",
                    "browserSessionId": "session-a",
                }
            )
            self.assertEqual(ws.receive_json()["type"], "connected")
            ws.send_json({"type": "ready"})

            response = self.client.post(
                f"/tab-groups/{archive_id}/restore",
                json={"target": "new"},
                headers=self.headers,
            )
            self.assertEqual(response.status_code, 202, response.text)
            command_message = ws.receive_json()
            command = command_message["command"]
            self.assertEqual(command_message["type"], "command")
            self.assertEqual(command["kind"], "restore")
            self.assertEqual(command["target"], "new")
            self.assertEqual(command["archiveId"], archive_id)
            self.assertEqual(command["payload"]["tabs"][0]["url"], "https://example.test/one")
            ws.send_json(
                {
                    "type": "command_result",
                    "commandId": command["id"],
                    "ok": True,
                }
            )
            self.assertEqual(ws.receive_json()["type"], "command_ack")
            status = self.client.get(
                f"/tab-groups/commands/{command['id']}",
                headers=self.headers,
            )
            self.assertEqual(status.status_code, 200, status.text)
            self.assertEqual(status.json()["status"], "completed")
            self.assertIsNone(status.json()["error"])

    def test_command_status_exposes_extension_failure_and_clears_error_on_retry(self) -> None:
        saved = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(),
            headers=self.headers,
        )
        archive_id = saved.json()["assignments"][0]["archiveId"]

        with self.client.websocket_connect("/tab-groups/bridge?browserInstanceId=chrome-profile-a") as ws:
            ws.send_json(
                {
                    "type": "authenticate",
                    "token": self.token,
                    "browserInstanceId": "chrome-profile-a",
                    "browser": "chrome",
                    "browserSessionId": "session-a",
                }
            )
            self.assertEqual(ws.receive_json()["type"], "connected")
            ws.send_json({"type": "ready"})

            restore = self.client.post(
                f"/tab-groups/{archive_id}/restore",
                json={"target": "current"},
                headers=self.headers,
            )
            self.assertEqual(restore.status_code, 202, restore.text)
            command = ws.receive_json()["command"]
            ws.send_json(
                {
                    "type": "command_result",
                    "commandId": command["id"],
                    "ok": False,
                    "error": "无法打开标签页",
                }
            )
            self.assertEqual(ws.receive_json()["type"], "command_ack")

            status = self.client.get(
                f"/tab-groups/commands/{command['id']}",
                headers=self.headers,
            )
            self.assertEqual(status.status_code, 200, status.text)
            self.assertEqual(status.json()["status"], "queued")
            self.assertEqual(status.json()["error"], "无法打开标签页")

            tab_groups.pending_commands("chrome-profile-a")
            retried = self.client.get(
                f"/tab-groups/commands/{command['id']}",
                headers=self.headers,
            )
            self.assertEqual(retried.status_code, 200, retried.text)
            self.assertEqual(retried.json()["status"], "sent")
            self.assertIsNone(retried.json()["error"])

    def test_restarted_group_keeps_archive_link_for_pending_restore(self) -> None:
        saved = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(),
            headers=self.headers,
        )
        archive_id = saved.json()["assignments"][0]["archiveId"]
        self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(groups=[]),
            headers=self.headers,
        )

        with self.client.websocket_connect("/tab-groups/bridge?browserInstanceId=chrome-profile-a") as ws:
            ws.send_json(
                {
                    "type": "authenticate",
                    "token": self.token,
                    "browserInstanceId": "chrome-profile-a",
                    "browser": "chrome",
                    "browserSessionId": "session-a",
                }
            )
            self.assertEqual(ws.receive_json()["type"], "connected")
            ws.send_json({"type": "ready", "complete": True})
            restore = self.client.post(
                f"/tab-groups/{archive_id}/restore",
                json={"target": "new"},
                headers=self.headers,
            )
            self.assertEqual(restore.status_code, 202, restore.text)
            self.assertEqual(ws.receive_json()["command"]["kind"], "restore")

        restarted_group = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(
                session_id="session-b",
                groups=[self.group_snapshot(native_group_id=21)],
            ),
            headers=self.headers,
        )
        self.assertEqual(restarted_group.status_code, 200, restarted_group.text)
        self.assertEqual(restarted_group.json()["assignments"][0]["archiveId"], archive_id)

    def test_incomplete_inventory_allows_same_session_delete_but_blocks_restore(self) -> None:
        saved = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(),
            headers=self.headers,
        )
        archive_id = saved.json()["assignments"][0]["archiveId"]

        with self.client.websocket_connect("/tab-groups/bridge?browserInstanceId=chrome-profile-a") as ws:
            ws.send_json(
                {
                    "type": "authenticate",
                    "token": self.token,
                    "browserInstanceId": "chrome-profile-a",
                    "browser": "chrome",
                    "browserSessionId": "session-a",
                }
            )
            self.assertEqual(ws.receive_json()["type"], "connected")
            ws.send_json({"type": "ready", "complete": False})

            stale_snapshot = self.client.post(
                "/tab-groups/snapshot",
                json=self.snapshot_payload(session_id="session-b", groups=[]),
                headers=self.headers,
            )
            self.assertEqual(stale_snapshot.status_code, 409)

            restore = self.client.post(
                f"/tab-groups/{archive_id}/restore",
                json={"target": "current"},
                headers=self.headers,
            )
            self.assertEqual(restore.status_code, 409)
            archive = self.client.get("/tab-groups", headers=self.headers).json()["items"][0]
            self.assertTrue(archive["browserOnline"])
            self.assertFalse(archive["browserReady"])

            ws.send_json({"type": "ready", "complete": True})
            archive = self.client.get("/tab-groups", headers=self.headers).json()["items"][0]
            self.assertTrue(archive["browserReady"])

            deleted = self.client.delete(f"/tab-groups/{archive_id}", headers=self.headers)
            self.assertEqual(deleted.status_code, 200, deleted.text)
            command = ws.receive_json()["command"]
            self.assertEqual(command["kind"], "delete")
            self.assertEqual(command["payload"]["browserSessionId"], "session-a")

    def test_restart_delete_waits_for_complete_inventory(self) -> None:
        saved = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(),
            headers=self.headers,
        )
        archive_id = saved.json()["assignments"][0]["archiveId"]
        deleted = self.client.delete(f"/tab-groups/{archive_id}", headers=self.headers)
        self.assertEqual(deleted.status_code, 200, deleted.text)

        with self.client.websocket_connect("/tab-groups/bridge?browserInstanceId=chrome-profile-a") as ws:
            ws.send_json(
                {
                    "type": "authenticate",
                    "token": self.token,
                    "browserInstanceId": "chrome-profile-a",
                    "browser": "chrome",
                    "browserSessionId": "session-b",
                }
            )
            self.assertEqual(ws.receive_json()["type"], "connected")
            ws.send_json({"type": "ready", "complete": False})
            self.assertEqual(
                tab_groups.pending_commands(
                    "chrome-profile-a",
                    browser_session_id="session-b",
                    inventory_complete=False,
                ),
                [],
            )
            self.assertEqual(
                len(tab_groups.pending_commands("chrome-profile-a", inventory_complete=True)),
                1,
            )

            ws.send_json({"type": "ready", "complete": True})
            command = ws.receive_json()["command"]
            self.assertEqual(command["kind"], "delete")

    def test_delete_removes_archive_and_queues_live_group_close_for_reconnect(self) -> None:
        saved = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(),
            headers=self.headers,
        )
        archive_id = saved.json()["assignments"][0]["archiveId"]

        deleted = self.client.delete(f"/tab-groups/{archive_id}", headers=self.headers)
        self.assertEqual(deleted.status_code, 200, deleted.text)
        self.assertEqual(deleted.json()["status"], "queued")
        listing = self.client.get("/tab-groups", headers=self.headers)
        self.assertEqual(listing.json()["items"], [])

        still_open_group = self.group_snapshot()
        still_open_group["archiveId"] = archive_id
        sync_after_delete = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(groups=[still_open_group]),
            headers=self.headers,
        )
        self.assertEqual(sync_after_delete.status_code, 200, sync_after_delete.text)
        self.assertTrue(sync_after_delete.json()["assignments"][0]["suppressed"])
        self.assertEqual(self.client.get("/tab-groups", headers=self.headers).json()["items"], [])

        with self.client.websocket_connect("/tab-groups/bridge?browserInstanceId=chrome-profile-a") as ws:
            ws.send_json(
                {
                    "type": "authenticate",
                    "token": self.token,
                    "browserInstanceId": "chrome-profile-a",
                    "browser": "chrome",
                    "browserSessionId": "session-a",
                }
            )
            self.assertEqual(ws.receive_json()["type"], "connected")
            ws.send_json({"type": "ready"})
            command = ws.receive_json()
            self.assertEqual(command["type"], "command")
            self.assertEqual(command["command"]["kind"], "delete")
            self.assertEqual(command["command"]["archiveId"], archive_id)
            ws.send_json(
                {
                    "type": "command_result",
                    "commandId": command["command"]["id"],
                    "ok": True,
                }
            )
            self.assertEqual(ws.receive_json()["type"], "command_ack")

    def test_delete_cancels_pending_restore_and_queues_close_even_if_archive_was_closed(self) -> None:
        self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(),
            headers=self.headers,
        )
        self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(groups=[]),
            headers=self.headers,
        )
        archive = self.client.get("/tab-groups", headers=self.headers).json()["items"][0]
        archive_id = archive["id"]

        with self.client.websocket_connect("/tab-groups/bridge?browserInstanceId=chrome-profile-a") as ws:
            ws.send_json(
                {
                    "type": "authenticate",
                    "token": self.token,
                    "browserInstanceId": "chrome-profile-a",
                    "browser": "chrome",
                    "browserSessionId": "session-a",
                }
            )
            self.assertEqual(ws.receive_json()["type"], "connected")
            ws.send_json({"type": "ready"})

            restore = self.client.post(
                f"/tab-groups/{archive_id}/restore",
                json={"target": "current"},
                headers=self.headers,
            )
            self.assertEqual(restore.status_code, 202, restore.text)
            restore_command = ws.receive_json()["command"]
            self.assertEqual(restore_command["kind"], "restore")

            deleted = self.client.delete(f"/tab-groups/{archive_id}", headers=self.headers)
            self.assertEqual(deleted.status_code, 200, deleted.text)
            self.assertEqual(deleted.json()["status"], "queued")
            self.assertFalse(
                tab_groups.complete_command(
                    restore_command["id"],
                    browser_instance_id="chrome-profile-a",
                    ok=True,
                )
            )
            delete_command = ws.receive_json()["command"]
            self.assertEqual(delete_command["kind"], "delete")
            self.assertEqual(
                [command["kind"] for command in tab_groups.pending_commands("chrome-profile-a")],
                ["delete"],
            )

    def test_unique_restart_group_is_reassociated_with_pending_delete(self) -> None:
        saved = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(),
            headers=self.headers,
        )
        archive_id = saved.json()["assignments"][0]["archiveId"]
        deleted = self.client.delete(f"/tab-groups/{archive_id}", headers=self.headers)
        self.assertEqual(deleted.status_code, 200, deleted.text)

        empty_startup = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(session_id="session-b", complete=False, groups=[]),
            headers=self.headers,
        )
        self.assertEqual(empty_startup.status_code, 200, empty_startup.text)
        incomplete_group = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(
                session_id="session-b",
                complete=False,
                groups=[self.group_snapshot(native_group_id=21)],
            ),
            headers=self.headers,
        )
        self.assertIsNone(incomplete_group.json()["assignments"][0]["archiveId"])
        self.assertFalse(incomplete_group.json()["assignments"][0]["suppressed"])

        settled_group = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(
                session_id="session-b",
                groups=[self.group_snapshot(native_group_id=21)],
            ),
            headers=self.headers,
        )
        self.assertEqual(settled_group.status_code, 200, settled_group.text)
        self.assertTrue(settled_group.json()["assignments"][0]["suppressed"])
        self.assertIsNone(settled_group.json()["assignments"][0]["archiveId"])
        self.assertEqual(self.client.get("/tab-groups", headers=self.headers).json()["items"], [])
        self.assertEqual(
            [command["kind"] for command in tab_groups.pending_commands("chrome-profile-a")],
            ["delete"],
        )

    def test_ambiguous_restart_match_does_not_suppress_any_group(self) -> None:
        saved = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(),
            headers=self.headers,
        )
        archive_id = saved.json()["assignments"][0]["archiveId"]
        deleted = self.client.delete(f"/tab-groups/{archive_id}", headers=self.headers)
        self.assertEqual(deleted.status_code, 200, deleted.text)

        first = self.group_snapshot(native_group_id=21)
        second = self.group_snapshot(native_group_id=22)
        restarted = self.client.post(
            "/tab-groups/snapshot",
            json=self.snapshot_payload(session_id="session-b", groups=[first, second]),
            headers=self.headers,
        )
        self.assertEqual(restarted.status_code, 200, restarted.text)
        assignments = restarted.json()["assignments"]
        self.assertEqual(len(assignments), 2)
        self.assertTrue(all(not assignment["suppressed"] for assignment in assignments))
        self.assertNotEqual(assignments[0]["archiveId"], assignments[1]["archiveId"])
        items = self.client.get("/tab-groups", headers=self.headers).json()["items"]
        self.assertEqual(len(items), 1)
        self.assertEqual(len(items[0]["variants"]), 1)
        self.assertEqual({items[0]["id"], items[0]["variants"][0]["id"]}, {a["archiveId"] for a in assignments})


if __name__ == "__main__":
    unittest.main()
