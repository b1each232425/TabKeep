"""网页监控通知队列与回执的离线回归测试。"""
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from schemas.watch_notifications import NoticeReceipt, NoticeSettings
from services.news import db, monitors, watch_notifications as notices


class WatchNotificationTests(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1])
        self.addCleanup(temp.cleanup)
        path = patch.object(db, "get_db_path", return_value=Path(temp.name) / "news.sqlite3")
        path.start()
        self.addCleanup(path.stop)
        db.init_db()
        monitors.init()
        self.first = self.create("名言")
        self.second = self.create("最新帖子")

    def create(self, title: str, client: str = "") -> str:
        cfg = monitors.Config(name=title, url="https://example.org/", client=client)
        with patch.object(monitors, "require_api_token"):
            return monitors.create(monitors.Setup(config=cfg, rows=[{"text":"原文"}]))["id"]

    def queue(self, source: str, message: str) -> None:
        with db.connect() as c:
            notices.enqueue(c, source, message)

    def check(self, source: str, text: str | None = None) -> None:
        monitors.control(source, "check")
        job, = monitors.lease("")
        if text is None:
            monitors.complete(job, error="无法读取网页")
        else:
            monitors.complete(job, [{"text": text}])

    def test_recovery_removes_only_unclaimed_failures_for_that_monitor(self) -> None:
        for _ in range(2):
            for _ in range(3):
                self.check(self.first)
            self.check(self.first, "原文")
        # 重启不能从旧版单条通知字段中把已恢复的错误再次入队。
        monitors.init()
        self.assertEqual(notices.claim("edge", True)["notices"], [])
        self.check(self.first, "新内容")
        for _ in range(3):
            self.check(self.first)
            self.check(self.second)
        self.check(self.first, "新内容")
        batch = notices.claim("edge", True)
        self.assertCountEqual([(row["id"], row["notice"]) for row in batch["notices"]],
                              [(self.first, "发现 1 条更新"), (self.second, "无法读取网页")])

    def test_recovery_keeps_already_claimed_batch_retriable(self) -> None:
        for _ in range(3):
            self.check(self.first)
        self.check(self.second, "新内容")
        assigned = notices.claim("edge", True)
        receipt = NoticeReceipt.model_validate(assigned["receipt"])
        self.assertEqual(len(assigned["notices"]), 2)
        self.check(self.first, "原文")
        with db.connect() as c:
            c.execute("UPDATE watch_notices SET expires=0 WHERE batch=?", (receipt.batch,))
        retry = notices.claim("edge", True)
        fresh = NoticeReceipt.model_validate(retry["receipt"])
        self.assertEqual(fresh.batch, receipt.batch)
        self.assertEqual(retry["notices"], assigned["notices"])
        self.assertFalse(notices.acknowledge(receipt))
        self.assertTrue(notices.acknowledge(fresh))
        self.assertEqual(len(notices.summary(fresh.batch)), 2)
        self.assertEqual(notices.claim("edge", True)["notices"], [])

    def test_concurrent_recovery_never_discards_real_changes(self) -> None:
        self.check(self.first, "新内容")
        for _ in range(3):
            self.check(self.first)
        with ThreadPoolExecutor(max_workers=2) as pool:
            restoring = pool.submit(self.check, self.first, "新内容")
            batch = pool.submit(notices.claim, "edge", True).result()
            restoring.result()
        messages = [row["notice"] for row in batch["notices"]]
        self.assertIn(messages, [["发现 1 条更新"], ["发现 1 条更新", "无法读取网页"]])
        receipt = NoticeReceipt.model_validate(batch["receipt"])
        self.assertTrue(notices.acknowledge(receipt))
        self.assertCountEqual([row["notice"] for row in notices.summary(receipt.batch)], messages)
        self.assertEqual(notices.claim("edge", True)["notices"], [])

    def test_upgrade_preserves_unclassified_notices_and_history(self) -> None:
        self.queue(self.first, "已送达")
        receipt = NoticeReceipt.model_validate(notices.claim("edge", True)["receipt"])
        self.assertTrue(notices.acknowledge(receipt))
        self.queue(self.first, "升级前的提醒")
        with db.connect() as c:
            if any(row[1] == "failure" for row in c.execute("PRAGMA table_info(watch_notices)")):
                c.execute("ALTER TABLE watch_notices DROP COLUMN failure")
        monitors.init()
        monitors.init()
        for _ in range(3):
            self.check(self.first)
        self.check(self.first, "原文")
        with db.connect() as c:
            self.assertEqual(c.execute("SELECT notice FROM watches WHERE id=?", (self.first,)).fetchone()[0],
                             "升级前的提醒")
        self.assertEqual([row["notice"] for row in notices.claim("edge", True)["notices"]], ["升级前的提醒"])
        self.assertEqual([row["notice"] for row in notices.summary(receipt.batch)], ["已送达"])

    def test_delivery_ack_keeps_newer_changes_and_click_summary(self) -> None:
        monitors.control(self.first, "check")
        job = monitors.lease("")[0]
        monitors.complete(job, [{"text":"新内容"}])
        self.queue(self.second, "另一条更新")
        first = monitors.poll("edge", reliable=True)
        self.assertEqual(len(first["notices"]), 2)
        receipt = NoticeReceipt.model_validate(first["receipt"])
        self.assertEqual(monitors.poll("edge", reliable=True)["notices"], [])
        self.assertFalse(notices.acknowledge(receipt.model_copy(update={"client": "chrome"})))
        self.queue(self.first, "下一轮")
        self.assertTrue(notices.acknowledge(receipt))
        self.assertTrue(notices.acknowledge(receipt))
        summary = monitors.notification_summary(receipt.batch)
        self.assertEqual({r["id"] for r in summary}, {self.first, self.second})
        self.assertNotIn("下一轮", [r["notice"] for r in summary])
        self.assertTrue(any(r["article"] for r in summary))
        self.assertEqual([r["notice"] for r in monitors.poll("edge")["notices"]], ["下一轮"])
        self.assertEqual(monitors.poll("edge")["notices"], [])

    def test_concurrent_claims_retry_and_stale_ack(self) -> None:
        self.queue(self.first, "变化")
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda client: notices.claim(client, True), ["edge", "chrome"]))
        self.assertEqual(sum(len(r["notices"]) for r in results), 1)
        stale = NoticeReceipt.model_validate(next(r["receipt"] for r in results if "receipt" in r))
        with db.connect() as c:
            self.assertEqual(c.execute("SELECT notice FROM watches WHERE id=?", (self.first,)).fetchone()[0], "变化")
            c.execute("UPDATE watch_notices SET expires=0")
        retry = NoticeReceipt.model_validate(notices.claim("edge", True)["receipt"])
        self.assertEqual(stale.batch, retry.batch)
        self.assertNotEqual(stale.token, retry.token)
        self.assertFalse(notices.acknowledge(stale))
        self.assertTrue(notices.acknowledge(retry))
        with db.connect() as c:
            self.assertIsNone(c.execute("SELECT notice FROM watches WHERE id=?", (self.first,)).fetchone()[0])

    def test_private_monitor_never_leaks_on_mixed_batch_retry(self) -> None:
        private = self.create("专属", "edge")
        self.queue(private, "私有")
        self.assertEqual(notices.claim("chrome", True)["notices"], [])
        self.queue(self.first, "公共")
        first = notices.claim("edge", True)
        with db.connect() as c:
            c.execute("UPDATE watch_notices SET expires=0")
        self.assertEqual(notices.claim("chrome", True)["notices"], [])
        self.assertEqual(notices.claim("edge", True)["notices"], first["notices"])

    def test_quiet_hours_digest_and_interval_delay_without_dropping(self) -> None:
        self.assertEqual(monitors.notification_settings(), NoticeSettings())
        cfg = monitors.update_notification_settings(NoticeSettings(quiet=True, digest=15, interval=60))
        self.assertEqual(cfg, monitors.notification_settings())
        with self.assertRaises(ValidationError):
            NoticeSettings(quiet=True, start="08:00", end="08:00")
        daytime = NoticeSettings(quiet=True, start="09:00", end="12:00")
        self.assertTrue(notices.quiet(daytime, datetime(2026, 1, 2, 9).timestamp()))
        self.assertFalse(notices.quiet(daytime, datetime(2026, 1, 2, 12).timestamp()))
        with patch.object(notices.time, "time") as clock:
            clock.return_value = datetime(2026, 1, 1, 22).timestamp()
            self.queue(self.first, "晚间")
            clock.return_value = datetime(2026, 1, 2, 7, 59).timestamp()
            self.queue(self.first, "清晨")
            self.assertEqual(notices.claim("edge", True)["notices"], [])
            clock.return_value = datetime(2026, 1, 2, 8).timestamp()
            batch = notices.claim("edge", True)
            self.assertEqual(len(batch["notices"]), 2)
            self.assertTrue(notices.acknowledge(NoticeReceipt.model_validate(batch["receipt"])))
            self.queue(self.second, "延后提醒")
            clock.return_value += 3600 - 1
            self.assertEqual(notices.claim("edge", True)["notices"], [])
            clock.return_value += 1
            self.assertEqual(len(notices.claim("edge", False)["notices"]), 1)
            clock.return_value += 3600
            self.queue(self.first, "等待汇总")
            clock.return_value += 899
            self.assertEqual(notices.claim("edge", True)["notices"], [])
            clock.return_value += 1
            self.assertEqual(len(notices.claim("edge", True)["notices"]), 1)

    def test_migration_disabled_notifications_and_deletion(self) -> None:
        with db.connect() as c:
            c.execute("UPDATE watches SET notice='旧版提醒' WHERE id=?", (self.first,))
        monitors.init()
        monitors.init()
        self.assertEqual(len(monitors.poll("edge")["notices"]), 1)
        self.queue(self.first, "即将关闭")
        self.queue(self.second, "即将删除")
        monitors.control(self.first, "edit", monitors.Config(name="名言", url="https://example.org/", notify=False))
        monitors.control(self.second, "delete")
        self.assertEqual(notices.claim("edge", True)["notices"], [])

    def test_worker_protocol_and_summary_api(self) -> None:
        app = FastAPI()
        app.include_router(monitors.router)
        app.include_router(monitors.worker)
        app.dependency_overrides[monitors.require_api_token] = lambda: None
        app.dependency_overrides[monitors.require_news_access] = lambda: None
        with TestClient(app) as client:
            path = "/news/monitors/notifications"
            self.assertEqual(client.get(path+"/settings").json()["digest"], 0)
            self.assertEqual(client.put(path+"/settings", json={"start":"24:00"}).status_code, 422)
            self.assertEqual(client.put(path+"/settings", json={"interval":5}).json()["interval"], 5)
            self.queue(self.first, "提醒")
            receipt = client.post("/news/monitor-worker/poll?client=edge&reliable=true").json()["receipt"]
            self.assertTrue(client.post("/news/monitor-worker/ack", json=receipt).json()["ok"])
            self.assertEqual(client.get(path+"/batches/"+receipt["batch"]).json()[0]["notice"], "提醒")
