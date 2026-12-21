"""使用独立配置、凭据库和数据库验证首次启动及授权边界。"""
import asyncio
import unittest
from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient
from main import app
from routers import connections
from services import storage
from services.auth import token_digest
from services.news import db
from services.note import local
from services.note.base import SaveRequest
from tests.helpers import IsolatedBackendState


class CommunitySafetyTests(unittest.TestCase):
    def setUp(self) -> None:
        workspace = IsolatedBackendState("community-" + self._testMethodName)
        workspace.setup()
        self.addCleanup(workspace.teardown)
        self.addCleanup(connections._pending.clear)
        storage.bootstrap_local_service()
        db.init_db()
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        self.owner = {"X-TabKeep-Token": storage.get_api_token()}

    def test_pair_restart_and_revoke_only_one_browser(self) -> None:
        ids = []
        for browser, key in [("chrome", "a"), ("edge", "b")]:
            headers = {"X-TabKeep-Token": key * 64}
            client = self.client
            self.assertEqual(client.get("/connections/verify", headers=headers).status_code, 401)
            request = client.post("/connections/request", headers=headers, json={"browser": browser})
            pending = client.get("/connections", headers=self.owner).json()["pending"]
            self.assertEqual(pending[0]["code"], request.json()["code"])
            ids.append(pending[0]["id"])
            url = f"/connections/{ids[-1]}/approve"
            self.assertEqual(client.post(url, headers=headers).status_code, 401)
            self.assertEqual(client.post(url, headers=self.owner).status_code, 200)
            self.assertNotIn(key * 64, storage.CONFIG_FILE.read_text(encoding="utf8"))
            self.assertEqual(client.get("/connections/verify", headers=headers).status_code, 200)
            self.assertEqual(client.post("/history/settings", headers=headers,
                json={"days": 0, "blocked": [], "history": "90days"}).status_code, 401)
        storage.init()
        self.assertEqual(len(storage.paired_browsers()), 2)
        self.assertEqual(client.delete("/connections/" + ids[0], headers=self.owner).status_code, 200)
        storage.init()
        for key, status in [("a", 401), ("b", 200)]:
            self.assertEqual(client.get("/connections/verify",
                headers={"X-TabKeep-Token": key * 64}).status_code, status)

    def test_existing_browser_can_upgrade_once_and_revoke_live_bridge(self) -> None:
        token = "d" * 64
        profile = {"X-TabKeep-Token": token}
        body = {"browser": "edge", "digest": token_digest(token)}
        self.client.post("/connections/request", json={"browser": "edge"}, headers=profile)
        pending = self.client.get("/connections", headers=self.owner).json()["pending"][0]["id"]
        for _ in range(2):
            self.assertEqual(self.client.post("/connections/upgrade", json=body,
                                              headers=self.owner).status_code, 200)
        self.assertEqual(len(storage.paired_browsers()), 1)
        self.assertFalse(self.client.get("/connections", headers=self.owner).json()["pending"])
        self.assertEqual(self.client.post(f"/connections/{pending}/approve", headers=self.owner).status_code, 404)
        self.assertEqual(self.client.post("/connections/upgrade", json=body, headers=profile).status_code, 401)
        with self.client.websocket_connect("/tab-groups/bridge?browserInstanceId=test-edge") as ws:
            ws.send_json({"type": "authenticate", "browserInstanceId": "test-edge", "browser": "edge",
                          "browserSessionId": "session-edge", "token": token})
            self.assertFalse(ws.receive_json()["legacy"])
            browser = self.client.get("/connections", headers=self.owner).json()["browsers"][0]
            self.assertTrue(browser["online"])
            self.client.delete("/connections/" + browser["id"], headers=self.owner)
            self.assertEqual(ws.receive()["code"], 4401)
        self.assertEqual(self.client.get("/connections/verify", headers=profile).status_code, 401)
        self.assertEqual(self.client.get("/connections/verify", headers=self.owner).status_code, 200)

    def test_pairing_rejects_web_origin_and_expired_request(self) -> None:
        headers = {"X-TabKeep-Token": "c" * 64}
        body = {"browser": "edge"}
        self.assertEqual(self.client.post("/connections/request", json=body,
            headers={**headers, "Origin": "https://example.org"}).status_code, 403)
        self.client.post("/connections/request", json=body, headers=headers)
        key, (_, digest, entry) = next(iter(connections._pending.items()))
        connections._pending[key] = (0, digest, entry)
        self.assertEqual(self.client.post(f"/connections/{key}/approve", headers=self.owner).status_code, 404)
        self.assertFalse(storage.paired_browsers())

    def test_history_consent_and_deletion_barrier(self) -> None:
        def post(path: str, body: dict) -> dict:
            res = self.client.post(path, json=body, headers=self.owner)
            self.assertEqual(res.status_code, 200, res.text)
            return res.json()

        settings = {"days": 0, "blocked": []}
        rules = self.client.get("/history/collection", headers=self.owner).json()
        self.assertFalse(rules["options"]["enabled"])
        post("/history/activity", {"browser": "edge", "client": "unused", "available": True, "segments": []})
        with db.connect() as conn:
            self.assertEqual(conn.execute("SELECT count(*) FROM activity_clients").fetchone()[0], 0)
        self.assertEqual(rules["history"], "off")
        visit = {"clientId": "a" * 32, "visitId": "test", "url": "https://example.org/",
                 "title": "测试网页", "transition": "link",
                 "visitedAt": (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()}
        path = "/news/interests/history-visits"
        for mode, accepted in [("now", 0), ("90days", 1)]:
            post("/history/settings", {**settings, "history": mode})
            self.assertEqual(post(path, {"visits": [visit]})["accepted"], accepted)
        snapshot = post("/history/query", {})["snapshot"]
        self.assertEqual(post("/history/delete", {"snapshot": snapshot, "matching": True,
                         "removeInterest": True})["removed"], 1)
        self.assertEqual(post(path, {"visits": [visit]})["accepted"], 0)
        post("/history/settings", {**settings, "history": "off"})
        self.assertEqual(post(path, {"visits": [{**visit, "visitId": "later"}]})["accepted"], 0)
        with db.connect() as conn:
            self.assertEqual(conn.execute("SELECT count(*) FROM interest_events").fetchone()[0], 0)
        self.assertEqual(post("/history/query", {})["total"], 0)

    def test_background_consent_does_not_send_backlog(self) -> None:
        stamp = datetime.now(timezone.utc)
        db.create_source("source", "https://example.org/", "测试", stamp.isoformat())
        with db.connect() as conn:
            for key, days in [("old", -1), ("new", 1)]:
                at = (stamp + timedelta(days=days)).isoformat()
                conn.execute("""INSERT INTO news_agent_tasks
                    (id,task_key,task_type,target_id,source_id,content_hash,payload_json,created_at,updated_at)
                    VALUES (?,?,'item',?,'source','hash','{}',?,?)""", (key,key,key,at,at))
        self.assertIsNone(db.claim_news_agent_task(stamp.isoformat()))
        db.set_background_policy("new")
        self.assertEqual(db.claim_news_agent_task(stamp.isoformat())["id"], "new")
        self.assertIsNone(db.claim_news_agent_task(stamp.isoformat()))
        db.set_background_policy("all")
        self.assertEqual(db.claim_news_agent_task(stamp.isoformat())["id"], "old")

    def test_local_note_duplicate_and_invalid_target(self) -> None:
        config = local.NoteAdapterConfig(**storage._state["noteAdapter"])
        self.assertEqual(config.provider, "local")
        adapter = local.LocalFileAdapter(config)
        request = SaveRequest(title="测试", url="https://example.org/", notebook_id="inbox")
        self.assertTrue(asyncio.run(adapter.save(request)).ok)
        note = local.DATA_DIR / "inbox.md"
        saved = note.read_bytes()
        self.assertIn("测试", saved.decode("utf8"))
        self.assertTrue(asyncio.run(adapter.save(request)).duplicate)
        self.assertEqual(note.read_bytes(), saved)
        request.target_doc = "../outside"
        self.assertFalse(asyncio.run(adapter.save(request)).ok)
