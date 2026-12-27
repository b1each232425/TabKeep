import asyncio
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from threading import Barrier
from unittest.mock import patch

from fastapi import HTTPException

from helpers import IsolatedBackendState
from routers import history
from schemas.history_recall import Search, Context, Grants
from services import history_archive, storage
from services.history_recall import indexing, models, parser, service
from services.knowledge import db as kb
from services.news import db


class RecallTests(unittest.TestCase):
    def setUp(self) -> None:
        state = IsolatedBackendState("recall-tests")
        state.setup()
        self.addCleanup(state.teardown)
        db.init_db()
        self.url = "https://github.com/acme/paper"
        with db.connect() as conn:
            for i, (url, title) in enumerate([(self.url, "Paper"), ("https://docs.org/tutorial", "Java 面试"),
                                              (self.url, "Paper"), ("https://gitlab.com/abc", "Paper 2")]):
                history_archive.record(conn, dict(raw_url=url, title=title, dedupe_key=str(i),
                    raw_time=f"2026-01-01T0{1 if i < 3 else 3}:0{i}:00Z", browser="edge"), (None, set()))
        indexing.refresh()

    def search(self, q: str, **kwargs: object) -> service.Results:
        return asyncio.run(service.search(Search(q=q, **kwargs)))

    def test_time(self) -> None:
        now = datetime(2026, 1, 1, 10, tzinfo=timezone.utc)
        c = parser.parse("昨天晚上在 GitHub 上看过的项目", "Asia/Shanghai", now)
        self.assertEqual(c.start.isoformat(), "2025-12-31T18:00:00+08:00")
        self.assertEqual(c.domain, "github.com")
        self.assertEqual(parser.parse("上周", "UTC", now).start.day, 22)
        self.assertEqual(parser.parse("上个月", "UTC", now).start.month, 12)

    def test_calendar_clues(self) -> None:
        now = datetime(2026, 1, 1, 10, tzinfo=timezone.utc)
        for phrase, start, end in [
            ("上周三晚上", "12-24 18", "12-25 00"),
            ("这周一上午", "12-29 06", "12-29 12"),
            ("前天下午", "12-30 12", "12-30 18"),
            ("昨晚", "12-31 18", "01-01 00"),
            ("上周末", "12-27 00", "12-29 00"),
            ("12月31日", "12-31 00", "01-01 00"),
            ("过去两周", "12-19 00", "01-02 00"),
            ("近7天", "12-26 00", "01-02 00"),
        ]:
            with self.subTest(phrase=phrase):
                c = parser.parse(phrase + "在 GitHub 上看过的 Paper", "Asia/Shanghai", now)
                self.assertEqual(c.start.strftime("%m-%d %H"), start)
                self.assertEqual(c.end.strftime("%m-%d %H"), end)
                self.assertEqual((c.domain, c.terms), ("github.com", ["Paper"]))
        self.assertEqual(parser.parse("3天前看过的 Java", "UTC", now).start.day, 29)
        self.assertIsNone(parser.parse("2025年2月29日", "UTC", now).start)
        self.assertEqual(parser.parse("Node.js 20", "UTC", now).terms, ["Node.js", "20"])

    def test_browser_is_a_topic(self) -> None:
        c = parser.parse("我记得上周三晚上在 GitHub 上看过的浏览器翻译插件", "UTC")
        self.assertEqual(c.terms, ["浏览器翻译插件"])
        with db.connect() as conn:
            history_archive.record(conn, dict(raw_url="https://github.com/acme/bridge", title="Browser Extension",
                browser="edge", raw_time="2026-01-01T00:01:00Z", dedupe_key="browser"), (None, set()))
        indexing.refresh()
        self.assertEqual(self.search("GitHub 上的浏览器插件").rows[0].title, "Browser Extension")

    def test_date_and_relevance(self) -> None:
        with db.connect() as conn:
            for i in range(12):
                history_archive.record(conn, dict(raw_url="https://docs.org/java", title="Java", browser="edge",
                    raw_time=f"2026-01-01T12:{i:02}:00Z", dedupe_key=f"java{i}"), (None, set()))
        indexing.refresh()
        morning = self.search("2026年1月1日上午看过的 Java", tz="Asia/Shanghai")
        self.assertEqual([r.url for r in morning.rows], ["https://docs.org/tutorial"])
        self.assertEqual(self.search("Java 面试").rows[0].url, "https://docs.org/tutorial")
        self.assertEqual(self.search("Java 面试", sort="frequent").rows[0].url, "https://docs.org/java")
        self.assertEqual(self.search("2026-01-01 下午 Java", tz="Asia/Shanghai").total, 0)

    def test_status_refreshes_links_without_waiting_for_worker(self) -> None:
        self.assertEqual(service.status()["linked"], 0)
        kb.upsert_document(source_type="tabkeep_note", title="Paper", content="收藏", url=self.url)
        self.assertEqual(service.status()["linked"], 1)
        with kb.connection() as conn:
            conn.execute("UPDATE documents SET url = ''")
        self.assertEqual(service.status()["linked"], 0)

    def test_combined_evidence(self) -> None:
        kb.upsert_document(source_type="tabkeep_note", title="Paper", content="支持磁贴模式的桌面便签",
                           url=self.url)
        self.assertEqual(self.search("Paper 磁贴").rows[0].url, self.url)
        self.assertEqual(self.search("GitHub 上的桌面便利贴").rows[0].url, self.url)

    def test_search_and_context(self) -> None:
        result = self.search("GitHub 上的 Paper")
        self.assertEqual(result.total, 1)
        item = result.rows[0]
        self.assertEqual((item.id, item.count), (3, 2))
        data = service.context(Context(visit=item.id))
        self.assertEqual([v["id"] for v in data["rows"]], [1, 2, 3])
        self.assertEqual(len(data["visits"]), 2)
        self.assertEqual(self.search("Java 面试资料").total, 1)
        self.assertEqual(service.status()["pages"], 3)
        history.remove(history.Removal(snapshot=result.snapshot, ids=[1, 3]))
        self.assertFalse(self.search("github").rows)

    def test_evidence(self) -> None:
        kb.upsert_document(source_type="tabkeep_note", title="Paper", content="支持磁贴模式的桌面便签",
                           url=self.url+"?utm_source=x")
        result = self.search("GitHub 桌面便签，支持磁贴模式")
        self.assertEqual(result.rows[0].evidence[0].kind, "收藏内容")
        models.settings(Grants(collections=False))
        self.assertEqual(self.search("磁贴模式").total, 0)

    def test_block(self) -> None:
        history.configure(history.Settings(days=0, blocked=["github.com"]))
        self.assertFalse(self.search("github").rows)
        self.assertEqual(len(service.context(Context(visit=2))["rows"]), 1)

    def test_disabled(self) -> None:
        with patch.object(models, "request", side_effect=AssertionError) as req:
            self.search("paper", enhanced=True)
            req.assert_not_called()
        self.assertNotIn("secret", models.clean("abc https://example.org/?token=secret"))

    def test_authorization(self) -> None:
        storage._state["modelConfig"] = dict(baseURL="https://example.org", model="example", apiKey="hidden")
        cfg = models.settings()
        self.assertNotIn("hidden", str(cfg))
        approved = models.settings(Grants(rewrite=cfg["services"]["rewrite"]["token"]))
        with patch.object(models, "request", return_value={"choices":[{"message":{"content":"paper"}}]}) as req:
            self.assertIn("rewrite", self.search("未知", enhanced=True).used)
            req.assert_awaited_once()
        storage._state["modelConfig"]["model"] = "new"
        expired = models.settings()
        self.assertFalse(expired["grants"]["rewrite"])
        self.assertGreater(expired["revision"], approved["revision"])
        self.assertEqual(models.settings()["revision"], expired["revision"])

    def test_settings_do_not_restore_a_revoked_grant(self) -> None:
        from fastapi.testclient import TestClient
        from main import app

        storage._state["apiToken"] = "recall-test"
        storage._state["modelConfig"] = dict(baseURL="https://example.invalid", model="example")
        client = TestClient(app, headers={"X-TabKeep-Token": "recall-test"})
        path = "/history/recall/settings"
        self.assertEqual(TestClient(app).put(path + "?revision=0", json={"collections": False}).status_code, 401)
        self.assertEqual(client.put(path, json={"collections": False}).status_code, 422)
        initial = client.get(path).json()
        token = initial["services"]["rewrite"]["token"]
        enabled = client.post(path, json={"rewrite": token}).json()
        self.assertGreater(enabled["revision"], initial["revision"])

        def update(revision: int, **change: object) -> int:
            return client.put(path, params={"revision": revision}, json=change).status_code

        self.assertEqual(update(initial["revision"], collections=False), 409)
        self.assertEqual(update(enabled["revision"], rewrite=""), 200)
        self.assertEqual(update(enabled["revision"], rewrite=token), 409)
        revoked = client.get(path).json()
        self.assertFalse(revoked["grants"]["rewrite"])
        self.assertTrue(revoked["grants"]["collections"])
        self.assertEqual(update(revoked["revision"], rewrite=token, collections=False), 422)
        self.assertEqual(update(revoked["revision"], rewrite="invalid"), 409)
        self.assertEqual(update(revoked["revision"], collections=False), 200)
        self.assertEqual(client.get(path).json()["grants"], Grants(collections=False).model_dump())

    def test_only_one_concurrent_grant_change_at_a_revision(self) -> None:
        storage._state["modelConfig"] = dict(baseURL="https://example.invalid", model="example")
        token = models.settings()["services"]["rewrite"]["token"]
        revision = models.settings(Grants(rewrite=token))["revision"]
        start = Barrier(2)

        def write(change: Grants) -> int:
            start.wait(timeout=5)
            try:
                models.settings(change, revision=revision)
            except HTTPException as exc:
                return exc.status_code
            return 200

        with ThreadPoolExecutor(max_workers=2) as pool:
            codes = list(pool.map(write, [Grants(collections=False), Grants(rewrite="")]))
        self.assertCountEqual(codes, [200, 409])
        current = models.settings()
        self.assertEqual(current["revision"], revision + 1)
        self.assertIn(current["grants"], [
            Grants().model_dump(), Grants(collections=False, rewrite=token).model_dump()
        ])

    def test_expired_grant_cleanup_preserves_a_concurrent_revocation(self) -> None:
        storage._state["modelConfig"] = dict(baseURL="https://example.invalid", model="before")
        token = models.settings()["services"]["rewrite"]["token"]
        approved = models.settings(Grants(rewrite=token))
        storage._state["modelConfig"]["model"] = "after"
        configs = models.configs
        revoked = False

        def withdraw_during_read() -> dict:
            nonlocal revoked
            if not revoked:
                # 在读到旧授权后、自动清理前，由另一个窗口关闭收藏检索。
                revoked = True
                models.settings(Grants(collections=False))
            return configs()

        with patch.object(models, "configs", side_effect=withdraw_during_read):
            latest = models.settings()
        self.assertEqual(latest["grants"], Grants(collections=False).model_dump())
        self.assertEqual(latest["revision"], approved["revision"] + 1)
        self.assertEqual(latest, models.settings())

    def test_stable_snapshot_and_removal(self) -> None:
        with db.connect() as conn:
            for i in range(30):
                history_archive.record(conn, dict(raw_url=f"https://site.test/{i}", title="Paper", browser="edge",
                    raw_time="2026-01-01T03:00:00Z", dedupe_key=f"item{i}"), (None, set()))
        first = self.search("paper")
        self.assertEqual(len(first.rows), 20)
        indexing.refresh()
        second = self.search("paper", snapshot=first.snapshot, offset=20, cursor=first.cursor)
        self.assertEqual(len({r.id for r in first.rows+second.rows}), 32)
        self.assertEqual(self.search("经常访问的网站").rows[0].domain, "site.test")

    def test_template_link_is_not_content(self) -> None:
        from services.note.formatting import markdown_note
        kb.upsert_document(source_type="tabkeep_note", title="不应命中",
                           content=markdown_note("不应命中", self.url, None, "link"), url=self.url)
        self.assertFalse(self.search("不应命中").rows)

    def test_vector_and_rerank(self) -> None:
        from services.knowledge import vector_store
        storage._state["knowledgeConfig"] = {"embedding":dict(enabled=True, baseURL="https://test.invalid",
                                                               apiKey="fake", model="example")}
        for url in [self.url, "https://gitlab.com/abc"]:
            _, chunks = kb.upsert_document(source_type="tabkeep_note", title="Paper", url=url,
                content="桌面应用 https://private.invalid/?token=password123")
            vector_store.replace_document(chunks, [[0.1, 0.2, 0.3]]*len(chunks))
            kb.mark_embedding_status([ch.id for ch in chunks], "ready")
        config = models.settings()["services"]
        models.settings(Grants(vector=config["vector"]["token"], rerank=config["rerank"]["token"]))
        with patch.object(models, "request", side_effect=[{"data":[{"embedding":[0.1,0.2,0.3]}]},
                                                          {"results":[{"index":1},{"index":0}]}]) as request:
            result = self.search("备忘录", enhanced=True)
            self.assertEqual(result.used, ["vector","rerank"], result.notices)
            self.assertEqual(result.total, 2)
            self.assertNotIn("password123", str(request.await_args_list))
            self.assertNotIn(self.url, str(request.await_args_list))

    def test_scoped_fts_before_limit(self) -> None:
        for i in range(51):
            kb.upsert_document(source_type="tabkeep_note", title="外部收藏", content="唯一主题 不应出现",
                               url=f"https://other.test/{i}")
        kb.upsert_document(source_type="tabkeep_note", title="Paper", content="唯一主题 目标收藏",
                           url=self.url)
        rows = self.search("GitHub 唯一主题").rows
        self.assertEqual(len(rows), 1)
        self.assertIn("目标收藏", rows[0].evidence[0].text)
        self.assertIn("目标收藏", " ".join(service.collection(Context(visit=rows[0].id))))
        history.remove(history.Removal(snapshot=4, ids=[1,3]))
        self.assertFalse(self.search("唯一主题").rows)

    def test_http_auth_and_fallback(self) -> None:
        from fastapi.testclient import TestClient
        from main import app
        storage._state["apiToken"] = "recall-test"
        storage._state["modelConfig"] = dict(baseURL="https://example.org", model="example", apiKey="hidden")
        token = models.settings()["services"]["rewrite"]["token"]
        models.settings(Grants(rewrite=token))
        client = TestClient(app)
        path = "/history/recall/search"
        self.assertEqual(client.post(path, json={"q": "paper"}).status_code, 401)
        with patch.object(models, "request", side_effect=TimeoutError):
            response = client.post(path, json={"q":"paper", "enhanced":True},
                                   headers={"X-TabKeep-Token":"recall-test"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["total"], 2)
        self.assertTrue(response.json()["notices"])

    def test_fifty_queries(self) -> None:
        kb.upsert_document(source_type="tabkeep_note", title="Paper", content="支持磁贴模式的桌面便签，可离线编辑，支持同步备份和富文本。",
                           url=self.url)
        cases = [
            (["github", "GitHub 上的项目", "github.com", "在 GitHub 看过的", "GitHub 项目",
              "之前在GitHub上看过的项目", "GitHub paper", "之前在github访问的", "github 上打开的网页", "github网站"], self.url),
            (["Java", "面试", "java 面试", "之前看过的Java", "Java面试资料", "之前的面试资料", "Java 文章",
              "java 项目", "docs.org", "tutorial"], "https://docs.org/tutorial"),
            (["便签", "桌面", "桌面便签", "磁贴", "磁贴模式", "支持磁贴模式的项目", "之前找到的桌面便签",
              "之前收藏过的便签", "那个支持磁贴的项目", "GitHub 桌面便签"], self.url),
            (["离线", "离线编辑", "编辑", "备份", "同步", "富文本", "文本", "支持离线编辑的项目",
              "支持同步备份", "支持富文本的便签"], self.url),
            (["经常访问的网站", "访问最多的网站", "经常访问的paper", "频繁访问的网页", "之前常去的网站"], self.url),
            (["不存在的内容", "Kubernetes", "百度", "NeverVisited", "missing.org"], None),
        ]
        for queries, expected in cases:
            for q in queries:
                with self.subTest(q=q):
                    result = self.search(q)
                    if expected:
                        self.assertIn(expected, [r.url for r in result.rows[:5]])
                    else:
                        self.assertEqual(result.total, 0)
