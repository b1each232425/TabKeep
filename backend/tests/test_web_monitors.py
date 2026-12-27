import tempfile
import unittest
import asyncio
import json
from pathlib import Path
from unittest.mock import AsyncMock, patch

from schemas.config import ModelConfig
from services.news import db, monitors


class WebMonitorTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1])
        self.addCleanup(self.temp.cleanup)
        path = patch.object(db, "get_db_path", return_value=Path(self.temp.name) / "news.db")
        path.start()
        self.addCleanup(path.stop)
        auth = patch.object(monitors, "require_api_token")
        auth.start()
        self.addCleanup(auth.stop)
        db.init_db()
        monitors.init()

    def create(self, **values):
        config = monitors.Config(url="https://example.org/", **values)
        result = monitors.create(monitors.Setup(config=config, rows=[{"text": "original"}]))
        self.id = result["id"]
        self.client = config.client
        self.assertEqual(db.list_items(None, 100, 0, ["web_monitor"])[1], 0)

    def next_job(self):
        monitors.control(self.id, "check")
        jobs = monitors.lease(self.client)
        self.assertEqual(len(jobs), 1)
        return jobs[0]

    def submit(self, *texts):
        monitors.complete(self.next_job(), [{"text": text} for text in texts])

    def count(self):
        return db.list_items(None, 100, 0, ["web_monitor"])[1]

    def start_counter(self, **kwargs):
        cfg = monitors.Config(
            url="https://example.org/model", name="模型", mode="counter", client="edge",
            selector="#downloads", intelligent=True, intent="下载量每增加20就提醒一次",
            counter={"label": "下载量", "step": 20, "signal": "label"}, **kwargs,
        )
        setup = monitors.Setup(config=cfg, rows=[{"text": "116"}])
        self.assertEqual(monitors.preview_selection(setup)[0]["text"], "116")
        self.id = monitors.create(setup)["id"]
        self.client = cfg.client

    def test_price_crossing_and_reentry(self) -> None:
        cfg = monitors.Config(
            url="https://example.org/game", name="游戏", mode="counter", client="edge",
            selector="#price", intelligent=True, intent="价格低于99.9元提醒我",
            counter={"label": "价格", "step": 99.9, "signal": "manual", "unit": "¥", "op": "lt"},
        )
        setup = monitors.Setup(config=cfg, rows=[{"text": "120.50"}])
        self.assertIn("低于¥99.9", monitors.preview_selection(setup)[0]["condition"])
        self.id = monitors.create(setup)["id"]
        self.client = cfg.client
        for value, count in [("99.9", 0), ("99.89", 1), ("80", 1), ("100", 1), ("98", 2)]:
            self.submit(value)
            self.assertEqual(self.count(), count)
        self.assertTrue(all(e["model"] == "local-metric" for e in monitors.events(self.id)))

    def test_decimal_steps_and_thresholds(self) -> None:
        cfg = monitors.Config(url="https://example.org/", mode="counter", twice=True,
                              counter={"label": "好评率", "step": 0.1, "signal": "label", "unit": "%", "op": "down"})
        before = {"text": "90.3"}
        now = {"text": "89.99"}
        self.assertEqual(monitors._counter_change(cfg, before, now, []), (True, []))
        _, events = monitors._counter_change(cfg, before, now, [{"text": "90.1"}])
        self.assertEqual(now["milestone"], "90.1")
        self.assertIn("90%", events[0]["content"])
        for op, hits in [("ge", True), ("le", True), ("gt", False), ("lt", False)]:
            cfg.counter.op = op
            old = {"text": "0" if op in ("ge", "gt") else "1"}
            self.assertEqual(monitors._counter_change(cfg, old, {"text": "0.1"}, []), (hits, []))
            _, events = monitors._counter_change(cfg, old, {"text": "0.1"}, [{"text": "0.1"}])
            self.assertEqual(bool(events), hits)

    def test_counter_remembers_milestones_between_checks(self):
        self.start_counter()
        for value in ("119", "134", "135", "1.2K"):
            self.submit(value)
        self.assertEqual(self.count(), 0)
        self.assertEqual(monitors.checks(self.id)["current"]["samples"][0]["values"], {"下载量": "135", "下次提醒": "136"})
        self.submit("136")
        self.assertEqual(self.count(), 1)
        for value in ("136", "100", "136", "155"):
            self.submit(value)
        self.assertEqual(self.count(), 1)
        self.submit("181")
        self.assertEqual(self.count(), 2)
        self.submit("195")
        self.assertEqual(self.count(), 2)
        self.submit("196")
        self.assertEqual(self.count(), 3)
        self.assertTrue(all(e["model"] == "local-metric" for e in monitors.events(self.id)))
        with db.connect() as c:
            messages = [row[0] for row in c.execute("SELECT message FROM watch_notices ORDER BY rowid")]
            self.assertEqual(len(messages), 3)
            self.assertIn("136", messages[0])
            self.assertIn("196", messages[1])
            self.assertFalse(c.execute("SELECT 1 FROM news_agent_tasks WHERE source_id=?", (self.id,)).fetchone())

    def test_counter_requires_confirmed_integer_and_keeps_notification_preference(self):
        self.start_counter(twice=True, notify=False)
        self.submit("136")
        self.submit("130")
        self.submit("136", "156")
        self.assertEqual(self.count(), 0)
        self.submit("137")
        self.assertEqual(self.count(), 0)
        self.submit("142")
        self.assertEqual(self.count(), 1)
        with db.connect() as c:
            self.assertFalse(c.execute("SELECT 1 FROM watch_notices").fetchone())
        cfg = monitors.Config(**monitors.listing()[0]["config"])
        cfg.intent = "下载量每增加100就提醒一次"
        with self.assertRaises(monitors.HTTPException):
            monitors.control(self.id, "edit", cfg)

    def test_counter_needs_consecutive_samples_after_failed_check(self) -> None:
        self.start_counter(twice=True)
        self.submit("137")
        self.submit("141")
        self.assertEqual(len(monitors.poll("edge")["notices"]), 1)
        self.submit("156")
        self.assertTrue(monitors.listing()[0]["confirming"])

        monitors.complete(self.next_job(), error="页面未能稳定加载")
        self.assertFalse(monitors.listing()[0]["confirming"])
        self.assertEqual(monitors.checks(self.id)["current"]["samples"][0]["values"]["下次提醒"], "156")
        self.submit("157")
        self.assertEqual(self.count(), 1)
        self.assertEqual(monitors.poll("edge")["notices"], [])
        self.submit("160")
        self.assertEqual(self.count(), 2)
        self.assertEqual(len(monitors.poll("edge")["notices"]), 1)
        self.assertEqual(monitors.checks(self.id)["current"]["samples"][0]["values"]["下次提醒"], "176")

    def test_checks_keep_values_separate_from_decisions_and_old_logs(self) -> None:
        self.create(client="edge", intelligent=True, mode="list", intent="Work 12 浏览量超过10",
                    list_fields=["field:浏览量"])
        rows = [{"text": f"Work {i}", "url": f"https://example.org/{i}", "id":"",
                 "field:浏览量": str(i), "likes": "700"} for i in range(10, 14)]
        with db.connect() as conn:
            conn.execute("UPDATE watches SET base=? WHERE id=?", (monitors.pack(rows), self.id))
            conn.execute("INSERT INTO watch_log(source,stamp,result) VALUES (?,1,'0 条更新')", (self.id,))
        monitors.init()
        monitors.complete(self.next_job(), rows)
        self.assertEqual(monitors.events(self.id), [])
        monitors.complete(self.next_job(), error="页面未能稳定加载")
        rows[2]["field:浏览量"] = "13"
        monitors.complete(self.next_job(), rows)
        result = monitors.checks(self.id)
        updates, failure, unchanged, legacy = result["records"]
        self.assertEqual(unchanged["result"], "未发现变化")
        self.assertEqual(unchanged["observation"]["samples"], [{"title":"Work 12","values":{"浏览量":"12"}}])
        self.assertIsNone(failure["observation"])
        self.assertIn("页面未能稳定加载", failure["result"])
        self.assertIsNone(legacy["observation"])
        self.assertEqual(updates["observation"]["samples"][0]["values"], {"浏览量":"13"})
        self.assertEqual(result["current"], updates["observation"])
        self.assertEqual(len(monitors.checks(self.id, 1)["records"]), 1)
        self.assertEqual(len(monitors.events(self.id)), 1)

    def test_paused_monitor_retains_alert_without_model_task(self) -> None:
        self.create(intelligent=True, intent="关注更新")
        self.submit("有新公告")
        self.assertEqual(self.count(), 1)
        self.assertEqual(db.background_status()["queued"], 0)
        self.assertEqual(monitors.events(self.id)[0]["decision"], "uncertain")

    def test_explicit_view_change_is_local_and_batched(self) -> None:
        db.set_background_policy("all")
        self.create(intelligent=True, mode="list", intent="任一作品浏览量产生改变就通知我",
                    list_fields=["field:浏览量", "bookmarks", "new_item"])
        rows = [{"text": str(i), "url": f"https://example.org/{i}",
                 "field:浏览量": "1,200", "bookmarks": "5"} for i in range(3)]
        with db.connect() as c:
            c.execute("UPDATE watches SET base=? WHERE id=?", (monitors.pack(rows), self.id))
        rows[0]["field:浏览量"] = "1,201"
        rows[1]["field:浏览量"] = "999"
        rows[2]["bookmarks"] = "6"
        monitors.complete(self.next_job(), rows)
        self.assertEqual(db.background_status()["queued"], 0)
        task = monitors.listing()[0]
        self.assertEqual((task["detected"], task["notified"], task["ignored"]), (3, 2, 1))
        items, count = db.list_items(None, 50, 0, ["web_monitor"], monitor_scope="current")
        self.assertEqual(count, 1)
        self.assertEqual(db.count_items(), 0)
        self.assertIn("1,200 → 1,201", items[0]["content"])
        self.assertNotIn("收藏数", items[0]["content"])
        self.assertEqual(len(monitors.poll("edge")["notices"]), 1)
        monitors.control(self.id, "delete")
        self.assertEqual(db.list_items(None, 10, 0, ["web_monitor"], monitor_scope="current")[1], 0)
        self.assertEqual(db.list_items(None, 10, 0, ["web_monitor"], monitor_scope="stopped")[1], 1)
        self.assertEqual(db.count_items(), 0)

    def test_recheck_ignored_metrics_is_scoped_and_idempotent(self) -> None:
        self.create(mode="list", intelligent=True, intent="任一作品浏览量改变就通知我")
        with db.connect() as c:
            for key, content in [("a", "作品A\n浏览量：125 → 126"), ("b", "作品B\n收藏数：1 → 2")]:
                c.execute("""INSERT INTO watch_events(id,source,event_type,title,url,content,status,decision,created_at)
                             VALUES(?,?,'item_changed','旧标题','https://example.org/',?,'ignored','ignore',?)""",
                          (key, self.id, content, monitors.now()))
        self.assertEqual(monitors.recheck(self.id, ["a","b","a"])["notified"], 1)
        self.assertEqual(monitors.recheck(self.id, ["a","b"])["notified"], 0)
        self.assertEqual(self.count(), 1)
        self.assertEqual(len(monitors.poll("edge")["notices"]), 1)
        self.assertEqual(len(monitors.poll("edge")["notices"]), 0)
        self.assertIn("作品A", db.list_items(None, 10, 0)[0][0]["title"])
        self.assertEqual(monitors.listing()[0]["ignored"], 1)

    def test_price_crossing_only_and_no_system_notification(self) -> None:
        self.create(mode="list", intelligent=True, intent="价格低于100元时提醒我", notify=False)
        row = {"text": "商品", "url": "https://example.org/p", "price": "￥100"}
        with db.connect() as c:
            c.execute("UPDATE watches SET base=? WHERE id=?", (monitors.pack([row]), self.id))
        for price in ("￥99.90", "￥90", "￥110", "￥100"):
            monitors.complete(self.next_job(), [dict(row, price=price)])
        self.assertEqual(self.count(), 1)
        self.assertEqual(monitors.poll("edge")["notices"], [])
        self.assertEqual(monitors.listing()[0]["ignored"], 3)

    def test_complex_intent_still_uses_model(self) -> None:
        db.set_background_policy("all")
        self.create(mode="list", intelligent=True, intent="仅当浏览量变化且评论提及合作时通知我")
        self.submit("新作品")
        self.assertEqual(monitors.events(self.id)[0]["status"], "pending")

    def test_conflicting_bindings_warn_without_discarding_changes(self) -> None:
        row = {"text":"作品", "url":"https://example.org/1", "field:浏览量":"125"}
        sources = []
        for path in ("span:1", "span:2"):
            cfg = monitors.Config(url="https://example.org/", mode="list", intelligent=True,
                                  intent="任一作品浏览量改变就通知我", list_rule={
                                      "parent": [], "item": "article", "title": {"path": ["a"]},
                                      "metrics": {"field:浏览量": {"path": [path], "basis": "user"}},
                                  })
            sources.append(monitors.create(monitors.Setup(config=cfg, rows=[row]))["id"])
        self.assertTrue(all("浏览量" in t["binding_warning"] for t in monitors.listing()))
        monitors.control(sources[0], "check")
        monitors.complete(monitors.lease("")[0], [dict(row, **{"field:浏览量":"126"})])
        self.assertIn("待核对", db.list_items(sources[0], 10, 0)[0][0]["title"])
        self.assertIn("待核对", monitors.poll("edge")["notices"][0]["notice"])
        monitors.control(sources[1], "pause")
        active = next(t for t in monitors.listing() if t["id"] == sources[0])
        self.assertFalse(active["binding_warning"])

    def test_named_metric_handles_units_scope_and_ambiguous_values(self) -> None:
        rule = monitors.watch_metrics.parse("2026/1218-2的浏览量超过1万时提醒我")
        self.assertIsNotNone(rule)
        def decision(title: str, change: str) -> str | None:
            result = rule.judge("item_changed", f"{title}\n浏览量：{change}")
            return result["decision"] if result else None

        self.assertEqual(decision("2026/1218-2", "9,999 → 10,001"), "notify")
        self.assertEqual(decision("2026/1218-1", "9,999 → 10,001"), "ignore")
        self.assertEqual(decision("2026/1218-2", "9,999 → 1万"), "ignore")
        self.assertEqual(decision("2026/1218-2", "1.1万 → 12,000"), "ignore")
        self.assertIsNone(decision("2026/1218-2", "未知 → 12,000"))
        self.assertIsNone(monitors.watch_metrics.parse("价格低于100且有库存就提醒我"))

    def test_baseline_text_change_and_return_to_old_version(self):
        self.create()
        self.submit("original")
        self.submit("changed")
        self.submit("original")
        self.assertEqual(self.count(), 2)
        self.assertEqual(len(monitors.versions(self.id)), 3)
        self.assertEqual(db.list_recommendation_candidates(), [])
        self.assertEqual(db.search_items("changed", None, 10, 0)[1], 0)

    def test_new_list_items_ignore_reordering_and_repeats(self):
        self.create(mode="list", client="edge")
        monitors.complete(self.next_job(), [
            {"text": "one", "url": "https://example.org/1"},
            {"text": "two", "url": "https://example.org/2"},
        ])
        self.assertEqual(self.count(), 2)
        monitors.complete(self.next_job(), [
            {"text": "two", "url": "https://example.org/2"},
            {"text": "one", "url": "https://example.org/1"},
        ])
        self.assertEqual(self.count(), 2)
        monitors.complete(self.next_job(), [
            {"text": "one", "url": "https://example.org/1"},
            {"text": "two", "url": "https://example.org/2"},
            {"text": "three", "url": "https://example.org/3"},
        ])
        self.assertEqual(self.count(), 3)

    def test_keyword_match_and_exclusion(self):
        self.create(mode="keyword", include="release 42", every=True, exclude="beta", notify=False)
        self.submit("release 42 beta")
        self.submit("release 41")
        self.submit("release 42")
        self.assertEqual(self.count(), 1)
        self.assertEqual(monitors.poll("edge")["notices"], [])

    def test_lease_expiry_and_login_error_preserve_baseline(self):
        self.create(client="edge")
        job = self.next_job()
        self.assertEqual(monitors.lease("edge"), [])
        monitors.complete(job, error="请检查登录状态")
        self.assertTrue(monitors.listing()[0]["paused"])
        self.assertEqual(monitors.versions(self.id)[0]["rows"][0]["text"], "original")
        monitors.complete(job, [{"text": "stale"}])
        self.assertEqual(self.count(), 0)

    def test_interrupted_confirmation_after_manual_pause(self) -> None:
        self.create(client="edge", twice=True)
        self.submit("changed")
        monitors.control(self.id, "pause")
        monitors.control(self.id, "resume")
        monitors.complete(monitors.lease("edge")[0], [{"text": "changed"}])
        self.assertEqual(self.count(), 0)
        self.submit("changed")
        self.assertEqual(self.count(), 1)

    def test_interrupted_confirmation_after_lost_job(self) -> None:
        self.create(client="edge", twice=True)
        self.submit("changed")
        lost = self.next_job()
        # 浏览器断线时可能根本没有提交结果，新一轮不能沿用此前待确认的样本。
        with patch.object(monitors.time, "time", return_value=monitors.listing()[0]["expires"] + 1):
            retry, = monitors.lease("edge")
            monitors.complete(lost, [{"text": "stale"}])
            monitors.complete(retry, [{"text": "changed"}])
            self.assertEqual(self.count(), 0)
            self.assertTrue(monitors.listing()[0]["confirming"])
            self.submit("changed")
            self.assertEqual(self.count(), 1)

    def test_empty_public_region_retries_without_pausing_or_replacing_baseline(self) -> None:
        self.create()
        url = "https://example.org/"
        fetch = AsyncMock(return_value=((b"<body></body>", url), {}))
        with patch.object(monitors, "download", fetch):
            asyncio.run(monitors.check_public([self.next_job()]))
            task, = monitors.listing()
            self.assertFalse(task["paused"])
            self.assertTrue(task["last_error"])
            self.assertEqual(monitors.poll("edge")["notices"], [])
            self.assertEqual(monitors.versions(self.id)[0]["rows"][0]["text"], "original")
            fetch.return_value = ((b"<body>recovered</body>", url), {})
            with patch.object(monitors.time, "time", return_value=task["due"] + 1):
                retry, = monitors.lease("")
                asyncio.run(monitors.check_public([retry]))
                self.assertEqual(len(monitors.poll("edge")["notices"]), 1)
        self.assertIsNone(monitors.listing()[0]["last_error"])
        self.assertEqual(self.count(), 1)

    def test_explicit_login_page_still_pauses_immediately(self) -> None:
        self.create()
        login = (b'<body><input type="password"></body>', "https://example.org/")
        with patch.object(monitors, "download", AsyncMock(return_value=(login, {}))):
            asyncio.run(monitors.check_public([self.next_job()]))
        self.assertTrue(monitors.listing()[0]["paused"])
        notice, = monitors.poll("edge")["notices"]
        self.assertIn("登录", notice["notice"])
        self.assertEqual(self.count(), 0)

    def test_confirmation_and_stop_retains_or_removes_feed_items(self):
        self.create(twice=True)
        self.submit("changed")
        self.assertEqual(self.count(), 0)
        self.submit("changed")
        self.assertEqual(self.count(), 1)
        monitors.control(self.id, "delete")
        self.assertEqual(self.count(), 1)
        self.assertEqual(monitors.listing(), [])

    def test_delete_only_selected_monitor_and_cancel_its_evaluation(self) -> None:
        self.create(name="同名", intelligent=True, intent="提醒公告")
        first = self.id
        self.create(name="同名", intelligent=True, intent="提醒公告")
        second = self.id
        db.set_background_policy("off")
        for sid in (first, second):
            self.id = sid
            self.submit("第一轮")
        db.set_background_policy("all")
        for sid in (first, second):
            self.id = sid
            self.submit("第二轮")
        monitors.control(first, "delete")
        self.assertEqual([t["id"] for t in monitors.listing()], [second])
        self.assertEqual(db.list_items(first, 10, 0, monitor_scope="stopped")[1], 1)
        self.assertEqual(db.list_items(second, 10, 0, monitor_scope="current")[1], 1)
        with db.connect() as c:
            states = dict(c.execute("SELECT source_id,status FROM news_agent_tasks WHERE task_type='monitor_evaluate'"))
        self.assertEqual(states, {first: "superseded", second: "pending"})
        monitors.control(second, "purge")
        self.assertEqual(monitors.listing(), [])
        self.assertEqual(db.list_items(second, 10, 0)[1], 0)
        self.assertEqual(db.list_items(first, 10, 0)[1], 1)

    def test_public_extraction_strips_ignored_area_and_rejects_empty_regions(self):
        config = monitors.Config(url="https://example.org/", mode="list", ignore=".ad")
        rows = monitors.extract(config, (
            b'<body><a href="/one">One</a><a class="ad" href="/">Ad</a></body>',
            config.url,
        ))
        self.assertEqual(rows, [{"text": "One", "url": "https://example.org/one", "id": ""}])
        with self.assertRaises(monitors.HTTPException):
            monitors.validate("file:///private")
        with self.assertRaises(monitors.HTTPException):
            monitors.extract(config, (b"<body></body>", config.url))

    def test_public_fetch_rejects_private_and_mixed_dns_answers(self):
        def answer(ip):
            return (0, 0, 0, "", (ip, 443))

        self.assertEqual(str(monitors.checked_public_ips([answer("8.8.8.8")])[0]), "8.8.8.8")
        with self.assertRaises(monitors.HTTPException):
            monitors.checked_public_ips([answer("127.0.0.1")])
        with self.assertRaises(monitors.HTTPException):
            monitors.checked_public_ips([answer("8.8.8.8"), answer("192.168.1.4")])

    def test_intelligent_changes_wait_for_agent_and_keep_ignored_history(self):
        db.set_background_policy("all")
        self.create(intelligent=True, intent="只提醒影响报名时间的变化")
        self.submit("报名截止时间从 6 月 1 日改为 6 月 2 日")
        self.assertEqual(self.count(), 0)
        with db.connect() as c:
            task_row = c.execute("SELECT * FROM news_agent_tasks WHERE task_type='monitor_evaluate'").fetchone()
            self.assertIsNotNone(task_row)
            task = dict(task_row)
            c.execute("UPDATE news_agent_tasks SET status='processing',attempt_count=1 WHERE id=?", (task["id"],))
        event_id = json.loads(task["payload_json"])["events"][0]["id"]
        result = {"events": [{
            "id": event_id,
            "decision": "ignore",
            "title": "报名截止时间",
            "summary": "这项变化与用户的关注条件无关。",
            "reason": "不涉及用户指定的报名时间变化。",
            "evidence": "未出现截止时间字段。",
        }]}
        self.assertTrue(db.complete_news_agent_task(task["id"], result, "test-model", monitors.now()))
        self.assertEqual(self.count(), 0)
        self.assertEqual(monitors.events(self.id)[0]["decision"], "ignore")

    def test_uncertain_agent_result_enters_feed_and_notifies(self):
        db.set_background_policy("all")
        self.create(intelligent=True, intent="关注截止日期变化", notify=True)
        self.submit("截止日期变化待确认")
        with db.connect() as c:
            task_row = c.execute("SELECT * FROM news_agent_tasks WHERE task_type='monitor_evaluate'").fetchone()
            task = dict(task_row)
            c.execute("UPDATE news_agent_tasks SET status='processing',attempt_count=1 WHERE id=?", (task["id"],))
        event_id = json.loads(task["payload_json"])["events"][0]["id"]
        result = {"events": [{"id": event_id, "decision": "uncertain", "title": "截止日期更新",
                               "summary": "日期变化尚不明确。", "reason": "证据不足。", "evidence": "页面出现日期字段。"}]}
        self.assertTrue(db.complete_news_agent_task(task["id"], result, "test-model", monitors.now()))
        self.assertEqual(self.count(), 1)
        self.assertEqual(monitors.events(self.id)[0]["decision"], "uncertain")
        self.assertEqual(len(monitors.poll("edge")["notices"]), 1)

    def test_monitor_planner_only_accepts_provided_scope_ids(self):
        config = ModelConfig(model="test", baseURL="https://api.example/v1", apiKey="key")
        response = '{"scope_id":"content","mode":"list","name":"招聘公告","reason":"列表区域","keywords":[]}'
        request = monitors.PlanRequest(
            url="https://example.org/jobs",
            title="Jobs",
            intent="提醒新的招聘公告",
            candidates=[monitors.PlanCandidate(id="content", label="主要内容", text="招聘岗位列表", links=4)],
        )
        with patch.object(monitors.storage, "get_model_config", return_value=config), \
             patch.object(monitors, "require_api_token"), \
             patch.object(monitors, "chat_completion", new=AsyncMock(return_value=response)):
            result = asyncio.run(monitors.plan_monitor(request, "token"))
        self.assertEqual(result["scope_id"], "content")
        self.assertEqual(result["mode"], "list")
        self.assertEqual(result["name"], "招聘公告")

    def test_public_scope_candidates_are_bounded_and_cleaned(self):
        candidates = monitors._scope_candidates(
            b"<body><main><h1>Notice</h1><p>New jobs</p><script>secret()</script></main></body>"
        )
        self.assertTrue(any(candidate["selector"] == "main" for candidate in candidates))
        self.assertTrue(all("secret" not in str(candidate["text"]) for candidate in candidates))

    def smart_list(self, rows: list[dict[str, str]], **options: object) -> None:
        cfg = monitors.Config(url=options.pop("url", "https://example.org/"), mode="list",
                              intelligent=True, intent="有新作品或者数据变化", **options)
        self.client = cfg.client
        self.id = monitors.create(monitors.Setup(config=cfg, rows=rows))["id"]

    def test_old_pixiv_snapshot_compares_only_matching_fields(self) -> None:
        site = "https://www.pixiv.net"
        link = site + "/artworks/11"
        rows = [{"text": "牡丹 #1", "url": link}, {"text": "0", "url": link + "#comment"},
                {"text": "2", "url": site + "/bookmark_detail.php?illust_id=11"},
                {"text": "4", "url": site + "/dashboard/report/artworks?section=rating&id=11"},
                {"text": "帮助", "url": site + "/help"}]
        self.smart_list(rows, url=site + "/dashboard/works", client="edge")
        with db.connect() as c:
            c.execute("UPDATE watches SET base=? WHERE id=?", (monitors.pack(rows), self.id))
        monitors.complete(self.next_job(), list(reversed(rows)))
        self.assertEqual(monitors.events(self.id), [])
        updated = [dict(row) for row in rows]
        updated[1]["text"] = "1"
        updated[2]["text"] = "3"
        updated.append({"url": site + "/artworks/22", "text": "新作"})
        monitors.complete(self.next_job(), updated)
        self.assertEqual(self.count(), 1)
        events = monitors.events(self.id)
        self.assertEqual(len(events), 2)
        delta = next(e["summary"] for e in events if e["event_type"] == "item_changed")
        self.assertIn("评论数：0 → 1", delta)
        self.assertIn("收藏数：2 → 3", delta)
        self.assertNotIn("原标题", delta)
        monitors.complete(self.next_job(), [{"text": "帮助", "url": site + "/help"}])
        self.assertTrue(monitors.listing()[0]["last_error"])
        self.assertEqual(self.count(), 1)

    def test_agent_fields_and_semantic_price(self) -> None:
        config = ModelConfig(model="test", baseURL="https://api.example/v1", apiKey="key")
        html = b'<body><main><ul><li><a href="/one">One</a><time datetime="2025">y</time><span itemprop="price">9</span></li></ul></main></body>'
        req = monitors.PlanRequest(url="https://example.org/", intent="只提醒价格变化")
        response = '{"scope_id":"scope-0","mode":"list","list_fields":["price","script"]}'
        with patch.object(monitors.storage, "get_model_config", return_value=config), \
             patch.object(monitors, "download", new=AsyncMock(return_value=((html, req.url), {}))), \
             patch.object(monitors, "chat_completion", new=AsyncMock(return_value=response)):
            result = asyncio.run(monitors.plan_monitor(req))
        self.assertEqual(result["list_fields"], ["price"])
        rows = result["rows"]
        self.assertEqual(rows[0]["price"], "9")
        self.smart_list(rows, list_fields=result["list_fields"])
        monitors.complete(self.next_job(), [dict(rows[0], text="Renamed"), {"text":"Two","url":req.url+"two"}])
        self.assertEqual(self.count(), 0)
        monitors.complete(self.next_job(), [dict(rows[0], price="8")])
        self.assertIn("价格：9 → 8", monitors.events(self.id)[0]["summary"])

    def test_verify_spike_then_digest_across_batches(self) -> None:
        db.set_background_policy("all")
        rows = [{"text": f"A{i}", "url": f"https://example.org/{i}"} for i in range(13)]
        self.smart_list(rows)
        changed = [dict(r, text="B" + r["text"]) for r in rows]
        monitors.complete(self.next_job(), changed)
        self.assertEqual(monitors.events(self.id), [])
        self.assertTrue(monitors.listing()[0]["confirming"])
        monitors.complete(self.next_job(), rows)
        self.assertFalse(monitors.listing()[0]["confirming"])
        self.assertEqual(monitors.events(self.id), [])
        monitors.complete(self.next_job(), changed)
        monitors.complete(self.next_job(), list(reversed(changed)))
        with db.connect() as c:
            tasks = c.execute("SELECT * FROM news_agent_tasks WHERE task_type='monitor_evaluate'").fetchall()
            c.execute("UPDATE news_agent_tasks SET status='processing'")
        self.assertEqual(len(tasks), 2)
        for task in reversed(tasks):
            self.assertEqual(self.count(), 0)
            result = {"events": [{"id": e["id"], "decision": "ignore" if e["title"]=="BA0" else "notify",
                                  "summary": "名称变更"} for e in json.loads(task["payload_json"])["events"]]}
            self.assertTrue(db.complete_news_agent_task(task["id"], result, "test-model", monitors.now()))
        self.assertEqual(self.count(), 1)
        self.assertEqual(len(monitors.events(self.id)), 13)
        self.assertEqual(len(monitors.poll("edge")["notices"]), 1)
        with db.connect() as c:
            digest = c.execute("SELECT title,content FROM news_items").fetchone()
            self.assertIn("12", digest["title"])
            self.assertNotIn("BA0", digest["content"])

    def test_only_new_items_skip_metrics_and_repeat_visits(self) -> None:
        one = {"text": "One", "url": "https://www.pixiv.net/artworks/1"}
        two = {"text": "Two", "url": "https://www.pixiv.net/artworks/2"}
        count = {"text": "0", "url": "https://www.pixiv.net/bookmark_detail.php?illust_id=1"}
        self.smart_list([one, count], url="https://www.pixiv.net/dashboard/works", list_fields=["new_item"])
        monitors.complete(self.next_job(), [one, dict(count, text="9")])
        self.assertEqual(monitors.events(self.id), [])
        monitors.complete(self.next_job(), [two, one])
        monitors.complete(self.next_job(), [one])
        monitors.complete(self.next_job(), [one, two])
        self.assertEqual(self.count(), 1)
        self.assertEqual(monitors.events(self.id)[0]["title"], "Two")

    def test_edit_supersedes_partly_resolved_batch(self) -> None:
        db.set_background_policy("all")
        rows = [{"text": str(i), "url": f"https://example.org/{i}"} for i in range(44)]
        self.smart_list(rows[:32])
        monitors.complete(self.next_job(), rows)
        with db.connect() as c:
            tasks = c.execute("SELECT * FROM news_agent_tasks WHERE task_type='monitor_evaluate'").fetchall()
            c.execute("UPDATE news_agent_tasks SET status='processing'")
        self.assertEqual(len(tasks), 2)
        self.assertTrue(db.complete_news_agent_task(tasks[0]["id"], {}, "test-model", monitors.now()))
        self.assertIn("accepted", {e["status"] for e in monitors.events(self.id)})
        cfg = monitors.Config(**monitors.listing()[0]["config"])
        cfg.intent = "只关注评论"
        monitors.control(self.id, "edit", cfg)
        self.assertFalse(db.complete_news_agent_task(tasks[1]["id"], {}, "test-model", monitors.now()))
        self.assertEqual({e["status"] for e in monitors.events(self.id)}, {"superseded"})
        self.assertEqual(self.count(), 0)

    def test_public_links_with_fragments_and_numeric_titles(self) -> None:
        url = "https://example.org/article"
        rows = [{"text": "2026", "url": url}, {"text": "2", "url": url + "#comments"}]
        self.smart_list(rows)
        monitors.complete(self.next_job(), [dict(rows[1], text="3"), rows[0]])
        event, = monitors.events(self.id)
        self.assertEqual(event["title"], "2026")
        self.assertIn("评论数：2 → 3", event["summary"])
        self.assertNotIn("标题：", event["summary"])

    def test_generic_same_id_across_domains_and_ambiguous_links(self) -> None:
        for domain in ("gallery.example", "docs.example"):
            base = f"https://{domain}"
            cfg = monitors.Config(url=base, mode="list", intelligent=True)
            rows = [{"text": "Alpha", "url": base + "/entries/A17"},
                    {"text": "4", "url": base + "/entries/A17#replies"},
                    {"text": "7", "url": base + "/favorites?post_id=A17"},
                    {"text": "Beta", "url": base + "/entries/B23"}]
            grouped = monitors.normalize(cfg, rows)
            self.assertEqual(len(grouped), 2)
            self.assertEqual((grouped[0]["comments"], grouped[0]["bookmarks"]), ("4", "7"))
            ambiguous = [rows[0], {"text":"Book", "url":base+"/books/A17"}, rows[2],
                         {"text":"6", "url":"https://unrelated.example/likes?id=A17"}]
            result = monitors.normalize(cfg, ambiguous)
            self.assertFalse(any("bookmarks" in r or "likes" in r for r in result))

    def test_unlinked_table_plan_and_custom_field_comparison(self) -> None:
        config = ModelConfig(model="test", baseURL="https://api.example/v1", apiKey="key")
        raw = ("<body><main><table><tr><th>场次</th><th>余票</th><th>检票口</th></tr>"
               "<tr><td>A</td><td>0</td><td>北门</td></tr><tr><td>B</td><td>6</td><td>南门</td></tr>"
               "</table></main></body>").encode()
        req = monitors.PlanRequest(url="https://venue.test/", intent="只关注余票")
        plan = AsyncMock(return_value='{"scope_id":"scope-0","mode":"list","list_fields":["field:余票","field:不存在"]}')
        with patch.object(monitors.storage, "get_model_config", return_value=config), \
             patch.object(monitors, "download", new=AsyncMock(return_value=((raw,req.url),{}))), \
             patch.object(monitors, "chat_completion", plan):
            result = asyncio.run(monitors.plan_monitor(req))
        self.assertIn("field:余票", plan.await_args.args[1][1]["content"])
        self.assertEqual(result["list_fields"], ["field:余票"])
        rows = result["rows"]
        self.assertEqual(len(rows), 2)
        self.smart_list(rows, list_fields=result["list_fields"])
        rows[0]["field:检票口"] = "西门"
        monitors.complete(self.next_job(), list(reversed(rows)))
        self.assertEqual(self.count(), 0)
        rows[0]["field:余票"] = "1"
        monitors.complete(self.next_job(), rows)
        self.assertIn("余票：0 → 1", monitors.events(self.id)[0]["summary"])

    def test_local_preview_matches_public_cards_without_leaking_links_to_planner(self) -> None:
        raw = ('<body><article><a href="/roles/7">Job</a><dl><dt>地点</dt><dd>上海</dd></dl><p>名额：3</p>'
               '<span data-label="薪资">20K</span><span hidden data-label="备注">私有</span></article></body>').encode()
        cfg = monitors.Config(url="https://board.example", mode="list", intelligent=True)
        public = monitors.extract(cfg, (raw, cfg.url))
        sample = {"text":"Job","url":cfg.url+"/roles/7","field:地点":"上海","field:薪资":"20K","field:名额":"3"}
        self.assertEqual(monitors.preview_selection(monitors.Setup(config=cfg, rows=[sample])), public)
        self.assertNotIn("field:备注", public[0])
        self.assertEqual(public[0]["field:名额"], "3")
        config = ModelConfig(model="test", baseURL="https://api.example/v1", apiKey="key")
        planning = AsyncMock(return_value='{"scope_id":"r","mode":"list","list_fields":["field:地点"]}')
        req = monitors.PlanRequest(url=cfg.url, intent="关注地点变化", client="edge",
                                   candidates=[monitors.PlanCandidate(id="r",text="Job",samples=[sample])])
        with patch.object(monitors.storage, "get_model_config", return_value=config), \
             patch.object(monitors, "chat_completion", planning):
            result = asyncio.run(monitors.plan_monitor(req, "token"))
        self.assertEqual(result["list_fields"], ["field:地点"])
        sent = planning.await_args.args[1][1]["content"]
        self.assertNotIn("/roles/7", sent)
        self.assertNotIn("samples", sent)


    def test_rule_plan_reuses_real_columns_and_recovers_after_layout_change(self) -> None:
        config = ModelConfig(model="test", baseURL="https://api.example/v1", apiKey="key")
        request = monitors.PlanRequest(url="https://example.org/", intent="新增和价格变化")
        raw = (b'<body><ul><li class="card"><a href="/a">A</a><p class="cost">$10</p></li>'
               b'<li class="card"><a href="/b">B</a><p class="cost">$20</p></li></ul>'
               b'<aside><a href="/a">Long unrelated title</a></aside></body>')
        answer = json.dumps({"scope_id":"list-0","mode":"list","title_column":"c0",
                             "field_columns":{"field:价格":"c1"},"list_fields":["new_item","price"]})
        model = AsyncMock(return_value=answer)
        fetch = AsyncMock(return_value=((raw, request.url), {}))
        with patch.object(monitors.storage, "get_model_config", return_value=config), \
             patch.object(monitors, "download", fetch), patch.object(monitors, "chat_completion", model):
            result = asyncio.run(monitors.plan_monitor(request))
            self.assertEqual([item["text"] for item in result["rows"]], ["A", "B"])
            self.assertEqual(result["rows"][0]["price"], "$10")
            self.assertEqual(result["list_fields"], ["new_item", "price"])
            self.smart_list(result["rows"], list_rule=result["list_rule"], list_fields=result["list_fields"])
            fetch.return_value = ((raw.replace(b"$10", b"$12"), request.url), {})
            asyncio.run(monitors.check_public([self.next_job()]))
            self.assertEqual(model.await_count, 1)
            self.assertEqual(len(monitors.events(self.id)), 1)
            self.assertIn("$12", monitors.events(self.id)[0]["summary"])
            db.set_background_policy("new")
            fetch.return_value = ((raw.replace(b"card", b"product").replace(b"$10", b"$12"), request.url), {})
            asyncio.run(monitors.check_public([self.next_job()]))
            self.assertEqual(model.await_count, 1)
            self.assertTrue(monitors.listing()[0]["last_error"])
            asyncio.run(monitors.check_public([self.next_job()]))
            self.assertEqual(model.await_count, 2)
            self.assertEqual(monitors.listing()[0]["config"]["list_rule"]["item"], "li.product")
            self.assertEqual(len(monitors.events(self.id)), 1)
            db.set_background_policy("off")
            fetch.return_value = ((raw, request.url), {})
            for _ in range(2):
                asyncio.run(monitors.check_public([self.next_job()]))
            self.assertEqual(model.await_count, 2)
            self.assertEqual(monitors.versions(self.id)[0]["rows"][0]["price"], "$12")

    def test_browser_rule_only_sends_examples_and_rejects_invented_columns(self) -> None:
        config = ModelConfig(model="test", baseURL="https://api.example/v1", apiKey="key")
        request = monitors.PlanRequest(url="https://example.org/", intent="新增和回复数变化", client="edge",
            candidates=[monitors.PlanCandidate(id="selection", text="讨论列表", links=2)],
            structure='<ul><li><a href="/private">A</a><span>13</span></li>'
                      '<li><a href="/private2">B</a><span>8</span></li></ul>')
        answer = {"scope_id":"list-0","mode":"list","title_column":"c0",
                  "field_columns":{"comments":"c1"},"list_fields":["new_item","comments"]}
        model = AsyncMock(return_value=json.dumps(answer))
        with patch.object(monitors.storage, "get_model_config", return_value=config), \
             patch.object(monitors, "chat_completion", model):
            result = asyncio.run(monitors.plan_monitor(request, "token"))
            self.assertEqual(result["scope_id"], "selection")
            self.assertEqual(result["list_rule"]["metrics"]["comments"]["path"], ["span"])
            sent = model.await_args.args[1][1]["content"]
            self.assertNotIn("/private", sent)
            self.assertNotIn("<ul>", sent)
            model.return_value = json.dumps(dict(answer, title_column="body > script"))
            with self.assertRaises(monitors.HTTPException):
                asyncio.run(monitors.plan_monitor(request, "token"))

    def test_rule_table_span_and_footer_noise(self) -> None:
        config = ModelConfig(model="test", baseURL="https://api.example/v1", apiKey="key")
        raw = (b'<body><table><tr><th colspan="2">Code</th><th>Rate</th></tr>'
               b'<tr><td><a href="/x">X</a></td><td>X name</td><td>20</td></tr>'
               b'<tr><td><a href="/y">Y</a></td><td>Y name</td><td>30</td></tr></table>'
               b'<footer><a href="/x">Unrelated</a></footer></body>')
        req = monitors.PlanRequest(url="https://example.org/", intent="只关注汇率变化")
        answer = {"scope_id":"list-0","mode":"list","title_column":"c0",
                  "field_columns":{"field:汇率":"c2"},"list_fields":["field:汇率"]}
        model = AsyncMock(return_value=json.dumps(answer))
        with patch.object(monitors.storage, "get_model_config", return_value=config), \
             patch.object(monitors, "chat_completion", model), \
             patch.object(monitors, "download", AsyncMock(return_value=((raw, req.url), {}))):
            result = asyncio.run(monitors.plan_monitor(req))
            hints = json.loads(model.await_args.args[1][1]["content"])["structures"]["list-0"]["columns"]
            self.assertIn("Rate", hints["c2"]["hint"])
            self.assertEqual(result["rows"][0]["field:汇率"], "20")
            self.assertEqual(result["rows"][0]["text"], "X")


if __name__ == "__main__":
    unittest.main()
