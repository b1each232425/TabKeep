import sqlite3
import unittest
from contextlib import nullcontext
from unittest.mock import patch

from routers import history
from services import history_archive, history_stats
from schemas.activity import Batch


class ActivityTests(unittest.TestCase):
    def setUp(self) -> None:
        self.conn = sqlite3.connect(":memory:")
        self.addCleanup(self.conn.close)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("CREATE TABLE interest_events(canonical_url,title,occurred_at,dedupe_key,transition,event_type,origin)")
        history_archive.initialize(self.conn)
        self.assertFalse(history.activity.prefs(self.conn).enabled)
        self.conn.execute("""UPDATE activity_options SET prefs='{"enabled":true}'""")
        db = patch.object(history, "connect", side_effect=lambda: nullcontext(self.conn))
        db.start()
        self.addCleanup(db.stop)
        self.t = 1704067200000 - 30000
        self.url = "https://a.example.co.uk/"
        for i, offset in enumerate((0, 30000, 45000)):
            history_archive.record(self.conn, dict(
                raw_url=self.url if i<2 else "https://b.example.co.uk/",
                dedupe_key=str(i), raw_time=history_stats.stamp(self.t+offset), browser="edge",
            ), (None,set()))
        self.conn.commit()

    def send(self, browser: str = "edge") -> None:
        history.save_activity(Batch(
            browser=browser, client=browser, available=True, checks=[self.t,self.t+40000],
            segments=[dict(url=self.url,id=browser,start=self.t,end=self.t+60000)]))

    def test_video_details(self):
        for i, path in enumerate(["video/BV1test?share=1", "video/BV1test/?p=1", "video/BV1test?p=2", ""]):
            history_archive.record(self.conn, dict(
                raw_url="https://www.bilibili.com/" + path, title="示例_哔哩哔哩_bilibili" if i != 1 else "",
                dedupe_key="bv"+str(i), raw_time=history_stats.stamp(self.t+i*1000), browser="edge",
            ), (None, set()))
        f = history.Stats(domain="bilibili.com", merged=True, videos=True)
        result = history.site_pages(f)
        self.assertEqual(result["total"], 2)
        first, second = result["rows"]
        self.assertEqual((first["count"], first["title"]), (2, "示例"))
        self.assertEqual(second["kind"], "视频 · P2")
        self.assertEqual(history.site_pages(f.model_copy(update={"browser": "chrome"}))["total"], 0)
        self.assertEqual(history.site_pages(f.model_copy(update={"videos": False}))["total"], 3)

    def test_site_details_activity(self):
        self.send()
        self.send("chrome")
        f = history.Stats(domain="example.co.uk", merged=True)
        rows = history.site_pages(f)["rows"]
        self.assertEqual(sum(i["count"] for i in rows), 3)
        self.assertEqual(sum(i["duration"] for i in rows), 60000)

    def test_legacy_and_grouping(self) -> None:
        stats = history.stats(history.Stats())
        self.assertFalse(stats["current"]["covered"])
        self.assertEqual(stats["total"],1)
        self.assertEqual(stats["current"]["websites"],2)
        self.assertEqual(history.query(history.Filters(domain="example.co.uk",merged=True))["total"],3)
        self.assertEqual(history.stats(history.Stats(merge=False))["total"],2)

    def test_overlap_and_midnight(self) -> None:
        self.send()
        self.send()
        self.send("chrome")
        stats = history.stats(history.Stats())
        self.assertEqual(stats["current"]["duration"],60000)
        self.assertEqual(stats["current"]["count"],3)
        self.assertEqual(sorted(p["duration"] for p in stats["heat"] if p["duration"]),[30000,30000])
        local = history.stats(history.Stats(tz="Asia/Shanghai"))
        cells = [i for i,c in enumerate(local["heat"]) if c["count"]]
        self.assertEqual(cells,[7,8])
        self.assertEqual(history.query(history.Filters(tz="Asia/Shanghai",cell=8))["total"],2)

    def test_delete_replay(self) -> None:
        self.send()
        self.conn.commit()
        history.remove(history.Removal(ids=[1],snapshot=3))
        self.send()
        history.save_activity(Batch(client="edge", browser="edge", available=True,
            segments=[dict(url="https://other.test/",id="other",start=self.t,end=self.t+1000)]))
        self.assertEqual(history.stats(history.Stats(q="other.test"))["current"]["duration"],1000)
        self.assertEqual(history.stats(history.Stats())["current"]["duration"],31000)
        history.clear_activity()
        self.send()
        stats = history.stats(history.Stats())
        self.assertEqual(stats["current"]["duration"],0)
        self.assertEqual(stats["current"]["count"],2)

    def test_blocked(self) -> None:
        history.configure(history.Settings(days=0, blocked=["example.co.uk"]))
        self.send()
        self.assertEqual(history.stats(history.Stats())["current"]["duration"],0)
