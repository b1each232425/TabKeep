import unittest
from unittest.mock import patch

from fastapi import HTTPException
from helpers import IsolatedBackendState
from routers import history
from routers.history_recall import archive_session
from schemas.history_sessions import SessionArchive, SessionEdit, SessionGrouping, SessionQuery, SessionSelection
from services import history_archive, storage, tab_groups
from services.history_recall import sessions
from services.news import db


class SessionTests(unittest.TestCase):
    def setUp(self) -> None:
        state = IsolatedBackendState("history-session-tests")
        state.setup()
        self.addCleanup(state.teardown)
        db.init_db()
        self.visit("23:56", "github.com/demo/widget", "Widget")
        self.visit("23:58", "video.test/film", "Movie")
        self.visit("00:01", "github.com/demo/widget/issues", "Issues")
        self.visit("00:02", "github.com/demo/widget", "Widget")
        self.visit("00:05", "github.com/demo/widget", "Widget", "chrome")
        self.visit("00:43", "github.com/demo/widget", "Widget")

    def visit(self, at: str, path: str, title: str, browser: str = "edge") -> None:
        date = "2026-02-01" if at.startswith("23") else "2026-02-02"
        with db.connect() as conn:
            history_archive.record(conn, dict(raw_url="https://"+path, title=title, raw_time=date+"T"+at+":00Z",
                dedupe_key=path+at+browser, browser=browser), (None, set()))

    def test_search_to_source_and_mixed_topics(self) -> None:
        self.visit("01:20", "www.google.com/search?q=TabKeep+Extension", "Google")
        self.visit("01:21", "news.test/sports", "体育新闻")
        self.visit("01:33", "github.com/acme/tabkeep", "TabKeep browser extension")
        self.visit("01:44", "food.test/cooking", "Cooking")
        result = sessions.detail(7)
        self.assertEqual(result.summary.title, "TabKeep Extension")
        self.assertEqual(result.summary.domains, 2)
        self.assertEqual([r.id for r in result.visits if r.related], [7, 9])
        self.assertEqual([r.id for r in result.visits if not r.related], [8])
        self.assertEqual(sessions.detail(10).summary.count, 1)

    def test_video_variants_are_one_page(self) -> None:
        video = "www.bilibili.com/video/BV1234567890/"
        self.visit("01:20", video+"?vd_source=a", "视频甲")
        self.visit("01:21", video+"?p=1&share_source=b", "标题更新")
        self.visit("01:22", video, "视频乙")
        detail = sessions.detail(7)
        self.assertEqual((detail.summary.pages, detail.summary.count), (1, 3))
        self.assertEqual([v.pageKey for v in detail.visits], [7, 7, 7])
        self.assertEqual(len({v.url for v in detail.visits}), 3)
        self.assertEqual(sessions.search(SessionQuery()).total, 1)
        self.assertEqual(len(sessions.selected(SessionSelection(anchor=7, visits=[7, 8, 9]))), 1)
        self.visit("01:23", video+"?p=2", "视频乙")
        self.visit("01:24", "www.bilibili.com/video/BV1234567891/", "视频乙")
        sessions.regroup(SessionGrouping(anchor=7, visits=[8, 10, 11]))
        group = sessions.detail(7)
        self.assertEqual((group.summary.pages, group.summary.count), (3, 5))

    def test_tracking_only(self) -> None:
        key = sessions.page_key
        url = "https://example.org/search?q=one"
        self.assertEqual(key(url+"&utm_source=feed&gclid=abcd"), url)
        for other in (url+"&page=2", url+"#section", url+"two"):
            self.assertNotEqual(key(other), key(url))

    def test_temporal_context(self) -> None:
        page = sessions.search(SessionQuery())
        self.assertEqual(page.total, 1)
        group = page.items[0]
        self.assertEqual((group.pages, group.count, group.title), (2, 3, "demo/widget"))
        detail = sessions.detail(3)
        self.assertEqual([(v.id, v.related) for v in detail.visits], [(1, True), (2, False), (3, True), (4, True)])
        self.assertEqual(sessions.detail(2).summary.pages, 1)
        self.assertEqual(sessions.search(SessionQuery(singles=True)).total, 4)
        self.assertEqual(sessions.search(SessionQuery(browser="chrome", singles=True)).total, 1)
        self.assertEqual(sessions.search(SessionQuery(q="ISSUES")).total, 1)
        self.assertEqual(sessions.search(SessionQuery(start="2026-02-02T01:00:00Z")).total, 0)

    def test_topic_upgrade_keeps_timeline_and_manual_edits(self) -> None:
        self.visit("01:15", "forum.test/app/bbs/link/a", "GTA6 发布日期")
        self.visit("01:17", "forum.test/app/bbs/link/b", "赛车比赛")
        self.visit("01:19", "forum.test/app/bbs/link/c", "GTA6 试玩")
        sessions.rename(SessionEdit(anchor=1, title="研究记录"))
        sessions.regroup(SessionGrouping(anchor=1, visits=[1, 2]))
        sessions.search(SessionQuery())
        with db.connect() as conn:
            conn.execute("UPDATE session_index SET version=1")
            conn.execute("UPDATE session_members SET topic=7 WHERE visit IN (7,8,9)")
        data = sessions.detail(7)
        self.assertEqual(data.summary.title, "GTA6")
        self.assertEqual([(v.id, v.related) for v in data.visits], [(7, True), (8, False), (9, True)])
        self.assertEqual(sessions.detail(8).summary.pages, 1)
        self.assertEqual(sessions.detail(1).summary.title, "研究记录")
        self.assertEqual([v.id for v in sessions.detail(1).visits if v.related], [1, 2, 4])

    def test_incremental_and_rename(self) -> None:
        sessions.rename(SessionEdit(anchor=3, title="研究记录"))
        with patch.object(sessions, "partition", side_effect=AssertionError):
            self.assertEqual(sessions.detail(1).summary.title, "研究记录")
        self.visit("23:55", "github.com/demo/widget/docs", "Docs")
        self.visit("00:52", "unrelated.test", "Other")
        self.assertEqual(sessions.detail(1).summary.title, "研究记录")
        f = SessionQuery(singles=True)
        self.assertEqual(sessions.search(f), sessions.search(f.model_copy(update={"rebuild": True})))
        self.assertEqual(sessions.search(SessionQuery(q="研究记录")).total, 1)

    def test_removal_and_policy(self) -> None:
        sessions.detail(1)
        history.remove(history.Removal(snapshot=6, ids=[3]))
        with self.assertRaises(HTTPException):
            sessions.detail(3)
        with self.assertRaises(HTTPException):
            sessions.selected(SessionSelection(anchor=1, visits=[3]))
        history.configure(history.Settings(days=0, blocked=["github.com"]))
        self.assertEqual([v.id for v in sessions.detail(2).visits], [2])
        with self.assertRaises(HTTPException):
            sessions.detail(1)

    def test_regroup_and_reset(self) -> None:
        sessions.regroup(SessionGrouping(anchor=1, visits=[1, 2]))
        self.assertTrue(sessions.detail(2).manual)
        self.assertEqual([v.id for v in sessions.detail(2).visits if v.related], [1, 2, 4])
        sessions.search(SessionQuery(rebuild=True))
        self.assertEqual(sessions.detail(2).summary.pages, 2)
        with self.assertRaises(HTTPException):
            sessions.regroup(SessionGrouping(anchor=1, visits=[1, 5]))
        sessions.regroup(SessionGrouping(anchor=1, visits=[1], reset=True))
        self.assertFalse(sessions.detail(2).manual)
        self.assertEqual(sessions.detail(2).summary.pages, 1)

    def test_activity_union(self) -> None:
        from datetime import datetime

        start = int(datetime.fromisoformat("2026-02-01T23:56:00+00:00").timestamp()*1000)
        with db.connect() as conn:
            for index, delta in enumerate([0, 10000]):
                conn.execute("""INSERT INTO history_activity(id,browser,page,started_at,ended_at,activity_type)
                    VALUES(?,'edge',1,?,?,'browse')""", (str(index), start+delta, start+delta+30000))
        self.assertEqual(sessions.detail(1).summary.activeMs, 40000)
        self.assertIsNone(sessions.detail(5).summary.activeMs)

    def test_archive(self) -> None:
        tab_groups.set_instance_state("test", "edge", "example", True)
        req = SessionArchive(anchor=1, visits=[1, 3, 4], title="专题", client="test")
        created = archive_session(req)
        archive = tab_groups.list_archives()[0]
        self.assertEqual(archive.id, created["id"])
        self.assertFalse(archive.isOpen)
        self.assertEqual(len(archive.tabs), 2)
        with self.assertRaises(HTTPException):
            archive_session(req)
        with self.assertRaises(HTTPException):
            sessions.selected(SessionSelection(anchor=1, visits=[5]))

    def test_restore_archived_session(self) -> None:
        from fastapi.testclient import TestClient
        from main import app

        storage._state["apiToken"] = "session-restore"
        client = TestClient(app)
        headers = {"X-TabKeep-Token": "session-restore"}
        with client.websocket_connect("/tab-groups/bridge?browserInstanceId=session-client") as ws:
            ws.send_json(dict(type="authenticate", token="session-restore", browserInstanceId="session-client",
                              browser="edge", browserSessionId="test"))
            self.assertEqual(ws.receive_json()["type"], "connected")
            ws.send_json({"type": "ready"})
            response = client.post("/history/recall/sessions/archive", headers=headers,
                                   json=dict(anchor=1, visits=[1, 3, 4], title="专题", client="session-client"))
            self.assertEqual(response.status_code, 200, response.text)
            history.remove(history.Removal(snapshot=6, ids=[1, 3, 4]))
            restore = client.post("/tab-groups/"+response.json()["id"]+"/restore", headers=headers,
                                  json={"target": "new"})
            self.assertEqual(restore.status_code, 202, restore.text)
            command = ws.receive_json()["command"]
            self.assertEqual(command["kind"], "restore")
            self.assertEqual([tab["url"] for tab in command["payload"]["tabs"]],
                             ["https://github.com/demo/widget", "https://github.com/demo/widget/issues"])
            ws.send_json({"type": "command_result", "commandId": command["id"], "ok": True})
            self.assertEqual(ws.receive_json()["type"], "command_ack")

    def test_authorization(self) -> None:
        from fastapi.testclient import TestClient
        from main import app
        storage._state["apiToken"] = "test-session"
        client = TestClient(app)
        path = "/history/recall/sessions"
        for suffix in ("", "/archive", "/rename", "/selection", "/regroup"):
            self.assertEqual(client.post(path+suffix, json={}).status_code, 401)
        self.assertEqual(client.get(path+"/1").status_code, 401)
        response = client.post(path, json={}, headers={"X-TabKeep-Token": "test-session"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["total"], 1)
