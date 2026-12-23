"""智能日报的日期、个性化、隐私和提炼回归。"""

import asyncio
import json
import unittest
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient

from main import app
from schemas.news import DailyBrief, DailyInsight, DailyStory
from services import storage
from services.news import daily, daily_archive, daily_history, db, interest, personalization, semantic
from tests.helpers import IsolatedBackendState


class DailyTests(unittest.TestCase):
    def setUp(self) -> None:
        self.workspace = IsolatedBackendState(f"daily-{self._testMethodName}")
        self.workspace.setup()
        self.addCleanup(self.workspace.teardown)
        db.init_db()
        daily._cache.clear()
        self.addCleanup(daily._cache.clear)
        storage._state["apiToken"] = "daily-test-token"
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        self.headers = {"X-TabKeep-Token": "daily-test-token"}
        self.day = date.today()
        self.before = self.day - timedelta(days=1)
        self.now = datetime.combine(self.day, datetime.min.time()).astimezone(timezone.utc)
        self.timestamp = self.now.isoformat()
        for source in ["rss", "other", "web_monitor", "github", "inactive"]:
            kind = "rss" if source in ("other", "inactive") else source
            db.create_source(source, f"https://{source}.test", source, self.timestamp, kind)

    def add(self, key: str, source: str = "rss", text: str = "正文", url: str = "",
            historical: bool = False, stamp: str = "") -> None:
        with db.connect() as connection:
            connection.execute("""
                INSERT INTO news_items (id, source_id, title, dedupe_key, content, url, is_historical, fetched_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """, (key, source, key, key, text, url or f"https://example.test/{key}",
                  int(historical), stamp or self.timestamp))

    def test_late_start_and_restart(self) -> None:
        async def boot() -> None:
            # 首轮直接执行，到首次休眠即结束测试。
            with patch.object(asyncio, "sleep", side_effect=asyncio.CancelledError):
                task = await daily_archive.start_worker()
                with self.assertRaises(asyncio.CancelledError):
                    await task

        with patch.object(daily_archive, "datetime", wraps=datetime) as clock, \
                patch.object(daily, "build", wraps=daily.build) as build:
            clock.now.return_value = datetime.combine(self.day, datetime.min.time()).replace(hour=15)
            asyncio.run(boot())
            self.assertIsNotNone(daily_archive.read(self.before).brief)
            asyncio.run(boot())
            build.assert_called_once_with(self.before, fresh=True)

    def test_schedule_and_missed_run(self) -> None:
        path = "/news/daily/schedule"
        edition = "/news/daily/edition"
        self.assertIn(self.client.get(edition).status_code, (401, 403))
        self.assertIn(self.client.post(edition, params={"day": self.before}).status_code, (401, 403))
        self.assertIn(self.client.post(path, json={"time": "01:00"}).status_code, (401, 403))
        self.assertEqual(self.client.get(edition, headers=self.headers, params={"day": self.day}).status_code, 422)
        self.assertEqual(self.client.get(edition, headers=self.headers).json()["time"], "08:00")
        morning = datetime.combine(self.day, datetime.min.time())
        self.assertIsNone(daily_archive.due(morning.replace(hour=7, minute=59)))
        self.assertEqual(daily_archive.due(morning.replace(hour=8)), self.before)
        for value in ("24:00", "8:30", "12:60"):
            self.assertEqual(self.client.post(path, headers=self.headers, json={"time": value}).status_code, 422)
        self.assertEqual(self.client.post(path, headers=self.headers, json={"time": "09:30"}).status_code, 200)
        db.init_db()
        self.assertIsNone(daily_archive.due(morning.replace(hour=9, minute=29)))
        self.assertEqual(daily_archive.due(morning.replace(hour=9, minute=30)), self.before)
        self.assertEqual(daily_archive.due(morning + timedelta(days=1)), self.before)
        asyncio.run(daily_archive.publish(self.before, automatic=True))
        self.assertIsNone(daily_archive.due(morning.replace(hour=20)))
        self.assertEqual(daily_archive.read(self.before).brief.stories, [])
        self.assertEqual(daily_archive.due(morning + timedelta(days=4, hours=10)), self.day + timedelta(days=3))

    def test_archive_fast_read_feedback_and_regenerate(self) -> None:
        self.enable_models()
        db.set_background_policy("all")
        stamp = (self.now - timedelta(hours=1)).isoformat()
        self.add("article", text="长文" * 100 + "不存全文", stamp=stamp)
        self.add("private", "web_monitor", text="监控片段", stamp=stamp)
        path = f"/news/daily/edition?day={self.before}"
        with patch.object(daily, "_semantic_scores", return_value={}), \
                patch.object(daily, "chat_completion", new_callable=AsyncMock) as model:
            self.assertIsNone(self.client.get(path, headers=self.headers).json()["brief"])
            model.return_value = '{"insights":[{"text":"昨日简报","references":[1]}]}'
            asyncio.run(daily_archive.publish(self.before, automatic=True))
            self.assertNotIn("监控片段", model.await_args.args[1][1]["content"])
            self.add("late", stamp=stamp)
            daily._cache.clear()
            db.init_db()
            with db.connect() as conn:
                payload = conn.execute("SELECT brief FROM news_daily_reports").fetchone()[0]
                self.assertNotIn("不存全文", payload)
                self.assertNotIn("监控片段", payload)
                conn.execute("DELETE FROM news_items WHERE id='private'")
                conn.execute("""INSERT INTO interest_events
                    (id,origin,event_type,occurred_at,news_item_id,created_at)
                    VALUES ('flag','news','like',?,'article',?)""", (self.timestamp, self.timestamp))
            with patch.object(daily, "build", side_effect=AssertionError("再次计算")):
                asyncio.run(daily_archive.publish(self.before, automatic=True))
                report = self.client.get(path, headers=self.headers).json()
                self.assertEqual([s["id"] for s in report["brief"]["stories"]], ["article"])
                self.assertEqual(report["brief"]["stories"][0]["feedback"], "like")
                self.assertEqual(report["brief"]["insights"][0]["text"], "昨日简报")
                model.assert_awaited_once()
            model.side_effect = TimeoutError
            self.assertEqual(self.client.post(path, headers=self.headers).status_code, 502)
            self.assertEqual(self.client.get(path, headers=self.headers).json(), report)
            model.side_effect = None
            model.return_value = '{"insights":[{"text":"更新后","references":[1]}]}'
            for _ in range(2):
                updated = self.client.post(path, headers=self.headers).json()
                self.assertEqual(len(updated["brief"]["stories"]), 2)
                self.assertEqual(updated["brief"]["insights"][0]["text"], "更新后")
            self.assertEqual(model.await_count, 4)

    def test_automatic_archive_respects_policy_and_handles_failure(self) -> None:
        self.enable_models()
        with patch.object(daily, "chat_completion", new_callable=AsyncMock, side_effect=TimeoutError) as model:
            for offset, policy in enumerate(("off", "new", "all"), 1):
                target = self.day - timedelta(days=offset)
                self.add(policy, stamp=(self.now - timedelta(days=offset, hours=-1)).isoformat())
                db.set_background_policy(policy)
                asyncio.run(daily_archive.publish(target, automatic=True))
                report = daily_archive.read(target)
                self.assertEqual(report.brief.stories[0].id, policy)
                self.assertEqual(report.modelFailed, policy == "all")
                self.assertEqual(model.await_count, int(policy == "all"))
                asyncio.run(daily_archive.publish(target, automatic=True))
            model.assert_awaited_once()

    def test_manual_and_scheduled_generation_share_one_run(self) -> None:
        self.enable_models()
        db.set_background_policy("all")
        self.add("first", stamp=(self.now - timedelta(hours=1)).isoformat())

        async def overlap() -> None:
            started, finish = asyncio.Event(), asyncio.Event()

            async def wait_for_model(*args: object) -> str:
                started.set()
                await finish.wait()
                return '{"insights":[]}'

            with patch.object(daily, "chat_completion", new_callable=AsyncMock, side_effect=wait_for_model) as model:
                running = asyncio.create_task(daily_archive.publish(self.before, automatic=True))
                await asyncio.wait_for(started.wait(), 10)
                self.assertTrue(daily_archive.read(self.before).generating)
                await daily_archive.publish(self.before, automatic=False)
                finish.set()
                await running
                model.assert_awaited_once()
                self.assertFalse(daily_archive.read(self.before).generating)

        asyncio.run(overlap())

    def test_local_date_access_and_preferences(self) -> None:
        self.assertIn(self.client.get("/news/daily").status_code, (401, 403))
        self.assertIn(self.client.post("/news/daily/insights?day=2026-01-01&revision=x").status_code, (401, 403))
        future = self.day + timedelta(days=1)
        self.assertEqual(self.client.get(f"/news/daily?day={future}", headers=self.headers).status_code, 422)
        self.add("before", stamp=(self.now - timedelta(seconds=1)).isoformat())
        self.add("old", historical=True)
        self.add("offline", "inactive")
        db.delete_source_subscription("inactive")
        self.add("skip")
        self.add("AI article")
        self.add("copy", "other", url="https://example.test/AI article")
        self.add("unwanted")
        self.add("unsafe", url="javascript:alert(1)")
        with db.connect() as connection:
            connection.execute("""
                INSERT INTO interest_events(id,origin,event_type,occurred_at,news_item_id,created_at)
                VALUES ('d','news','not_interested',?,'unwanted',?)
            """, (self.timestamp, self.timestamp))
        db.set_interest_preference("topic", "skip", "block")
        db.set_interest_preference("topic", "ai", "follow")
        with patch("services.news.daily.chat_completion", new_callable=AsyncMock) as model:
            result = self.client.get("/news/daily", headers=self.headers).json()
            model.assert_not_awaited()
        self.assertFalse(result["canSummarize"])
        self.assertEqual([s["id"] for s in result["stories"]], ["AI article", "unsafe"])
        self.assertEqual(result["stories"][0]["otherSources"], ["other"])
        self.assertIn("ai", result["stories"][0]["reason"])
        self.assertIsNone(result["stories"][1]["url"])
        self.assertEqual([s.id for s in daily.build(self.before).stories], ["before"])

    def test_refresh_does_not_move_old_items_to_today(self) -> None:
        yesterday = (self.now - timedelta(hours=2)).isoformat()
        entry = {"id": "stable", "dedupe_key": "stable", "title": "同一篇", "content": "内容",
                 "url": "https://example.test/stable", "published_at": None, "author": None}
        db.complete_fetch("rss", None, None, None, yesterday, [entry])
        db.complete_fetch("rss", None, None, None, self.timestamp, [entry])
        self.assertEqual(daily.build(self.day).stories, [])
        self.assertEqual([s.id for s in daily.build(self.before).stories], ["stable"])

    def test_interest_ranking_preserves_other_days_tokens(self) -> None:
        self.add("rust", text="rust")
        self.add("other-news")
        profile = {"topics": [{"key": "rust", "keywords": ["rust"], "label": "Rust", "score": 1.0}],
                   "windowStart": self.timestamp, "windowEnd": self.timestamp}
        with patch.dict(interest._TOKENIZED_ITEMS, {"other-day": (b"", set(), set())}), \
                patch.object(interest, "current_profile", return_value=profile):
            first = daily.build(self.day).stories[0]
            self.assertEqual(first.id, "rust")
            self.assertIn("Rust", first.reason)
            self.assertIn("other-day", interest._TOKENIZED_ITEMS)

    def test_daily_requires_more_than_an_incidental_mention(self) -> None:
        self.add("one", text="BLG blgame")
        self.add("two", text="BLG 对阵 T1，BLG 获胜")
        self.add("other-news")
        profile = {"topics": [{"key": "blg", "keywords": ["blg"], "label": "BLG", "score": 1.0,
                               "established": False}],
                   "windowStart": self.timestamp, "windowEnd": self.timestamp}
        with patch.object(interest, "current_profile", return_value=profile):
            weak = {s.id: s.reason for s in daily.build(self.day).stories}
            self.assertIsNone(weak["two"])
            profile["topics"][0]["established"] = True
            reasons = {s.id: s.reason for s in daily.build(self.day).stories}
        self.assertIsNone(reasons["one"])
        self.assertIn("BLG", reasons["two"])

    def test_short_topic_needs_title_body_and_multiple_signals(self) -> None:
        self.add("FS title", text="FS")
        self.add("FS alone")
        self.add("other-news")
        topic = {"key": "fs", "keywords": ["fs"], "label": "FS", "score": 1.0, "evidenceCount": 1}
        profile = {"topics": [topic], "windowStart": self.timestamp, "windowEnd": self.timestamp}
        with patch.object(interest, "current_profile", return_value=profile):
            self.assertFalse(any(s.reason for s in daily.build(self.day).stories))
            topic["evidenceCount"] = 2
            reasons = {s.id: s.reason for s in daily.build(self.day).stories}
        self.assertIsNone(reasons["FS alone"])
        self.assertIn("FS", reasons["FS title"])

    def test_share_link_does_not_imply_interest(self) -> None:
        link = "https://api.example.org/v3/bbs/app/api/view/share?api=widget&src=widget"
        text = f'冬促 <a href="{link}">查看折扣</a> {link}，游戏推荐'
        self.add("游戏折扣", text=text)
        self.add("API 版本发布", text="API v2 支持批处理")
        self.add("其他")
        topic = {"key": "api", "keywords": ["api"], "label": "API", "score": 1.0}
        profile = {"topics": [topic], "windowStart": self.timestamp, "windowEnd": self.timestamp}
        with patch.object(interest, "current_profile", return_value=profile):
            stories = {s.id: s for s in daily.build(self.day).stories}
        self.assertIsNone(stories["游戏折扣"].reason)
        self.assertIsNone(stories["API 版本发布"].reason)
        self.assertEqual(stories["游戏折扣"].summary, "冬促 查看折扣，游戏推荐")
        db.set_interest_preference("topic", "api", "follow")
        followed = {s.id: s for s in daily.build(self.day).stories}
        self.assertIsNone(followed["游戏折扣"].reason)
        self.assertIn("api", followed["API 版本发布"].reason.lower())
        rows = [{"id": "sale", "content": text}, {"id": "dev", "title": "API 发布"}]
        for action in ("follow", "block"):
            result = personalization.apply_preferences(rows, [{"value": "api", "action": action}])
            self.assertEqual(result[0]["_followed"], [])
            if action == "block":
                self.assertEqual(len(result), 1)
            else:
                self.assertEqual(result[1]["_followed"], ["api"])
        tokens = interest._tokenize_recommendation_candidates(rows, None, phrases=("view",))[0][0][2]
        self.assertFalse({"api", "widget", "share", "view"} & tokens)
        self.assertNotIn("api", semantic.body_embedding_text(rows[0]))

    def test_event_evidence_references_and_followup(self) -> None:
        self.enable_models()
        self.add("Widget Engine Beta", stamp=(self.now - timedelta(hours=2)).isoformat())
        self.add("Widget Engine Release", text="版本变化" * 55 + "旧插件需要手动迁移。")
        self.add("第二篇报道", "other", text="新版发布后插件要迁移。")
        self.add("【投票帖】本月最佳")
        self.add("私人选区", "web_monitor", text="不要发送的内容")
        brief = daily.build(self.day)
        self.assertEqual(len(brief.stories), 3)
        result = {"headline": "Widget Engine 发布", "text": "新版调整插件加载方式",
                  "impact": "使用旧插件的用户需要迁移", "caveat": "未给出迁移时限", "references": [1, 2]}
        with patch.object(daily, "chat_completion", new_callable=AsyncMock) as model:
            model.return_value = json.dumps({"insights": [result, result, dict(result, references=[3])]})
            path = f"/news/daily/insights?day={self.day}&revision={brief.revision}"
            report = self.client.post(path, headers=self.headers).json()
            sent = model.await_args.args[1][1]["content"]
            self.assertIn("旧插件需要手动迁移", sent)
            self.assertNotIn("私人选区", sent)
            self.assertNotIn("不要发送的内容", sent)
            self.assertNotIn("Widget Engine Beta", sent)
        self.assertTrue(report["generated"])
        self.assertEqual(len(report["insights"]), 1)
        self.assertEqual(report["insights"][0]["references"], [1, 2])
        insight = report["insights"][0]
        self.assertEqual(insight["text"], result["text"])
        self.assertNotIn("impact", insight)
        self.assertNotIn("caveat", insight)
        self.assertEqual(daily._parse_insights([dict(result, text=result["headline"])], brief.stories), [])
        self.assertNotIn("evidence", report["stories"][0])
        current = next(s for s in report["stories"] if s["id"] == "Widget Engine Release")
        self.assertEqual(current["related"]["title"], "Widget Engine Beta")
        db.set_interest_preference("topic", "beta", "block")
        with patch.object(interest, "rank_daily_items", wraps=interest.rank_daily_items) as rank:
            cached = daily.build(self.day)
            self.assertTrue(cached.generated)
            self.assertTrue(all(s.related is None for s in cached.stories))
            rank.assert_called_once()

    def save_prior(self, day: date, title: str, summary: str) -> None:
        source = DailyStory(id="prior", title=title, summary=summary, section="focus",
                            source="过去的来源", url="https://example.test/earlier")
        event = DailyInsight(headline=title, text=summary, references=[1])
        daily_archive._save(DailyBrief(day=str(day), revision="old", generated=True, canSummarize=True,
                                       stories=[source], insights=[event]), False)

    def test_prior_window_and_cache_only_use_published_events(self) -> None:
        self.enable_models()
        db.set_background_policy("all")
        self.add("小镇物语上线", text="正式推出完整游戏")
        before = daily.build(self.day)
        for delta in (-1, 0, 4):
            self.save_prior(self.day - timedelta(days=delta), "小镇物语上线", "正式推出完整游戏")
        self.assertEqual(daily.build(self.day).revision, before.revision)
        self.save_prior(self.day - timedelta(days=3), "小镇物语上线", "正式推出完整游戏")
        brief = daily.build(self.day)
        self.assertNotEqual(brief.revision, before.revision)
        self.assertEqual(len(brief.history), 1)
        self.assertNotIn("history", brief.model_dump())
        with patch.object(daily_history, "chat_completion", new_callable=AsyncMock) as judge, \
                patch.object(daily, "chat_completion", new_callable=AsyncMock) as editor:
            result = asyncio.run(daily.summarize(brief))
            self.assertEqual(result.stories, [])
            self.assertEqual(result.diagnostics["exactRepeats"], 1)
            self.assertTrue(daily.build(self.day).generated)
            judge.assert_not_awaited()
            editor.assert_not_awaited()
        db.set_background_policy("new")
        self.assertFalse(daily.build(self.day).history)
        db.set_background_policy("all")
        db.set_interest_preference("topic", "小镇物语", "block")
        self.assertFalse(daily.build(self.day).history)

    def test_reprint_removed_from_editor_and_fallback_and_progress_persisted(self) -> None:
        self.enable_models()
        db.set_background_policy("all")
        self.save_prior(self.before, "《飞鸟计划》开启预约", "游戏将于明年开放测试")
        self.add("《飞鸟计划》预约回顾", text="游戏今日仍然接受预约")
        self.add("《飞鸟计划》发布公告", "other", text="正式确认测试推迟到六月")
        self.add("监控选区", "web_monitor", "保密资料")
        brief = daily.build(self.day)

        async def judge(config: object, messages: list[dict]) -> str:
            body = messages[1]["content"]
            self.assertNotIn("保密资料", body)
            self.assertNotIn("example.test", body)
            self.assertNotIn("过去的来源", body)
            data = json.loads(body)
            self.assertEqual(len(data["today"]), 2)
            return json.dumps({"matches": [
                {"index": r["index"], "prior": 1, "quote": r["text"],
                 "kind": "repeat" if "回顾" in r["title"] else "progress"} for r in data["today"]]})

        with patch.object(daily_history, "chat_completion", judge), \
                patch.object(daily, "chat_completion", new_callable=AsyncMock) as editor:
            editor.return_value = '{"insights":[{"text":"新测试时间为六月","references":[1]}]}'
            result = asyncio.run(daily.generate(brief, automatic=False))
            materials = json.loads(editor.await_args.args[1][1]["content"])
            self.assertEqual(len(materials), 1)
            self.assertEqual(materials[0]["change"], "正式确认测试推迟到六月")
            self.assertEqual(result.diagnostics["crossDayRepeats"], 1)
            self.assertEqual(result.diagnostics["progressEvents"], 1)
            self.assertEqual([s.id for s in result.stories], ["《飞鸟计划》发布公告", "监控选区"])
            daily_archive._save(result, False)
            saved = daily_archive.read(self.day).brief
            self.assertEqual(saved.insights[0].previous.day, str(self.before))
            self.assertEqual(saved.insights[0].previous.url, "https://example.test/earlier")
            self.assertEqual(daily.build(self.day).insights, saved.insights)

    def test_unsupported_or_failed_history_judgment_keeps_the_story(self) -> None:
        self.enable_models()
        db.set_background_policy("all")
        self.save_prior(self.before, "AppBox 首次公开", "工具正式支持离线使用")
        self.add("AppBox 首次公开", text="工具正式支持离线使用，另有新功能")
        brief = daily.build(self.day, fresh=True)
        entry = {"index": 1, "prior": 1, "quote": "工具正式支持离线使用", "kind": "progress"}
        for matches in ([entry], [dict(entry, quote="没有给出这段话", kind="repeat")],
                        [dict(entry, prior=99, kind="repeat")], [entry, dict(entry, kind="repeat")]):
            with patch.object(daily_history, "chat_completion", return_value=json.dumps({"matches": matches})):
                self.assertFalse(asyncio.run(daily_history.review(brief)))
                self.assertIsNone(brief.shortlist[0].previous)
        with patch.object(daily_history, "chat_completion", side_effect=TimeoutError):
            self.assertFalse(asyncio.run(daily_history.review(brief)))
            self.assertEqual(brief.diagnostics["historyFailed"], 1)

    def test_history_excludes_monitor_and_uncited_material_and_paused_policy(self) -> None:
        self.enable_models()
        db.set_background_policy("all")
        self.save_prior(self.before, "ExampleKit 上线", "首次推出桌面版本")
        saved = daily_archive.read(self.before).brief
        saved.stories.append(saved.stories[0].model_copy(update={"id": "extra", "title": "未刊登"}))
        saved.stories.append(saved.stories[0].model_copy(update={"id": "hidden", "section": "monitors"}))
        saved.insights.append(DailyInsight(text="监控记录", references=[3]))
        saved.insights.append(DailyInsight(text="引用无效", references=[99]))
        with patch.object(daily_history, "reports", return_value=[saved]):
            history = daily_history.history(self.day)
            self.assertEqual(len(history), 1)
            self.assertEqual([s.id for s in history[0].sources], ["prior"])
        self.add("ExampleKit 上线", text="新增了远程控制功能")
        brief = daily.build(self.day)
        db.set_background_policy("off")
        with patch.object(daily_history, "chat_completion", new_callable=AsyncMock) as judge:
            self.assertFalse(asyncio.run(daily_history.review(brief)))
            judge.assert_not_awaited()

    def test_no_events_is_a_cached_result(self) -> None:
        self.enable_models()
        self.add("文章")
        brief = daily.build(self.day)
        path = f"/news/daily/insights?day={self.day}&revision={brief.revision}"
        with patch.object(daily, "chat_completion", new_callable=AsyncMock) as model:
            model.return_value = '{"insights":[]}'
            for _ in range(2):
                result = self.client.post(path, headers=self.headers).json()
                self.assertTrue(result["generated"])
                self.assertEqual(result["insights"], [])
            model.assert_awaited_once()

    def test_only_title_does_not_trigger_generation(self) -> None:
        self.enable_models()
        self.add("Rumour", text="Comments")
        brief = daily.build(self.day)
        self.assertEqual(brief.stories[0].summary, "")
        path = f"/news/daily/insights?day={self.day}&revision={brief.revision}"
        with patch.object(daily, "chat_completion", new_callable=AsyncMock) as model:
            result = self.client.post(path, headers=self.headers).json()
            self.assertEqual(result["insights"], [])
            model.assert_not_awaited()

    def test_repository_day_and_source_diversity(self) -> None:
        self.add("github-digest:repository", "github", "累计汇总")
        with db.connect() as connection:
            for title, day, historical in [("昨天", self.before, 0), ("今天", self.day, 0), ("补录", self.day, 1)]:
                connection.execute("""
                    INSERT INTO github_activity_events
                    (id,source_id,event_key,event_type,title,occurred_at,local_day,updated_at,is_historical)
                    VALUES (?,'github',?,'commit',?,?,?,?,?)
                """, (title, title, title, self.timestamp, day.isoformat(), self.timestamp, historical))
        for i in range(10):
            self.add(f"feed{i}")
        self.add("another", "other")
        items = daily.build(self.day).stories
        self.assertEqual(len(items), 7)
        self.assertIn("another", [s.id for s in items[:3]])
        self.assertEqual(items[-1].section, "projects")
        self.assertEqual(items[-1].summary, "今天")
        self.assertEqual(daily.build(self.before).stories[0].summary, "昨天")

    def enable_models(self) -> None:
        result = self.client.post("/config/sync", headers=self.headers, json={
            "modelConfig": {"model": "test", "baseURL": "https://example.test", "apiKey": "test"},
            "embedding": {"enabled": True, "apiKey": "test"},
        })
        self.assertEqual(result.status_code, 200, result.text)

    def test_model_switch_and_pause(self) -> None:
        self.enable_models()
        start = db.background_policy()
        self.assertEqual(db.background_status()["mode"], "new")
        self.enable_models()
        self.assertEqual(db.background_policy(), start)
        db.set_background_policy("off")
        self.enable_models()
        self.assertEqual(db.background_policy(), "off")
        model = self.client.get("/config", headers=self.headers).json()["modelConfig"]
        for enabled in (False, True):
            model["enabled"] = enabled
            response = self.client.post("/config/sync", headers=self.headers, json={"modelConfig": model})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(storage.get_model_config() is not None, enabled)
        self.assertEqual(storage.get_model_config().apiKey, "test")
        self.assertEqual(db.background_status()["mode"], "new")
        response = self.client.post("/config/sync", headers=self.headers, json={"embedding": {"enabled": False}})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(db.background_status()["mode"], "new")

    def test_main_model_only_daily(self) -> None:
        result = self.client.post("/config/sync", headers=self.headers, json={
            "modelConfig": {"model": "test", "baseURL": "https://example.test", "apiKey": "test"},
        })
        self.assertEqual(result.status_code, 200)
        self.add("alpha")
        self.add("beta")
        with patch.object(daily.semantic, "scores_for_candidates", new_callable=AsyncMock) as scores, \
                patch.object(daily, "chat_completion", new_callable=AsyncMock) as model:
            model.return_value = '{"insights":[{"text":"摘要","references":[1]}]}'
            report = self.client.get("/news/daily", headers=self.headers).json()
            self.assertTrue(report["autoGenerate"])
            path = f"/news/daily/insights?day={self.day}&revision={report['revision']}&automatic=true"
            response = self.client.post(path, headers=self.headers)
            self.assertEqual(response.status_code, 200, response.text)
            model.assert_awaited()
            scores.assert_not_awaited()

    def test_selection_quality_and_diversity(self):
        from services.news import daily_selection as ds
        for i in range(8):
            self.add(f"topic{i}", text="重复" * 100)
        self.add("guide", "other", "实测并对比了 3.0 版本，修复启动失败，有详细步骤。")
        pool = daily.build(self.day).shortlist
        guide = next(s for s in pool if s.id == "guide")
        self.assertGreater(ds.quality(guide), ds.quality(pool[-1]))
        for s in pool:
            if s != guide:
                s.interestTopic = "共同话题"
        self.assertIn(guide, ds.select(pool)[:3])
        self.assertEqual(len(ds.select(pool)), 6)
        narrow = {s.id: 0.2 for s in pool}
        narrow[guide.id] = 0
        self.assertNotIn(guide, ds.select(pool, ratings=narrow))
        guide.followed = True
        self.assertEqual(ds.select(pool, ratings=narrow)[0], guide)
        for scores in ([10], [True] * 9, [11] * 9):
            with self.assertRaises(ValueError):
                ds.parse_scores(pool, {"scores": scores})

    def test_automatic_reranks_shortlist_preserves_cache_and_private_data(self):
        self.enable_models()
        for i in range(9):
            self.add(f"item{i}")
        self.add("private", "web_monitor")
        brief = daily.build(self.day)
        target = brief.shortlist[-1]
        self.assertNotIn(target, brief.stories)
        path = f"/news/daily/insights?day={self.day}&revision={brief.revision}&automatic=true"
        with patch.object(daily, "_semantic_scores", side_effect=TimeoutError), \
                patch.object(daily, "chat_completion", new_callable=AsyncMock) as chat:
            chat.side_effect = [json.dumps({"scores": [1] * 8 + [10]}),
                                '{"insights":[{"text":"摘要","references":[1]}]}']
            result = self.client.post(path, headers=self.headers).json()
            self.assertEqual(result["stories"][0]["id"], target.id)
            self.assertEqual(len(result["stories"]), 7)
            self.assertEqual(result["stories"][-1]["id"], "private")
            self.assertNotIn("shortlist", result)
            for call in chat.await_args_list:
                self.assertNotIn("private", call.args[1][1]["content"])
            cached = daily.build(self.day)
            self.assertEqual(cached.stories[0].id, target.id)
            self.assertEqual(cached.insights[0].references, [1])
            self.assertEqual(chat.await_count, 2)

    def test_large_pool_batch_failure_and_refill_references(self) -> None:
        self.enable_models()
        db.set_background_policy("all")
        for i in range(78):
            self.add(f"工具{i}发布新版本", "rss" if i % 2 else "other", text=f"新增导出功能，修复第{i}个错误")
        self.add("private", "web_monitor", text="私人内容")
        self.add("转发抽奖免费领")
        brief = daily.build(self.day, fresh=True)
        self.assertEqual(len(brief.shortlist), 60)
        self.assertEqual(brief.diagnostics["noise"], 1)
        seen: list[list[dict]] = []
        batches: list[int] = []

        async def editor(config: object, messages: list[dict]) -> str:
            data = json.loads(messages[-1]["content"])
            self.assertNotIn("private", messages[-1]["content"])
            if "scores" in messages[0]["content"]:
                batches.append(len(data))
                if len(batches) == 1:
                    return '{"scores":[]}'
                return json.dumps({"scores": [8] * len(data)})
            if not seen:
                seen.append(data)
                return json.dumps({"insights": [
                    {"headline": "首轮事件", "text": "合并两篇报道", "references": [12, 1]},
                    {"text": "错误编号", "references": [99]},
                    {"text": "重复引用", "references": [1]}]})
            self.assertEqual(data["alreadyCovered"], ["首轮事件"])
            seen.append(data["materials"])
            return json.dumps({"insights": [
                {"headline": "首轮事件", "text": "跨批重复", "references": [1]},
                {"headline": "新事件", "text": "新消息", "references": [7]}]})

        with patch.object(daily, "_semantic_scores", return_value={}), patch.object(daily, "chat_completion", editor):
            result = asyncio.run(daily.generate(brief, automatic=True, fresh=True))
        self.assertEqual(batches, [20, 20, 20])
        self.assertEqual([len(batch) for batch in seen], [18, 12])
        self.assertEqual(len({entry["title"] for batch in seen for entry in batch}), 30)
        self.assertEqual(result.diagnostics["failedBatches"], 1)
        self.assertEqual(result.diagnostics["duplicates"], 2)
        self.assertEqual(result.diagnostics["invalidRefs"], 1)
        self.assertEqual(result.diagnostics["events"], 2)
        self.assertEqual(result.stories[-1].id, "private")
        cited = [[result.stories[i-1].title for i in item.references] for item in result.insights]
        self.assertEqual(cited, [[seen[0][11]["title"], seen[0][0]["title"]], [seen[1][6]["title"]]])

    def test_full_editor_can_replace_repeated_source_without_breaking_citations(self) -> None:
        self.enable_models()
        for i in range(22):
            self.add(f"产品{i}发布", text="推出新版，提供离线检索")
        brief = daily.build(self.day, fresh=True)
        pool = brief.shortlist
        for i, s in enumerate(pool):
            s.source = "同名订阅"
            s.sourceId = "本地订阅" + ("甲" if i < 17 else str(i))
            s.rating = .8
        pool[7].followed = True
        pool[18].rating = .4
        pool[19].reduced = True
        first = [{"text": f"首轮{i}", "references": [i]} for i in range(1, 9)]
        first[0]["references"].append(18)
        with patch.object(daily, "chat_completion", new_callable=AsyncMock) as model:
            model.side_effect = [json.dumps({"insights": first}), json.dumps({"insights": [
                {"text": "补充甲", "references": [2]}, {"text": "补充乙", "references": [1]}]})]
            result = asyncio.run(daily.summarize(brief))
        sent = model.await_args_list[0].args[1][-1]["content"]
        self.assertNotIn("本地订阅", sent)
        self.assertNotIn("同名订阅", sent)
        materials = json.loads(sent)
        for field in ("feed", "platform"):
            self.assertEqual(materials[0][field], materials[1][field])
            self.assertNotEqual(materials[0][field], materials[-1][field])
        second = json.loads(model.await_args_list[1].args[1][-1]["content"])
        self.assertEqual(len(second["alreadyCovered"]), 8)
        self.assertEqual([s["title"] for s in second["materials"]], [s.title for s in pool[20:]])
        self.assertEqual(len(result.insights), 8)
        self.assertEqual(result.diagnostics["eventSources"], 3)
        self.assertEqual(result.diagnostics["maxPerSource"], 6)
        citations = {e.text: [result.stories[i-1].id for i in e.references] for e in result.insights}
        self.assertEqual(citations["首轮1"], [pool[0].id, pool[17].id])
        self.assertIn("首轮8", citations)
        self.assertEqual(citations["补充甲"], [pool[21].id])
        self.assertEqual(citations["补充乙"], [pool[20].id])
        self.assertNotIn("sourceId", result.stories[0].model_dump())
        self.assertNotIn("rating", result.stories[0].model_dump())

    def test_reconsider_unused_first_pass_without_reusing_merged_evidence(self) -> None:
        self.enable_models()
        for i in range(8):
            self.add(f"工具{i}发布")
        brief = daily.build(self.day, fresh=True)
        for s, feed in zip(brief.shortlist, "AABCDEEF", strict=True):
            s.sourceId = feed
            s.rating = .7
        brief.shortlist[-1].rating = .3
        first = [{"text": f"事件{i}", "references": [i]} for i in range(1, 6)]
        first[0]["references"].append(6)
        with patch.object(daily, "chat_completion", new_callable=AsyncMock) as model:
            model.side_effect = [json.dumps({"insights": first}),
                                 '{"insights":[{"text":"其他报道","references":[1]}]}']
            result = asyncio.run(daily.summarize(brief))
        second = json.loads(model.await_args_list[1].args[1][-1]["content"])
        self.assertEqual([s["title"] for s in second["materials"]], [brief.shortlist[6].title])
        self.assertEqual(result.diagnostics["firstSources"], 4)
        self.assertEqual(result.diagnostics["eventSources"], 5)
        self.assertEqual(len({s.id for s in result.stories}), len(result.stories))
        self.assertEqual(result.stories[result.insights[-1].references[0]-1].id, brief.shortlist[6].id)

    def test_no_alternative_or_failed_refill_keeps_single_source_events(self) -> None:
        self.enable_models()
        for i in range(20):
            self.add(f"产品{i}发布", text="推出新版，提供离线检索")
        answer = json.dumps({"insights": [{"text": f"消息{i}", "references": [i]} for i in range(1, 7)]})
        for alternative in (False, True):
            brief = daily.build(self.day, fresh=True)
            if alternative:
                brief.shortlist[-1].sourceId = "另一个来源"
            with patch.object(daily, "chat_completion", new_callable=AsyncMock) as model:
                model.side_effect = [answer, TimeoutError()]
                result = asyncio.run(daily.summarize(brief))
            self.assertEqual(model.await_count, 2 if alternative else 1)
            self.assertEqual("refillFailed" in result.diagnostics, alternative)
            self.assertEqual(result.diagnostics["maxPerSource"], 6)
            self.assertEqual(len(result.insights), 6)

    def test_daily_themes_are_bounded_and_independent_of_interests(self) -> None:
        from services.news import daily_selection as ds

        for i in range(5):
            self.add(f"文章{i}")
        pool = daily.build(self.day).shortlist
        for s in pool:
            s.interestTopic = "共同兴趣"
        response = {"scores": [8] * len(pool), "themes": [1, True, 99, -1, "任意标签"]}
        self.assertEqual(ds.parse_themes(pool, response), {pool[0].id: ds.THEMES[1]})
        response["themes"] = [1]
        self.assertEqual(ds.parse_themes(pool, response), {})
        self.assertEqual(len(ds.parse_scores(pool, response)), len(pool))
        for s in pool:
            s.dailyTheme = "游戏"
        pool[-1].dailyTheme = "安全与隐私"
        self.assertIn(pool[-1], ds.select(pool)[:2])
        self.assertNotIn("dailyTheme", pool[-1].model_dump())

    def test_theme_refill_even_when_five_feeds_already_covered(self) -> None:
        self.enable_models()
        db.set_background_policy("all")
        for i in range(8):
            self.add(f"新闻{i}", text="更新了功能，详见公告")
        brief = daily.build(self.day, fresh=True)
        pool = brief.shortlist
        for s, feed in zip(pool, "ABCDEBCA", strict=True):
            s.sourceId = feed
        pool[0].followed = True
        selected = [s.id for s in pool[:5]]
        batches = []

        async def model(config: object, messages: list[dict]) -> str:
            data = json.loads(messages[-1]["content"])
            if "scores" in messages[0]["content"]:
                return json.dumps({"scores": [8] * 7 + [4], "themes": [1, 1, 1, 6, 4, 7, 5, 3]})
            if isinstance(data, list):
                batches.append(data)
                refs = {s["title"]: s["index"] for s in data}
                return json.dumps({"insights": [{"text": "简报" + key, "references": [refs[key]]}
                                                for key in selected]})
            batches.append(data["materials"])
            return json.dumps({"insights": [{"text": "补充" + s["title"], "references": [s["index"]]}
                                            for s in data["materials"]]})

        with patch.object(daily, "_semantic_scores", return_value={}), patch.object(daily, "chat_completion", model):
            result = asyncio.run(daily.generate(brief, automatic=True, fresh=True))
        self.assertEqual(len(batches), 2)
        self.assertEqual({s["theme"] for s in batches[1]}, {"影视与文化", "安全与隐私"})
        self.assertEqual(result.diagnostics["firstThemes"], 3)
        self.assertEqual(result.diagnostics["eventThemes"], 5)
        self.assertEqual(result.diagnostics["eventSources"], 5)
        self.assertEqual(result.diagnostics["maxPerTheme"], 1)
        self.assertEqual(len(result.insights), 5)
        self.assertIn(pool[0].id, {s.id for s in result.stories})
        for e in result.insights:
            self.assertEqual(result.stories[e.references[0]-1].id, e.text[2:])

    def test_short_first_pass_revisits_unquoted_themes_before_more_of_same(self) -> None:
        self.enable_models()
        for i in range(22):
            self.add(f"消息{i}")
        brief = daily.build(self.day, fresh=True)
        pool = brief.shortlist
        for s in pool:
            s.dailyTheme = "开发工具与基础设施"
            s.rating = .8
        for s, theme in zip(pool[-3:], ["游戏", "安全与隐私", "硬件与设备"], strict=True):
            s.sourceId = s.id
            s.dailyTheme = theme
        calls = []

        async def model(config: object, messages: list[dict]) -> str:
            data = json.loads(messages[-1]["content"])
            if isinstance(data, list):
                calls.append(data)
                chosen = [s for s in data if s["theme"] == pool[0].dailyTheme][:2]
            else:
                calls.append(data["materials"])
                chosen = data["materials"]
            return json.dumps({"insights": [{"text": s["title"] + "有变化", "references": [s["index"]]}
                                            for s in chosen]})

        with patch.object(daily, "chat_completion", model):
            result = asyncio.run(daily.summarize(brief))
        self.assertEqual(len(calls), 2)
        self.assertEqual(len({s["theme"] for s in calls[0]}), 4)
        self.assertEqual({s["title"] for s in calls[1]}, {s.id for s in pool[-3:]})
        self.assertEqual(result.diagnostics["firstEvents"], 2)
        self.assertEqual(result.diagnostics["events"], 5)
        self.assertEqual(result.diagnostics["eventThemes"], 4)
        self.assertEqual(result.diagnostics["maxPerTheme"], 2)

    def test_new_theme_can_fill_a_free_slot_without_costing_a_source(self) -> None:
        self.enable_models()
        for i in range(6):
            self.add(f"资料{i}")
        brief = daily.build(self.day, fresh=True)
        for story, feed, theme in zip(brief.shortlist, "ABCDEE",
                                      ["游戏", "游戏", "开发工具与基础设施", "安全与隐私", "硬件与设备", "影视与文化"],
                                      strict=True):
            story.sourceId = feed
            story.dailyTheme = theme
            story.rating = .8
        first = [{"text": f"消息{i}", "references": [i]} for i in range(1, 6)]
        with patch.object(daily, "chat_completion", new_callable=AsyncMock) as model:
            model.side_effect = [json.dumps({"insights": first}),
                                 '{"insights":[{"text":"电影定档","references":[1]}]}']
            result = asyncio.run(daily.summarize(brief))
        self.assertIn("影视与文化", model.await_args_list[1].args[1][0]["content"])
        self.assertEqual(len(result.insights), 6)
        self.assertEqual(result.diagnostics["balanceExcluded"], 0)
        self.assertEqual(result.diagnostics["eventThemes"], 5)
        self.assertEqual(result.diagnostics["eventSources"], 5)
        self.assertEqual(result.insights[-1].references, [6])

    def test_no_theme_refill_for_unclassified_or_weak_alternatives(self) -> None:
        from services.news import daily_selection as ds

        for i in range(9):
            self.add(f"新闻{i}")
        pool = daily.build(self.day).shortlist
        for i, s in enumerate(pool):
            s.sourceId = str(i % 5)
            s.dailyTheme = "游戏"
            s.rating = .9
        pool[6].dailyTheme = ""
        pool[7].dailyTheme = "硬件与设备"
        pool[7].rating = .4
        pool[8].dailyTheme = "安全与隐私"
        pool[8].reduced = True
        self.assertFalse(ds.alternatives(pool[5:], pool[:5])[0])

    def test_rss_details_are_bounded_and_exclude_personal_links(self) -> None:
        self.enable_models()
        db.create_source("tieba", "https://tieba.test", "讨论", self.timestamp, "tieba")
        for i in range(5):
            self.add(f"Show HN: Widget Engine {i}", text="Comments", url=f"https://example.test/{i}")
        self.add("Show HN: private", text="Comments", url="https://example.test/?token=hidden")
        self.add("Show HN: 监控", "web_monitor", text="Comments")
        self.add("Show HN: 社区", "tieba", text="Comments")
        brief = daily.build(self.day)
        with patch("services.news.monitors.fetch_public_detail", new_callable=AsyncMock) as fetch:
            fetch.side_effect = [TimeoutError(), "Widget Engine " * 20, "请完成人机验证" * 40]
            asyncio.run(daily._enrich(brief.shortlist, brief.diagnostics))
            self.assertEqual(fetch.await_count, 3)
            for call in fetch.await_args_list:
                self.assertRegex(call.args[0], r"^https://example.test/[0-4]$")
            self.assertEqual(brief.diagnostics["detailsRead"], 1)

    def test_broken_editor_json_retries_once_and_keeps_reference(self) -> None:
        self.enable_models()
        self.add("示例更新", text="功能发布说明" * 150)
        brief = daily.build(self.day)
        with patch.object(daily, "chat_completion", new_callable=AsyncMock) as model:
            model.side_effect = ['{"insights":[', '{"insights":[{"text":"增加新功能","references":[1]}]}']
            result = asyncio.run(daily.summarize(brief))
            self.assertEqual(result.diagnostics["formatRetries"], 1)
            self.assertEqual(result.insights[0].references, [1])
            self.assertEqual(model.await_count, 2)
            self.assertLess(len(model.await_args_list[1].args[1][1]["content"]),
                            len(model.await_args_list[0].args[1][1]["content"]))

    def test_focus_refill_counts_merged_events_and_projects_separately(self) -> None:
        self.enable_models()
        for i in range(16):
            self.add(f"产品{i}发布")
        self.add("仓库更新", "github")
        brief = daily.build(self.day)
        for i, story in enumerate(brief.shortlist):
            story.sourceId = str(i)
            story.rating = .8
        first = [{"text": f"事件{i}", "references": [i]} for i in (1, 2, 3, 4, 17)]
        first[0]["references"].append(5)
        with patch.object(daily, "chat_completion", new_callable=AsyncMock) as model:
            model.side_effect = [json.dumps({"insights": first}),
                                 '{"insights":[{"text":"新进展","references":[1]}]}']
            result = asyncio.run(daily.summarize(brief))
        self.assertEqual(result.diagnostics["focusItems"], 10)
        self.assertEqual(len(result.insights), 6)
        self.assertEqual(sum(s.section == "focus" for s in result.stories), 11)
        self.assertEqual(result.stories[result.insights[4].references[0]-1].section, "projects")
        self.assertEqual(len({s.id for s in result.stories}), len(result.stories))

    def test_event_limit_and_invalid_first_pass(self) -> None:
        self.enable_models()
        for i in range(30):
            self.add(f"产品{i}发布")
        brief = daily.build(self.day)
        reserve = brief.shortlist[18:]
        with patch.object(daily, "chat_completion", new_callable=AsyncMock) as model:
            model.side_effect = ['{"insights":[{"text":"错误引用","references":[999]}]}',
                                 json.dumps({"insights": [{"text": f"变化{i}", "references": [i]}
                                                          for i in range(1, 10)]})]
            result = asyncio.run(daily.summarize(brief))
        self.assertEqual(result.diagnostics["invalidFirstPass"], 1)
        self.assertEqual(result.diagnostics["overLimit"], 1)
        self.assertEqual(len(result.insights), 8)
        self.assertEqual([s.id for s in result.stories], [s.id for s in reserve[:8]])
        self.assertEqual([s.references for s in result.insights], [[i] for i in range(1, 9)])

    def test_local_signal_prioritizes_concrete_change(self) -> None:
        from services.news import daily_selection as ds
        self.add("开源工具发布 3.0", text="支持离线阅读")
        self.add("大家觉得好用吗？", text="这是长篇讨论，2025年的版本，原因和方法。" * 90)
        brief = daily.build(self.day, fresh=True)
        self.assertEqual(brief.stories[0].title, "开源工具发布 3.0")
        self.assertGreater(ds.quality(brief.stories[0]), ds.quality(brief.stories[1]))

    def test_automatic_order_failure_keeps_local_stories(self) -> None:
        self.enable_models()
        self.add("local")
        brief = daily.build(self.day)
        path = f"/news/daily/insights?day={self.day}&revision={brief.revision}&automatic=true"
        with patch.object(daily, "_order_today", side_effect=TimeoutError), \
                patch.object(daily, "chat_completion", new_callable=AsyncMock) as model:
            model.return_value = '{"insights":[{"text":"摘要","references":[1]}]}'
            result = self.client.post(path, headers=self.headers).json()
        self.assertEqual(result["stories"][0]["id"], "local")
        self.assertEqual(result["insights"][0]["references"], [1])

    def test_automatic_today_only_and_cached(self) -> None:
        self.enable_models()
        self.add("private", "web_monitor")
        self.add("alpha")
        self.add("beta")
        self.add("old", stamp=self.now.replace(year=self.now.year - 1).isoformat())
        profile = {"topics": [{"key": "rust", "label": "rust", "keywords": ["rust"], "score": 2}],
                   "windowStart": self.timestamp, "windowEnd": self.timestamp}
        with patch.object(interest, "current_profile", return_value=profile), \
                patch.object(daily.semantic, "scores_for_candidates", new_callable=AsyncMock) as scores, \
                patch.object(daily, "chat_completion", new_callable=AsyncMock) as model:
            scores.return_value = {"alpha": {"positive_score": 0.9}}
            model.return_value = '{"insights":[{"text":"摘要","references":[1]}]}'
            report = self.client.get("/news/daily", headers=self.headers).json()
            self.assertTrue(report["autoGenerate"])
            self.assertFalse(daily.build(self.before).autoGenerate)
            model.assert_not_awaited()
            path = f"/news/daily/insights?day={self.day}&revision={report['revision']}&automatic=true"
            for _ in range(2):
                response = self.client.post(path, headers=self.headers)
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(response.json()["stories"][0]["id"], "alpha")
            model.assert_awaited_once()
            self.assertEqual({r["id"] for r in scores.await_args.args[2]}, {"alpha", "beta"})
            self.assertNotIn("private", model.await_args.args[1][1]["content"])
            db.set_background_policy("off")
            scores.reset_mock()
            self.assertFalse(self.client.post(path, headers=self.headers).json()["autoGenerate"])
            scores.assert_not_awaited()
            model.assert_awaited_once()

    def test_insights_references_privacy_and_cache(self) -> None:
        self.add("private", "web_monitor", "私人更新\n\n判断依据：私人依据")
        config = SimpleNamespace(apiKey="test", model="test", baseURL="https://example.test")
        with patch.object(storage, "get_model_config", return_value=config), \
                patch("services.news.daily.chat_completion", new_callable=AsyncMock) as model:
            only = daily.build(self.day)
            self.assertFalse(only.canSummarize)
            self.assertEqual(only.stories[0].summary, "私人更新")
            self.add("public")
            report = daily.build(self.day)
            path = f"/news/daily/insights?day={self.day}&revision={report.revision}"
            model.return_value = '{"insights":[{"text":"错误引用","references":[2]}]}'
            self.assertEqual(self.client.post(path, headers=self.headers).status_code, 502)
            self.assertFalse(daily.build(self.day).insights)
            model.return_value = '{"insights":[{"text":"重点","references":[1,1]}]}'
            response = self.client.post(path, headers=self.headers)
            self.assertEqual(response.json()["insights"][0]["references"], [1])
            self.assertEqual(response.json()["insights"][0]["text"], "重点")
            sent = json.loads(model.await_args.args[1][1]["content"])
            self.assertEqual(sent, [{"index": 1, "title": "public", "summary": "正文", "channel": "订阅文章"}])
            self.assertTrue(daily.build(self.day).insights)
            self.client.post(path, headers=self.headers)
            self.add("new")
            self.assertFalse(daily.build(self.day).insights)
            self.assertEqual(self.client.post(path, headers=self.headers).status_code, 409)
            self.assertEqual(model.await_count, 2)
