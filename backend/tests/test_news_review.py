"""周回顾、导出和笔记目标测试，使用隔离的资讯库及模拟笔记适配器。"""
import unittest
from datetime import date, timedelta
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException
from fastapi.testclient import TestClient

from main import app
from schemas.config import NoteAdapterConfig
from schemas.news import DailyBrief, DailyInsight, DailyRelated, DailyStory
from schemas.news_review import SaveReview
from services import storage
from services.news import daily_archive, db, review, review_notes
from services.note import NotebookInfo, SaveResult
from tests.helpers import IsolatedBackendState


def news(key: str, title: str) -> DailyStory:
    return DailyStory(id=key, section="focus", title=title, source="来源 " + key, summary="已核实的事件摘要",
                      url="https://example.org/post/" + key)


class ReviewTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        state = IsolatedBackendState("reader-weekly-review")
        state.setup()
        self.addCleanup(state.teardown)
        db.init_db()
        self.monday = date.today() - timedelta(days=date.today().weekday() + 7)
        self.friday = self.monday + timedelta(days=4)
        self.early = DailyBrief(day=str(self.monday), revision="a", generated=True, canSummarize=True, stories=[
            news("a", "项目计划开放下载"), news("b", "其他资讯：编译器发布首版"),
        ])
        self.latest = DailyBrief(day=str(self.friday), revision="b", generated=True, canSummarize=True, stories=[
            news("c", "项目正式开放下载"), news("d", "其他资讯：编译器发布首版"),
            news("e", "第二家报道"), news("f", "项目还有其他计划"),
        ], insights=[DailyInsight(
            headline="正式开放", text="已有两家报道", references=[1, 3],
            previous=DailyRelated(day=str(self.monday), title="项目计划开放下载", url="https://example.org/post/a"),
        )])
        self.latest.stories[-1].related = self.latest.insights[0].previous
        daily_archive._save(self.early, False)
        daily_archive._save(self.latest, True)

    def test_week_keeps_only_proven_progress_and_preserves_sources(self) -> None:
        with patch("services.news.daily.generate") as model:
            report = review.read(self.friday, "week")
            model.assert_not_called()
        self.assertEqual(report.days, [str(self.monday), str(self.friday)])
        self.assertEqual(report.start, str(self.monday))
        self.assertEqual(report.end, str(self.monday + timedelta(days=6)))
        self.assertEqual([e.section for e in report.events], ["progress", "focus", "focus"])
        chain = report.events[0].entries
        self.assertEqual([step.title for step in chain], ["项目计划开放下载", "正式开放"])
        self.assertEqual([s.id for s in chain[-1].sources], ["c", "e"])
        self.assertEqual([s.id for s in report.events[1].entries[0].sources], ["b", "d"])
        self.assertEqual(review.read(self.monday - timedelta(days=1), "week").events, [])
        text = review.markdown(report)
        self.assertIn("2/7 天", text)
        self.assertIn("持续进展", text)
        self.assertIn("https://example.org/post/e", text)

    def test_export_drops_monitor_content_and_unsafe_links(self) -> None:
        self.early.stories[0].url = "javascript:alert(1)"
        self.early.stories[0].title = "[点击](bad)\n# 伪造标题"
        self.early.stories.append(news("monitor", "监控私密内容"))
        self.early.stories[-1].section = "monitors"
        daily_archive._save(self.early, False)
        text = review.markdown(review.read(self.monday, "day"))
        self.assertNotIn("javascript:", text)
        self.assertNotIn("监控私密内容", text)
        self.assertNotIn("\n# 伪造", text)

    def test_blocked_topics_and_stale_revision(self) -> None:
        old = review.read(self.friday, "week")
        with patch.object(db, "interest_preferences", return_value=[
            {"kind": "topic", "value": "编译器", "action": "block"},
        ]):
            self.assertNotIn("编译器", review.markdown(review.read(self.friday, "week")))
            with self.assertRaises(HTTPException) as caught:
                review.read(self.friday, "week", old.revision)
            self.assertEqual(caught.exception.status_code, 409)

    async def test_saves_only_explicitly_chosen_verified_notebook(self) -> None:
        cfg = NoteAdapterConfig(provider="siyuan", endpoint="http://localhost:6806", token="hidden")
        adapter = AsyncMock()
        adapter.list_notebooks.return_value = [NotebookInfo(id="a", name="笔记一"), NotebookInfo(id="b", name="笔记二")]
        adapter.save.return_value = SaveResult(ok=True)
        with patch.object(storage, "get_note_adapter", return_value=cfg), \
                patch.object(review_notes, "build_note_adapter", return_value=adapter):
            _, choices = await review_notes.targets()
            self.assertNotIn("hidden", str(choices))
            adapter.save.assert_not_awaited()
            report = review.read(self.friday, "week")
            payload = SaveReview(period="week", day=self.friday, destination=choices[1][0].key, revision=report.revision)
            result = await review_notes.save(payload)
            self.assertIn("笔记二", result.destination)
            self.assertEqual(adapter.save.await_args.args[0].notebook_id, "b")
            self.assertIn("持续进展", adapter.save.await_args.args[0].content)
            cfg.endpoint = "http://localhost:6807"
            with self.assertRaises(HTTPException):
                await review_notes.save(payload)
            adapter.save.assert_awaited_once()

    def test_review_routes_require_auth_and_export_as_markdown(self) -> None:
        storage._state["apiToken"] = "review-test"
        headers = {"X-TabKeep-Token": "review-test"}
        path = "/news/daily/review"
        with TestClient(app) as client:
            self.assertEqual(client.get(path, params={"day": self.friday}).status_code, 401)
            self.assertEqual(client.get(path + "/notebooks").status_code, 401)
            self.assertEqual(client.post(path + "/save", json={}).status_code, 401)
            response = client.get(path, headers=headers, params={"day": self.friday})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.headers["cache-control"], "no-store")
            params = {"day": self.friday, "period": "week", "revision": response.json()["revision"]}
            self.assertEqual(client.get(path + "/markdown", params=params).status_code, 401)
            export = client.get(path + "/markdown", headers=headers, params=params)
            self.assertIn("text/markdown", export.headers["content-type"])
            self.assertIn("正式开放", export.text)
