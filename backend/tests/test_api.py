import asyncio
import json
import sys
import unittest
import warnings
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

warnings.filterwarnings("ignore", message="Using `httpx` with `starlette.testclient` is deprecated")

from fastapi.testclient import TestClient

from main import app
from schemas.knowledge import (
    DEFAULT_EMBEDDING_BASE_URL,
    DEFAULT_EMBEDDING_MODEL,
    KnowledgeCitation,
    KnowledgeConfig,
    KnowledgeEvalCase,
    KnowledgeHitTestItem,
    KnowledgeHitTestResponse,
)
from services import config_vault, storage
from services.knowledge import background, db, vector_store
from services.knowledge.evaluation import (
    is_refusal_answer,
    is_relevant,
    match_answer_keywords,
    matched_expectations,
)
from services.knowledge.rerank import RerankResult
from tests.helpers import IsolatedBackendState


class ApiTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.workspace = IsolatedBackendState(f"api-test-{self._testMethodName}")
        self.tmp_dir = self.workspace.setup()
        self.client = TestClient(app)
        self.token = "test-token"
        self.headers = {"X-TabKeep-Token": self.token}

    def tearDown(self) -> None:
        self.workspace.teardown()

    def initialize_config(self, extra: dict | None = None) -> None:
        storage.bootstrap_local_service()
        self.token = storage.get_api_token()
        self.headers = {"X-TabKeep-Token": self.token}
        body = {
            "modelConfig": {
                "model": "test-model",
                "baseURL": "http://example.test/v1",
                "apiKey": "test-key",
            },
            "tabCategories": [{"id": "dev", "name": "开发", "description": "技术开发"}],
            "noteAdapter": {"provider": "local"},
        }
        if extra:
            body.update(extra)
        response = self.client.post("/config/sync", headers=self.headers, json=body)
        self.assertEqual(response.status_code, 200, response.text)

    def test_config_sync_cannot_claim_or_replace_owner(self) -> None:
        forged = {"apiToken": "untrusted"}
        self.assertEqual(self.client.post("/config/sync", json=forged).status_code, 401)
        response = self.client.get("/config")
        self.assertEqual(response.status_code, 401)

        self.initialize_config()

        self.assertEqual(self.client.post("/config/sync", json=forged, headers=self.headers).status_code, 200)
        self.assertEqual(storage.get_api_token(), self.token)
        bad = self.client.get("/config", headers={"X-TabKeep-Token": "wrong"})
        self.assertEqual(bad.status_code, 401)

        ok = self.client.get("/config", headers=self.headers)
        self.assertEqual(ok.status_code, 200)
        data = ok.json()
        self.assertEqual(data["modelConfig"]["model"], "test-model")
        self.assertEqual(data["tabCategories"][0]["name"], "开发")

    def test_knowledge_config_defaults_to_siliconflow_embedding_provider(self) -> None:
        self.initialize_config()

        saved = self.client.post(
            "/knowledge/config",
            json={
                "enabled": True,
                "markdownPaths": [],
                "maxFileBytes": 1_000_000,
                "embedding": {
                    "enabled": True,
                    "baseURL": "",
                    "apiKey": "sf-test-key",
                    "model": "",
                },
            },
            headers=self.headers,
        )

        self.assertEqual(saved.status_code, 200, saved.text)
        embedding = saved.json()["embedding"]
        self.assertTrue(embedding["enabled"])
        self.assertEqual(embedding["baseURL"], DEFAULT_EMBEDDING_BASE_URL)
        self.assertEqual(embedding["model"], DEFAULT_EMBEDDING_MODEL)
        self.assertEqual(embedding["apiKey"], config_vault.MASK)
        self.assertEqual(storage.get_knowledge_config().embedding.apiKey, "sf-test-key")

        loaded = self.client.get("/knowledge/config", headers=self.headers)
        self.assertEqual(loaded.status_code, 200, loaded.text)
        self.assertEqual(loaded.json()["embedding"]["baseURL"], DEFAULT_EMBEDDING_BASE_URL)
        self.assertEqual(loaded.json()["embedding"]["model"], DEFAULT_EMBEDDING_MODEL)

    def test_custom_embedding_key_is_bound_to_endpoint(self) -> None:
        from services.knowledge.embeddings import embedding_config_ready
        from services.knowledge.rerank import rerank_config_from_embedding

        self.initialize_config({})
        def save(url: str, key: str) -> int:
            return self.client.post("/config/sync", headers=self.headers, json={"embedding": {
                "enabled": True, "customEndpoint": True, "baseURL": url, "model": "example", "apiKey": key,
            }}).status_code

        self.assertEqual(save("https://first.test/v1", "secret"), 200)
        self.assertEqual(save("https://second.test/v1", config_vault.MASK), 400)
        self.assertEqual(save("http://localhost:11434/v1", ""), 200)
        storage.init()
        config = storage.get_knowledge_config().embedding
        self.assertTrue(embedding_config_ready(config))
        self.assertEqual(config.baseURL, "http://localhost:11434/v1")
        self.assertFalse(rerank_config_from_embedding(config).enabled)

    def test_credential_migration_and_masked_updates(self) -> None:
        data = {
            "apiToken": self.token,
            "modelConfig": {"model": "chat", "baseURL": "https://example.test", "apiKey": "chat-secret"},
            "noteAdapter": {"provider": "siyuan", "token": "note-secret"},
            "knowledgeConfig": {"markdownPaths": ["notes"], "embedding": {"apiKey": "search-secret"}},
        }
        storage.CONFIG_FILE.write_text(json.dumps(data), encoding="utf-8")
        original = storage.CONFIG_FILE.read_bytes()
        with patch.object(config_vault.vault, "_read_blob", return_value=None):
            with self.assertRaises(RuntimeError):
                storage.init()
        self.assertEqual(original, storage.CONFIG_FILE.read_bytes())
        storage.init()
        storage.init()
        for secret in [self.token, "chat-secret", "note-secret", "search-secret"]:
            self.assertNotIn(secret, storage.CONFIG_FILE.read_text(encoding="utf-8"))
        model = self.client.get("/config", headers=self.headers).json()["modelConfig"]
        self.assertEqual(model["apiKey"], config_vault.MASK)
        self.assertEqual(self.client.get("/notes/config", headers=self.headers).json()["token"], config_vault.MASK)
        model["model"] = "changed"
        response = self.client.post("/config/sync", headers=self.headers, json={
            "modelConfig": model, "embedding": {"apiKey": config_vault.MASK, "enabled": True,
                "baseURL": "https://other.test", "model": "other"},
        })
        self.assertEqual(response.status_code, 200)
        storage.init()
        self.assertEqual(storage.get_model_config().apiKey, "chat-secret")
        self.assertEqual(storage.get_knowledge_config().markdownPaths, ["notes"])
        emb = storage.get_knowledge_config().embedding
        self.assertEqual((emb.apiKey, emb.model, emb.baseURL), ("search-secret", DEFAULT_EMBEDDING_MODEL, DEFAULT_EMBEDDING_BASE_URL))
        model["baseURL"] = "https://other.test"
        self.assertEqual(self.client.post("/config/sync", headers=self.headers, json={"modelConfig": model}).status_code, 400)
        model["apiKey"] = ""
        self.client.post("/config/sync", headers=self.headers, json={"modelConfig": model})
        storage.init()
        self.assertFalse(storage.get_model_config().apiKey)

    def test_legacy_embedding_provider_disabled(self) -> None:
        storage.CONFIG_FILE.write_text(json.dumps({"knowledgeConfig": {"embedding": {
            "baseURL": "https://other.test", "apiKey": "legacy-key", "enabled": True,
        }}}), encoding="utf-8")
        storage.init()
        storage.init()
        emb = storage.get_knowledge_config().embedding
        self.assertFalse(emb.enabled)
        self.assertFalse(emb.apiKey)
        self.assertNotIn("legacy-key", storage.CONFIG_FILE.read_text(encoding="utf-8"))

    def test_translation_vault_shared_with_news(self) -> None:
        from services.news import direct_translation
        ref = "a" * 32
        path = self.tmp_dir / "translation.json"
        path.write_text(json.dumps({"provider": "baidu", "credential": ref}), encoding="utf-8")
        with patch.object(direct_translation, "_config_path", return_value=path):
            self.assertIsNone(direct_translation.load_config())
            config_vault.vault._write_blob(config_vault.target("translation", ref),
                json.dumps({"baiduAppId": "example", "baiduSecret": "dummy"}).encode())
            self.assertEqual(direct_translation.load_config().baidu_secret, "dummy")

    def test_auth_can_be_disabled_for_local_development(self) -> None:
        with patch.dict("os.environ", {"TABKEEP_DISABLE_AUTH": "1"}):
            config = self.client.get("/config")
            self.assertEqual(config.status_code, 200, config.text)

            self.initialize_config()
            resync = self.client.post(
                "/config/sync",
                json={
                    "apiToken": "fresh-dev-token",
                    "modelConfig": {
                        "model": "dev-model",
                        "baseURL": "http://example.test/v1",
                        "apiKey": "dev-key",
                    },
                },
                headers={"X-TabKeep-Token": "stale-token"},
            )
            self.assertEqual(resync.status_code, 200, resync.text)

            tabs = [
                {
                    "id": 1,
                    "title": "No Auth",
                    "url": "https://example.test/no-auth",
                    "active": True,
                    "pinned": False,
                }
            ]
            saved = self.client.post("/tabs/", json=tabs)
            self.assertEqual(saved.status_code, 200, saved.text)

    def test_tabs_roundtrip_requires_auth(self) -> None:
        self.initialize_config()
        tabs = [
            {
                "id": 1,
                "title": "TabKeep",
                "url": "https://example.test",
                "active": True,
                "pinned": False,
            }
        ]

        unauthorized = self.client.post("/tabs/", json=tabs)
        self.assertEqual(unauthorized.status_code, 401)

        saved = self.client.post("/tabs/", json=tabs, headers=self.headers)
        self.assertEqual(saved.status_code, 200)
        self.assertEqual(saved.json()["received"], 1)

        loaded = self.client.get("/tabs/", headers=self.headers)
        self.assertEqual(loaded.status_code, 200)
        self.assertEqual(loaded.json()[0]["title"], "TabKeep")

    def test_tab_summary_returns_only_web_host_counts(self) -> None:
        self.initialize_config()
        self.assertEqual(self.client.get("/tabs/summary").status_code, 401)
        urls = [
            "https://private-test:private-test@Docs.Example.test:8040/private-test?token=private-test",
            "http://docs.example.test./other", "https://one.test", "http://127.0.0.1:38471",
            "https://[::1]/", "not a url", "https://[bad", "edge://settings",
            "file:///private-test.txt", "data:text/plain,private-test",
        ]
        rows = [{"id": i, "url": url, "title": "private-test", "favIconUrl": "private-test"}
                for i, url in enumerate(urls)]
        from routers import tabs
        with patch.object(tabs, "_legacy", []):
            self.client.post("/tabs/", json=rows, headers=self.headers).raise_for_status()
            summary = self.client.get("/tabs/summary", headers=self.headers)
            self.assertEqual(summary.status_code, 200)
            self.assertEqual(summary.json(), {
                "total": len(urls),
                "hosts": {"docs.example.test": 2, "one.test": 1, "127.0.0.1": 1, "::1": 1},
            })
            self.assertNotIn("private-test", summary.text)
            self.assertEqual(len(self.client.get("/tabs/", headers=self.headers).json()), len(rows))

    def test_note_discovery(self) -> None:
        import httpx
        self.initialize_config()
        self.assertEqual(self.client.get("/notes/discover").status_code, 401)
        registry = self.tmp_dir / "obsidian.json"
        first, second = self.tmp_dir / "甲", self.tmp_dir / "乙"
        first.mkdir()
        second.mkdir()
        registry.write_text(json.dumps({"vaults": {
            "a": {"path": str(first), "ts": 1}, "b": {"path": str(second), "ts": 2},
            "c": {"path": str(first)}, "d": {"path": str(first/"deleted")}, "e": None,
        }}), encoding="utf-8")
        with patch("services.note.discovery.registry_path", return_value=registry), patch(
            "services.note.discovery.httpx.AsyncClient.post"
        ) as post:
            post.return_value = httpx.Response(200, json={"code": 0, "data": {"notebooks": []}})
            response = self.client.get("/notes/discover", headers=self.headers).json()
            self.assertEqual(response["vaults"], [str(second), str(first)])
            self.assertEqual(response["siyuan"], "http://127.0.0.1:6806")
            post.assert_awaited_once_with("http://127.0.0.1:6806/api/notebook/lsNotebooks", json={})
            registry.write_text("{", encoding="utf-8")
            post.return_value = httpx.Response(401)
            auth = self.client.get("/notes/discover", headers=self.headers).json()
            self.assertEqual(auth, dict(vaults=[], siyuan=None, requires_auth=True))
            post.side_effect = httpx.ConnectError("offline")
            offline = self.client.get("/notes/discover", headers=self.headers).json()
            self.assertEqual(offline, dict(vaults=[], siyuan=None, requires_auth=False))

    def test_note_draft_token_is_bound_to_saved_endpoint(self) -> None:
        endpoint = "http://127.0.0.1:6806"
        self.initialize_config({"noteAdapter": dict(provider="siyuan", endpoint=endpoint, token="saved")})
        draft = dict(provider="siyuan", endpoint=endpoint+"/other", token=config_vault.MASK)
        with patch("services.note.siyuan.SiYuanAdapter._post") as post:
            response = self.client.post("/notes/test-draft", headers=self.headers, json=draft)
            self.assertEqual(response.status_code, 400)
            post.assert_not_called()
        self.assertEqual(storage.get_note_adapter().token, "saved")

    def test_note_draft(self) -> None:
        self.initialize_config()
        old = storage.get_note_adapter()
        vault = self.tmp_dir / "vault"
        target = vault / "TabKeep Inbox" / ".tabkeep-test"
        target.parent.mkdir(parents=True)
        target.write_text("keep", encoding="utf-8")
        result = self.client.post("/notes/test-draft", headers=self.headers,
                                  json=dict(provider="obsidian", vault=str(vault)))
        self.assertTrue(result.json()["ok"])
        self.assertEqual(target.read_text(encoding="utf-8"), "keep")
        with patch("services.note.siyuan.SiYuanAdapter._post",
                   return_value={"code": 0, "data": {"notebooks": [{"id": "abc", "name": "笔记"}]}}):
            response = self.client.post("/notes/test-draft", headers=self.headers, json=dict(provider="siyuan"))
            self.assertEqual(response.json()["notebooks"][0]["name"], "笔记")
        self.assertEqual(storage.get_note_adapter(), old)

    def test_siyuan_tree_fallback(self) -> None:
        self.initialize_config({"noteAdapter": dict(provider="siyuan")})

        async def remote(path: str, payload: dict) -> dict:
            if path.endswith("lsNotebooks"):
                return dict(code=0, data=dict(notebooks=[dict(id="a", name="学习"), dict(id="b", name="工作")]))
            if path.endswith("/query/sql"):
                return dict(code=-1, msg="disabled")
            self.assertEqual(path, "/api/filetree/listDocsByPath")
            files = []
            if payload["notebook"] == "a":
                if payload["path"] == "/":
                    files = [dict(id="p", name="技术.sy", path="/p.sy", subFileCount=1)]
                else:
                    files = [dict(id="q", name="MySQL.sy", path="/p/q.sy")]
            return dict(code=0, data=dict(files=files))

        with patch("services.note.siyuan.SiYuanAdapter._post", side_effect=remote):
            options = dict(enabled=True, confirm=False, create=True, preferences="面试放到 不存在/面试")
            result = self.client.post("/notes/collection", json=options, headers=self.headers)
            self.assertEqual(result.status_code, 422)
            options["preferences"] = "面试放到 学习/求职"
            result = self.client.post("/notes/collection", json=options, headers=self.headers)
            self.assertEqual(result.status_code, 200)
            books = self.client.get("/notes/notebooks", headers=self.headers).json()
            self.assertTrue(books[0]["confirm_folder"])
            for title, expected in [("MySQL索引", "学习/技术/MySQL"), ("面试", "学习/求职"), ("未知", "")]:
                result = self.client.post("/notes/collection/preview", headers=self.headers,
                                          json=dict(title=title, url="https://example.test"))
                self.assertEqual(result.json()["folder"], expected)

    def test_siyuan_archive(self) -> None:
        import sqlite3

        self.initialize_config({"noteAdapter": dict(provider="siyuan", defaultNotebook="a")})
        sql = sqlite3.connect(":memory:", check_same_thread=False)
        self.addCleanup(sql.close)
        sql.row_factory = sqlite3.Row
        sql.execute("CREATE TABLE blocks(id,box,hpath,type,content,root_id,sort)")
        sql.executemany("INSERT INTO blocks VALUES(?,?,?,'d',NULL,NULL,0)", [
            ("001","a","/AI"), ("002","a","/AI/RAG"), ("003","a","/AI/向量检索"),
            ("004","b","/项目"), ("005","a","/重复"), ("006","a","/重复")])
        sql.execute("INSERT INTO blocks VALUES('p','a',NULL,'p','混合检索向量召回算法实践案例','003',1)")
        writes = []

        async def remote(path: str, payload: dict) -> dict:
            if path.endswith("lsNotebooks"):
                return dict(code=0, data=dict(notebooks=[dict(id="a", name="技术"), dict(id="b", name="工作")]))
            if path == "/api/query/sql":
                return dict(code=0, data=[dict(r) for r in sql.execute(payload["stmt"])])
            writes.append(payload)
            if path.endswith("insertBlock"):
                return dict(code=0)
            self.assertEqual(path, "/api/filetree/createDocWithMd")
            doc = f"new{len(writes)}"
            sql.execute("INSERT INTO blocks VALUES(?,?,?,'d',NULL,NULL,0)", (doc, payload["notebook"], payload["path"]))
            return dict(code=0, data=doc)

        def post(path: str, **data: object) -> dict:
            response = self.client.post("/notes/"+path, json=data, headers=self.headers)
            self.assertEqual(response.status_code, 200, response.text)
            return response.json()

        with patch("services.note.siyuan.SiYuanAdapter._post", side_effect=remote):
            settings = dict(enabled=True, related=True, learn=True, preferences="面试放到 工作/项目")
            cfg = post("collection", **settings)
            self.assertTrue(cfg["siyuan"])
            self.assertNotIn("技术/重复", cfg["folders"])
            books = self.client.get("/notes/notebooks", headers=self.headers).json()
            self.assertTrue(all(b["auto_organize"] and b["confirm_folder"] for b in books))
            preview = "collection/preview"
            url = "https://example.test/article"
            payload = dict(title="RAG实践", url=url, content="混合检索向量召回算法实践案例")
            result = post(preview, **payload)
            self.assertEqual(result["folder"], "技术/AI/RAG")
            self.assertEqual(result["links"], ["技术/AI/向量检索"])
            self.assertEqual(post(preview, url=url, title="面试")["folder"], "工作/项目")
            self.assertFalse(post("save", **payload, notebook_id="a", collection_folder="工作/项目")["ok"])
            self.assertFalse(post("save", **payload, notebook_id="a", collection_folder="技术/已删除")["ok"])
            self.assertFalse(writes)
            req = dict(**payload, notebook_id="b", collection_folder="工作/项目")
            self.assertTrue(post("save", **req)["ok"])
            self.assertTrue(writes[0]["path"].startswith("/项目/RAG实践-"))
            self.assertEqual(writes[0]["notebook"], "b")
            self.assertIn("#RAG#", writes[0]["markdown"])
            self.assertIn("siyuan://blocks/003", writes[0]["markdown"])
            self.assertTrue(post("save", **req)["duplicate"])
            self.assertEqual(len(writes), 1)
            self.assertEqual(post(preview, title="RAG实践进阶", url=url)["folder"], "工作/项目")
            post("collection", **settings, confirm=False)
            self.assertTrue(post("save", title="面试", url=url+"2", notebook_id="")["ok"])
            self.assertEqual(writes[-1]["notebook"], "b")
            self.assertTrue(post("save", **payload, notebook_id="a", target_doc="20260101100000-abcdefg")["ok"])
            self.assertEqual(writes[-1]["parentID"], "20260101100000-abcdefg")

    def test_smart_collection_roundtrip(self) -> None:
        vault = self.tmp_dir / "vault"
        for folder in ("github", "AI/RAG", "研究", "求职/面试"):
            (vault / folder).mkdir(parents=True)
        (vault / "研究/向量索引.md").write_text("混合检索和向量召回算法", encoding="utf-8")
        self.initialize_config({"noteAdapter": {"provider": "obsidian", "vault": str(vault)}})

        def post(path: str, **data: object) -> dict:
            response = self.client.post("/notes/"+path, headers=self.headers, json=data)
            self.assertEqual(response.status_code, 200, response.text)
            return response.json()

        options = dict(enabled=True, related=True, learn=True, preferences="面试相关内容放到 求职/面试")
        post("collection", **options)
        books = self.client.get("/notes/notebooks", headers=self.headers).json()
        self.assertTrue(books[0]["confirm_folder"])
        url = "https://github.com/org/demo"
        preview = "collection/preview"
        self.assertEqual(post(preview, url=url, title="RAG面试")["folder"], "求职/面试")
        self.assertEqual(post(preview, url=url, title="未知")["folder"], "")
        match = post(preview, url=url, title="混合检索和向量召回算法")
        self.assertEqual(match["folder"], "研究")
        self.assertEqual(match["links"], ["研究/向量索引"])
        self.assertEqual(post(preview, url=url, title="GitHub - RAG实践")["folder"], "AI/RAG")
        self.assertEqual(post(preview, url=url, title="GitHub", content="介绍 RAG技术")["folder"], "AI/RAG")
        payload = dict(url=url, title="RAG实践", content="混合检索和向量召回算法",
                       notebook_id="obsidian", mode="full")
        self.assertFalse(post("save", **payload, collection_folder="../outside")["ok"])
        saved = post("save", **payload, collection_folder="研究")
        self.assertTrue(saved["note_id"].startswith("研究/"))
        self.assertIn("[[研究/向量索引]]", (vault/saved["note_id"]).read_text(encoding="utf-8"))
        self.assertTrue(post("save", **payload, collection_folder="研究")["duplicate"])
        self.assertEqual(post(preview, url=url, title="RAG实践进阶")["folder"], "研究")

    def test_collection_folder_safety(self) -> None:
        vault = self.tmp_dir / "vault"
        (vault/"手选").mkdir(parents=True)
        self.initialize_config({"noteAdapter": {"provider": "obsidian", "vault": str(vault)}})
        options = dict(enabled=True, preferences="ComfyUI 和 LoRA 放到 绘画/训练")
        for patch_data in ({}, {"create": True, "preferences": "训练放到 ../outside"}):
            response = self.client.post("/notes/collection", headers=self.headers, json={**options, **patch_data})
            self.assertEqual(response.status_code, 422)
        options.update(create=True, confirm=False, rules=[dict(domain="demo.test", kind="教程", folder="手选")])
        self.assertEqual(self.client.post("/notes/collection", headers=self.headers, json=options).status_code, 200)
        for host, expected in [("demo.test", "手选/"), ("other.test", "绘画/训练/")]:
            payload = dict(title="LoRA训练", url="https://"+host, notebook_id="obsidian")
            response = self.client.post("/notes/save", headers=self.headers, json=payload)
            self.assertTrue(response.json()["note_id"].startswith(expected), response.text)

    def test_page_knowledge_delta(self) -> None:
        self.initialize_config()
        url = "https://example.test/rag"
        old = "检索系统首先召回前 20 条候选文档，然后执行重排序。"
        changed = old.replace("20", "50")
        code = "```python\nlimit = 20\n\nprint(limit)\n```"
        db.upsert_document(source_type="markdown", title="RAG 检索实践", content=old+"\n\n"+code, url=url)
        payload = dict(title="RAG 检索", url=url+"?utm_source=demo")
        self.assertEqual(self.client.post("/knowledge/page", json=payload).status_code, 401)
        result = self.client.post("/knowledge/page", headers=self.headers, json=payload).json()
        self.assertEqual(result["matches"][0]["reason"], "同一网页")
        self.assertEqual(result["passages"], [])
        payload["content"] = "\n\n".join(["# 检索", old, changed, code, "新增一段文字"])
        result = self.client.post("/knowledge/page", headers=self.headers, json=payload).json()
        parts = result["passages"]
        self.assertTrue(parts[0]["heading"])
        self.assertEqual([bool(p["coveredBy"]) for p in parts], [False, True, False, True, False])
        self.assertEqual(parts[2]["previous"], old)
        self.assertEqual(parts[3]["text"], code)
        self.assertFalse(parts[4]["similarBy"])
        self.assertEqual(len(result["matches"]), 1)

    def test_page_knowledge_controls(self) -> None:
        self.initialize_config()
        url = "https://private.example.test/path"
        with patch("services.knowledge.page._blocked", return_value=True):
            result = self.client.post("/knowledge/page", headers=self.headers, json=dict(url=url))
            self.assertEqual(result.json(), dict(state="excluded", matches=[], passages=[]))
        for invalid in ("file:///notes", "https://user:secret@example.test/"):
            response = self.client.post("/knowledge/page", headers=self.headers, json=dict(url=invalid))
            self.assertEqual(response.json()["state"], "excluded")
        storage.set_knowledge_config(KnowledgeConfig(enabled=False))
        result = self.client.post("/knowledge/page", headers=self.headers, json=dict(url=url))
        self.assertEqual(result.json()["state"], "disabled")

    def test_page_knowledge_append_preserves_old_entries(self) -> None:
        self.initialize_config()
        background.initialize()
        parts = ["用户注册时的流程图", "MySQL 查询缓存机制"]
        for i, part in enumerate(parts):
            response = self.client.post("/notes/save", headers=self.headers, json=dict(
                title=part, url=f"https://example.org/{i}", content=part, notebook_id="local", mode="full"))
            self.assertTrue(response.json()["ok"])
        for _ in parts:
            self.assertTrue(asyncio.run(background.step()))
        result = self.client.post("/knowledge/page", headers=self.headers, json=dict(
            url="https://example.org/both", content="\n\n".join(parts)))
        self.assertEqual([p["coveredBy"] for p in result.json()["passages"]], parts)

    def test_notes_save_auto_indexes_into_knowledge(self) -> None:
        self.initialize_config()
        background.initialize()
        payload = {
            "title": "自动入库测试",
            "url": "https://example.test/note",
            "excerpt": "短摘要",
            "content": "这是一条会自动进入 RAG 知识库的内容。",
            "notebook_id": "inbox",
            "target_doc": None,
            "mode": "summary",
        }

        saved = self.client.post("/notes/save", json=payload, headers=self.headers)
        self.assertEqual(saved.status_code, 200, saved.text)
        self.assertTrue(saved.json()["ok"])
        self.assertEqual(background.status()["pending"], 1)
        self.assertTrue(asyncio.run(background.step()))

        search = self.client.post(
            "/knowledge/search",
            json={"query": "自动进入 RAG", "limit": 5},
            headers=self.headers,
        )
        self.assertEqual(search.status_code, 200, search.text)
        data = search.json()
        self.assertTrue(data["ok"])
        self.assertEqual(len(data["items"]), 1)
        self.assertEqual(data["items"][0]["sourceType"], "tabkeep_note")

    def test_skill_generation_endpoints_are_unavailable(self) -> None:
        for path in ("/knowledge/skill/draft", "/knowledge/skill/export"):
            with self.subTest(path=path):
                response = self.client.post(path, json={}, headers=self.headers)
                self.assertEqual(response.status_code, 404)

    def test_notes_summarize_returns_structured_review_markdown(self) -> None:
        self.initialize_config()

        async def fake_chat_completion(_config, _messages):
            return """
            {
              "problem": "解释 TabKeep 摘要收藏如何沉淀知识。",
              "summary": "文章强调收藏不能只保存链接,需要保留问题、摘录、可复用点和复习问题。",
              "key_excerpts": ["收藏失效往往不是因为没有摘要,而是未来不知道当初为什么存。"],
              "reusable_points": ["保存技术文章时同步生成复习问题。"],
              "review_questions": ["为什么复习问题能提升后续 RAG 检索?"],
              "images": []
            }
            """

        with patch("services.summarizer.chat_completion", side_effect=fake_chat_completion):
            response = self.client.post(
                "/notes/summarize",
                json={
                    "title": "摘要收藏升级",
                    "url": "https://example.test/clip",
                    "content": "# 摘要收藏\n\n收藏失效往往不是因为没有摘要。",
                },
                headers=self.headers,
            )

        self.assertEqual(response.status_code, 200, response.text)
        data = response.json()
        self.assertTrue(data["ok"])
        markdown = data["summary_markdown"]
        self.assertIn("## 主题\n\n解释 TabKeep 摘要收藏如何沉淀知识。", markdown)
        self.assertIn("## 关键原文摘录", markdown)
        self.assertIn("> 收藏失效往往不是因为没有摘要", markdown)
        self.assertIn("## 复习问题", markdown)
        self.assertIn("- 为什么复习问题能提升后续 RAG 检索?", markdown)

    def test_notes_summarize_reports_invalid_structured_output(self) -> None:
        self.initialize_config()

        async def fake_chat_completion(_config, _messages):
            return "这不是 JSON"

        with patch("services.summarizer.chat_completion", side_effect=fake_chat_completion):
            response = self.client.post(
                "/notes/summarize",
                json={
                    "title": "坏输出",
                    "url": "https://example.test/bad",
                    "content": "正文",
                },
                headers=self.headers,
            )

        self.assertEqual(response.status_code, 200, response.text)
        data = response.json()
        self.assertFalse(data["ok"])
        self.assertIn("合法 JSON", data["error"])

    def test_knowledge_reindex_from_markdown_path(self) -> None:
        notes_dir = self.tmp_dir / "markdown-source"
        notes_dir.mkdir()
        (notes_dir / "rag.md").write_text(
            "---\ntags: [rag, graph]\n---\n\n# 知识库接口测试\n\n## 图谱接口\n\n接口重建索引可以搜索。相关 [[related]]。",
            encoding="utf-8",
        )
        (notes_dir / "related.md").write_text("# related\n\n图谱关联文档。", encoding="utf-8")
        self.initialize_config(
            {
                "knowledgeConfig": {
                    "enabled": True,
                    "markdownPaths": [str(notes_dir)],
                    "maxFileBytes": 1_000_000,
                    "embedding": {
                        "enabled": False,
                        "baseURL": "",
                        "apiKey": "",
                        "model": "",
                    },
                }
            }
        )

        reindex = self.client.post("/knowledge/reindex", headers=self.headers)
        self.assertEqual(reindex.status_code, 200, reindex.text)
        self.assertEqual(reindex.json()["documentsIndexed"], 2)

        documents = self.client.get(
            "/knowledge/documents",
            params={"sourceType": "markdown", "limit": 10},
            headers=self.headers,
        )
        self.assertEqual(documents.status_code, 200, documents.text)
        document_data = documents.json()
        self.assertTrue(document_data["ok"])
        self.assertEqual(document_data["total"], 2)
        self.assertEqual(
            {item["sourceType"] for item in document_data["items"]},
            {"markdown"},
        )
        self.assertTrue(all(item["contentHash"] for item in document_data["items"]))
        self.assertTrue(all(item["paragraphCount"] >= 1 for item in document_data["items"]))
        self.assertTrue(all(item["chunkCount"] >= 1 for item in document_data["items"]))

        search = self.client.post(
            "/knowledge/search",
            json={"query": "接口重建索引", "limit": 5},
            headers=self.headers,
        )
        self.assertEqual(search.status_code, 200, search.text)
        self.assertEqual(len(search.json()["items"]), 1)

        hit_test = self.client.post(
            "/knowledge/hit-test",
            json={"query": "接口重建索引", "limit": 5, "searchMode": "fts", "minScore": 0},
            headers=self.headers,
        )
        self.assertEqual(hit_test.status_code, 200, hit_test.text)
        hit_data = hit_test.json()
        self.assertTrue(hit_data["ok"])
        self.assertEqual(hit_data["searchMode"], "fts")
        self.assertEqual(hit_data["sourceMode"], "fts")
        self.assertGreaterEqual(len(hit_data["items"]), 1)
        self.assertEqual(hit_data["items"][0]["matchedBy"], ["fts"])
        self.assertIn("rrfScore", hit_data["items"][0])

        graph = self.client.get(
            "/knowledge/graph",
            params={"layer": "concepts", "query": "图谱", "limit": 100},
            headers=self.headers,
        )
        self.assertEqual(graph.status_code, 200, graph.text)
        graph_data = graph.json()
        self.assertTrue(graph_data["ok"])
        self.assertGreaterEqual(graph_data["stats"]["nodes"], 2)
        self.assertTrue(any(node["kind"] == "heading" for node in graph_data["nodes"]))

        first_rebuild = self.client.post("/knowledge/graph/rebuild", headers=self.headers)
        second_rebuild = self.client.post("/knowledge/graph/rebuild", headers=self.headers)
        self.assertEqual(first_rebuild.status_code, 200, first_rebuild.text)
        self.assertEqual(second_rebuild.status_code, 200, second_rebuild.text)
        self.assertEqual(first_rebuild.json()["nodes"], second_rebuild.json()["nodes"])
        self.assertEqual(first_rebuild.json()["edges"], second_rebuild.json()["edges"])

        topics = self.client.get(
            "/knowledge/topics",
            params={"query": "rag", "limit": 20},
            headers=self.headers,
        )
        self.assertEqual(topics.status_code, 200, topics.text)
        topics_data = topics.json()
        self.assertTrue(topics_data["ok"])
        self.assertGreaterEqual(topics_data["stats"]["topics"], 1)

        topic_id = topics_data["topics"][0]["id"]
        detail = self.client.get(f"/knowledge/topics/{topic_id}", headers=self.headers)
        self.assertEqual(detail.status_code, 200, detail.text)
        detail_data = detail.json()
        self.assertTrue(detail_data["ok"])
        self.assertGreaterEqual(len(detail_data["documents"]), 1)
        self.assertGreaterEqual(len(detail_data["evidence"]), 1)

        export = self.client.post(f"/knowledge/topics/{topic_id}/export", headers=self.headers)
        self.assertEqual(export.status_code, 200, export.text)
        export_data = export.json()
        self.assertTrue(export_data["ok"], export_data.get("error"))
        self.assertEqual(export_data["provider"], "local")

    def test_knowledge_sync_all_runs_local_and_skips_unconfigured_siyuan(self) -> None:
        notes_dir = self.tmp_dir / "markdown-source"
        notes_dir.mkdir()
        (notes_dir / "one.md").write_text("# 一键同步\n\n统一按钮会索引本地 Markdown。", encoding="utf-8")
        self.initialize_config(
            {
                "knowledgeConfig": {
                    "enabled": True,
                    "markdownPaths": [str(notes_dir)],
                    "maxFileBytes": 1_000_000,
                    "embedding": {
                        "enabled": False,
                        "baseURL": "",
                        "apiKey": "",
                        "model": "",
                    },
                },
                "noteAdapter": {"provider": "local"},
            }
        )

        response = self.client.post("/knowledge/sync/all", headers=self.headers)

        self.assertEqual(response.status_code, 200, response.text)
        data = response.json()
        self.assertTrue(data["ok"], data.get("errors"))
        self.assertEqual(data["documentsIndexed"], 1)
        sources = {source["source"]: source for source in data["sources"]}
        self.assertFalse(sources["local"]["skipped"])
        self.assertTrue(sources["siyuan"]["skipped"])
        self.assertIn("未配置", sources["siyuan"]["reason"])

    def test_knowledge_sync_all_skips_sources_without_configuration(self) -> None:
        self.initialize_config(
            {
                "knowledgeConfig": {
                    "enabled": True,
                    "markdownPaths": [],
                    "maxFileBytes": 1_000_000,
                    "embedding": {
                        "enabled": False,
                        "baseURL": "",
                        "apiKey": "",
                        "model": "",
                    },
                },
                "noteAdapter": {"provider": "local"},
            }
        )

        response = self.client.post("/knowledge/sync/all", headers=self.headers)

        self.assertEqual(response.status_code, 200, response.text)
        data = response.json()
        self.assertTrue(data["ok"], data.get("errors"))
        self.assertEqual(data["documentsIndexed"], 0)
        sources = {source["source"]: source for source in data["sources"]}
        self.assertTrue(sources["local"]["skipped"])
        self.assertTrue(sources["siyuan"]["skipped"])

    def test_knowledge_eval_cases_run_retrieval_metrics(self) -> None:
        self.initialize_config()
        db.upsert_document(
            source_type="markdown",
            title="RAG 评估记录",
            content="# RAG 评估记录\n\nAlphaEvalTarget 是用于验证检索评估台的命中词。",
            path="rag-eval.md",
        )

        created = self.client.post(
            "/knowledge/eval/cases",
            json={
                "question": "AlphaEvalTarget",
                "expectedText": "AlphaEvalTarget",
                "expectedPath": "rag-eval.md",
                "isCore": True,
                "note": "测试评估台",
            },
            headers=self.headers,
        )
        self.assertEqual(created.status_code, 200, created.text)
        case = created.json()
        self.assertEqual(case["question"], "AlphaEvalTarget")
        self.assertTrue(case["isCore"])

        listed = self.client.get("/knowledge/eval/cases", headers=self.headers)
        self.assertEqual(listed.status_code, 200, listed.text)
        self.assertEqual(len(listed.json()), 1)

        result = self.client.post(
            "/knowledge/eval/run",
            json={"caseIds": [case["id"]], "limit": 5, "searchMode": "fts"},
            headers=self.headers,
        )

        self.assertEqual(result.status_code, 200, result.text)
        data = result.json()
        self.assertTrue(data["ok"])
        self.assertEqual(data["total"], 1)
        self.assertEqual(data["hitCount"], 1)
        self.assertEqual(data["recallAtK"], 1)
        self.assertGreater(data["mrr"], 0)
        self.assertEqual(data["top1Accuracy"], 1)
        self.assertEqual(data["rankDistribution"], [{"rank": 1, "count": 1}])
        self.assertEqual(data["results"][0]["rank"], 1)
        self.assertTrue(data["results"][0]["hits"][0]["relevant"])
        self.assertIn("text", data["results"][0]["hits"][0]["matchedExpectations"])
        self.assertTrue(data["runId"])
        self.assertEqual(data["dataset"], "tabkeep-mysql-notes-v2")
        self.assertEqual(data["datasetVersion"], "v2")
        self.assertEqual(len(data["caseSetHash"]), 64)
        self.assertGreaterEqual(data["indexStatus"]["documents"], 1)
        self.assertEqual(len(data["indexStatus"]["contentHashFingerprint"]), 64)

        history = self.client.get("/knowledge/eval/runs", headers=self.headers)
        self.assertEqual(history.status_code, 200, history.text)
        self.assertEqual(len(history.json()), 1)
        self.assertEqual(history.json()[0]["runId"], data["runId"])
        self.assertEqual(history.json()[0]["searchMode"], "fts")
        self.assertEqual(history.json()[0]["datasetVersion"], "v2")

        latest = self.client.get("/knowledge/eval/runs/latest", headers=self.headers)
        self.assertEqual(latest.status_code, 200, latest.text)
        self.assertEqual(latest.json()["runId"], data["runId"])
        self.assertEqual(latest.json()["result"]["mrr"], data["mrr"])
        self.assertTrue(latest.json()["result"]["results"][0]["case"]["isCore"])

        selected = self.client.get(
            f"/knowledge/eval/runs/{data['runId']}",
            headers=self.headers,
        )
        self.assertEqual(selected.status_code, 200, selected.text)
        self.assertEqual(selected.json()["result"]["results"][0]["rank"], 1)

    def test_knowledge_eval_defaults_to_active_dataset(self) -> None:
        self.initialize_config()

        active = self.client.post(
            "/knowledge/eval/cases",
            json={
                "question": "正式集问题",
                "expectedText": "正式集答案锚点",
            },
            headers=self.headers,
        )
        legacy = self.client.post(
            "/knowledge/eval/cases",
            json={
                "question": "历史集问题",
                "expectedText": "历史集答案锚点",
                "dataset": "legacy",
            },
            headers=self.headers,
        )
        previous_version = self.client.post(
            "/knowledge/eval/cases",
            json={
                "question": "旧版 MySQL 笔记集问题",
                "expectedText": "旧版锚点",
                "dataset": "tabkeep-mysql-notes",
            },
            headers=self.headers,
        )

        self.assertEqual(active.status_code, 200, active.text)
        self.assertEqual(legacy.status_code, 200, legacy.text)
        self.assertEqual(previous_version.status_code, 200, previous_version.text)
        self.assertEqual(active.json()["dataset"], "tabkeep-mysql-notes-v2")
        self.assertEqual(legacy.json()["dataset"], "legacy")

        listed = self.client.get("/knowledge/eval/cases", headers=self.headers)

        self.assertEqual(listed.status_code, 200, listed.text)
        self.assertEqual([item["id"] for item in listed.json()], [active.json()["id"]])
        self.assertEqual(listed.json()[0]["dataset"], "tabkeep-mysql-notes-v2")
        self.assertEqual(len(db.list_eval_cases("legacy")), 1)
        self.assertEqual(len(db.list_eval_cases("tabkeep-mysql-notes")), 1)

        async def fake_hit_test(*_args: object, **_kwargs: object) -> KnowledgeHitTestResponse:
            return KnowledgeHitTestResponse(
                ok=True,
                query="正式集问题",
                searchMode="fts",
                sourceMode="fts",
                items=[],
            )

        with patch("services.knowledge.evaluation.hit_test_knowledge", side_effect=fake_hit_test):
            result = self.client.post(
                "/knowledge/eval/run",
                json={"limit": 5, "searchMode": "fts"},
                headers=self.headers,
            )

        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(result.json()["total"], 1)

    def test_knowledge_eval_calculates_precision_with_multiple_relevant_targets(self) -> None:
        self.initialize_config()
        created = self.client.post(
            "/knowledge/eval/cases",
            json={
                "question": "哪些资料解释了混合检索？",
                "caseType": "natural",
                "expectedDocumentId": "doc-primary",
                "additionalRelevantTargets": [
                    {
                        "documentId": "doc-secondary",
                        "title": "补充资料",
                    }
                ],
            },
            headers=self.headers,
        )
        self.assertEqual(created.status_code, 200, created.text)
        case = created.json()
        self.assertEqual(len(case["additionalRelevantTargets"]), 1)
        self.assertEqual(case["additionalRelevantTargets"][0]["documentId"], "doc-secondary")

        items = [
            KnowledgeHitTestItem(
                documentId=document_id,
                paragraphId=f"paragraph-{rank}",
                chunkId=f"chunk-{rank}",
                title=title,
                sourceType="markdown",
                path=f"{document_id}.md",
                content=f"{title}正文",
                rank=rank,
                matchedBy=["fts"],
            )
            for rank, document_id, title in [
                (1, "doc-primary", "主要资料"),
                (2, "doc-noise-a", "无关资料 A"),
                (3, "doc-secondary", "补充资料"),
                (4, "doc-noise-b", "无关资料 B"),
            ]
        ]

        async def fake_hit_test(*_args: object, **_kwargs: object) -> KnowledgeHitTestResponse:
            return KnowledgeHitTestResponse(
                ok=True,
                query="哪些资料解释了混合检索？",
                searchMode="hybrid",
                sourceMode="hybrid",
                items=items,
            )

        with patch("services.knowledge.evaluation.hit_test_knowledge", side_effect=fake_hit_test):
            result = self.client.post(
                "/knowledge/eval/run",
                json={"caseIds": [case["id"]], "limit": 4, "searchMode": "hybrid"},
                headers=self.headers,
            )

        self.assertEqual(result.status_code, 200, result.text)
        data = result.json()
        self.assertEqual(data["recallAtK"], 1)
        self.assertEqual(data["precisionAtK"], 0.5)
        self.assertEqual(data["typeSummaries"][0]["precisionAtK"], 0.5)
        evaluated = data["results"][0]
        self.assertEqual(evaluated["relevantHitCount"], 2)
        self.assertEqual(evaluated["precisionAtK"], 0.5)
        self.assertEqual(evaluated["hits"][0]["matchedTargetIndexes"], [0])
        self.assertEqual(evaluated["hits"][2]["matchedTargetIndexes"], [1])
        self.assertFalse(evaluated["hits"][1]["relevant"])

    def test_knowledge_eval_answer_keywords_accept_aliases(self) -> None:
        answer = (
            "当来源片段不足时，系统应明确说没有足够依据。"
            "划词翻译依赖快捷键和翻译结果展示。"
            "固定区域翻译框适合重复翻译同一区域。"
            "OCR 文本可以使用段落模式处理。"
            "直接照抄标题会导致指标虚高。"
        )
        matched, missing = match_answer_keywords(
            answer,
            [
                "不足时说明资料不足",
                "Selection",
                "Translate",
                "Region",
                "Box",
                "paragraph",
                "指标会虚高",
            ],
        )

        self.assertEqual(missing, [])
        self.assertIn("不足时说明资料不足", matched)
        self.assertIn("paragraph", matched)

    def test_knowledge_eval_refusal_accepts_evidence_absence_phrasing(self) -> None:
        self.assertTrue(
            is_refusal_answer("没有任何信息表明 TabKeep 能够诊断疾病，也无法依据现有资料断定。")
        )

    def test_knowledge_eval_runs_answer_quality_when_requested(self) -> None:
        self.initialize_config()
        db.upsert_document(
            source_type="markdown",
            title="答案评估记录",
            content=(
                "# 答案评估记录\n\n"
                "AlphaAnswerTarget 的正确答案来自本地知识库，并且需要引用检索上下文。"
            ),
            path="answer-eval.md",
        )

        created = self.client.post(
            "/knowledge/eval/cases",
            json={
                "question": "AlphaAnswerTarget 本地知识库 检索上下文",
                "caseType": "natural",
                "expectedText": "AlphaAnswerTarget 的正确答案来自本地知识库",
                "expectedPath": "answer-eval.md",
                "expectedAnswer": "AlphaAnswerTarget 的正确答案来自本地知识库。",
                "answerKeywords": "AlphaAnswerTarget, 本地知识库, 检索上下文",
            },
            headers=self.headers,
        )
        self.assertEqual(created.status_code, 200, created.text)
        case = created.json()
        self.assertEqual(case["expectedAnswer"], "AlphaAnswerTarget 的正确答案来自本地知识库。")
        self.assertEqual(case["answerKeywords"], "AlphaAnswerTarget, 本地知识库, 检索上下文")
        self.assertFalse(case["shouldRefuse"])

        async def fake_chat_completion(_config, messages):
            self.assertTrue(any("AlphaAnswerTarget" in str(message) for message in messages))
            return "AlphaAnswerTarget 的正确答案来自本地知识库，并且这点由检索上下文支撑。"

        with patch("services.knowledge.evaluation.chat_completion", side_effect=fake_chat_completion):
            result = self.client.post(
                "/knowledge/eval/run",
                json={
                    "caseIds": [case["id"]],
                    "limit": 5,
                    "searchMode": "fts",
                    "evaluateAnswer": True,
                },
                headers=self.headers,
            )

        self.assertEqual(result.status_code, 200, result.text)
        data = result.json()
        self.assertEqual(data["retrievalEvaluated"], 1)
        self.assertEqual(data["hitCount"], 1)
        self.assertEqual(data["answerEligible"], 1)
        self.assertEqual(data["answerLimit"], 1)
        self.assertEqual(data["answerEvaluated"], 1)
        self.assertEqual(data["answerPassCount"], 1)
        self.assertEqual(data["answerAccuracy"], 1)
        item = data["results"][0]
        self.assertTrue(item["answerEvaluated"])
        self.assertTrue(item["answerOk"])
        self.assertEqual(item["answerIssueType"], "ok")
        self.assertIn("本地知识库", item["matchedAnswerKeywords"])
        self.assertEqual(item["missingAnswerKeywords"], [])

    def test_knowledge_eval_answer_limit_caps_model_calls(self) -> None:
        self.initialize_config()
        db.upsert_document(
            source_type="markdown",
            title="答案抽样记录",
            content=(
                "# 答案抽样记录\n\n"
                "AlphaLimitOne 来自第一条知识。\n\n"
                "AlphaLimitTwo 来自第二条知识。"
            ),
            path="answer-limit.md",
        )
        case_ids: list[str] = []
        for question, expected in [
            ("AlphaLimitOne", "AlphaLimitOne 来自第一条知识"),
            ("AlphaLimitTwo", "AlphaLimitTwo 来自第二条知识"),
        ]:
            created = self.client.post(
                "/knowledge/eval/cases",
                json={
                    "question": question,
                    "expectedText": expected,
                    "expectedPath": "answer-limit.md",
                    "expectedAnswer": expected,
                    "answerKeywords": question,
                },
                headers=self.headers,
            )
            self.assertEqual(created.status_code, 200, created.text)
            case_ids.append(created.json()["id"])

        calls = 0

        async def fake_chat_completion(_config, _messages):
            nonlocal calls
            calls += 1
            return "AlphaLimitOne 来自第一条知识。"

        with patch("services.knowledge.evaluation.chat_completion", side_effect=fake_chat_completion):
            result = self.client.post(
                "/knowledge/eval/run",
                json={
                    "caseIds": case_ids,
                    "limit": 5,
                    "searchMode": "fts",
                    "evaluateAnswer": True,
                    "answerLimit": 1,
                },
                headers=self.headers,
            )

        self.assertEqual(result.status_code, 200, result.text)
        data = result.json()
        self.assertEqual(data["answerEligible"], 2)
        self.assertEqual(data["answerLimit"], 1)
        self.assertEqual(data["answerEvaluated"], 1)
        self.assertEqual(calls, 1)

    def test_knowledge_eval_runs_ragas_metrics_when_requested(self) -> None:
        self.initialize_config()
        db.upsert_document(
            source_type="markdown",
            title="Ragas 评估记录",
            content="# Ragas 评估记录\n\nRagasTarget 使用标准化指标评估生成答案。",
            path="ragas-eval.md",
        )
        created = self.client.post(
            "/knowledge/eval/cases",
            json={
                "question": "RagasTarget",
                "expectedText": "RagasTarget 使用标准化指标",
                "expectedPath": "ragas-eval.md",
                "expectedAnswer": "RagasTarget 使用标准化指标评估生成答案。",
                "answerKeywords": "RagasTarget, 标准化指标",
            },
            headers=self.headers,
        )
        self.assertEqual(created.status_code, 200, created.text)
        case = created.json()

        async def fake_chat_completion(_config, _messages):
            return "RagasTarget 使用标准化指标评估生成答案。"

        async def fake_ragas_evaluation(**kwargs):
            self.assertIn("RagasTarget", kwargs["question"])
            self.assertTrue(kwargs["contexts"])
            self.assertIn("标准化指标", kwargs["reference"])
            return {
                "ragasEvaluated": True,
                "ragasFaithfulness": 0.91,
                "ragasFactualCorrectness": 0.82,
                "ragasContextPrecision": 0.73,
                "ragasContextRecall": 0.79,
                "ragasAnswerRelevance": 0.88,
                "ragasError": None,
            }

        with (
            patch("services.knowledge.evaluation.chat_completion", side_effect=fake_chat_completion),
            patch(
                "services.knowledge.evaluation.evaluate_ragas_answer",
                side_effect=fake_ragas_evaluation,
            ),
        ):
            response = self.client.post(
                "/knowledge/eval/run",
                json={
                    "caseIds": [case["id"]],
                    "limit": 5,
                    "searchMode": "fts",
                    "evaluateAnswer": True,
                    "evaluateRagas": True,
                },
                headers=self.headers,
            )

        self.assertEqual(response.status_code, 200, response.text)
        data = response.json()
        self.assertTrue(data["ragasRequested"])
        self.assertEqual(data["ragasEligible"], 1)
        self.assertEqual(data["ragasEvaluated"], 1)
        self.assertEqual(data["ragasFailed"], 0)
        self.assertEqual(data["averageRagasFaithfulness"], 0.91)
        self.assertEqual(data["averageRagasFactualCorrectness"], 0.82)
        self.assertEqual(data["averageRagasContextPrecision"], 0.73)
        self.assertEqual(data["averageRagasContextRecall"], 0.79)
        self.assertEqual(data["averageRagasAnswerRelevance"], 0.88)
        self.assertTrue(data["results"][0]["ragasEvaluated"])

    def test_knowledge_eval_supports_refusal_only_cases(self) -> None:
        self.initialize_config()
        created = self.client.post(
            "/knowledge/eval/cases",
            json={
                "question": "TabKeep 是否能办理医保报销？",
                "caseType": "negative",
                "shouldRefuse": True,
                "note": "无上下文时应拒答",
            },
            headers=self.headers,
        )
        self.assertEqual(created.status_code, 200, created.text)
        case = created.json()
        self.assertEqual(case["caseType"], "negative")
        self.assertTrue(case["shouldRefuse"])

        result = self.client.post(
            "/knowledge/eval/run",
            json={
                "caseIds": [case["id"]],
                "limit": 5,
                "searchMode": "fts",
                "evaluateAnswer": True,
            },
            headers=self.headers,
        )

        self.assertEqual(result.status_code, 200, result.text)
        data = result.json()
        self.assertEqual(data["retrievalEvaluated"], 0)
        self.assertEqual(data["hitCount"], 0)
        self.assertEqual(data["answerEligible"], 1)
        self.assertEqual(data["answerLimit"], 1)
        self.assertEqual(data["answerEvaluated"], 1)
        self.assertEqual(data["answerPassCount"], 1)
        self.assertEqual(data["refusalEvaluated"], 1)
        self.assertEqual(data["refusalPassCount"], 1)
        self.assertEqual(data["refusalAccuracy"], 1)
        item = data["results"][0]
        self.assertEqual(item["issueType"], "not_evaluated")
        self.assertTrue(item["answerOk"])
        self.assertTrue(item["refusalOk"])

    def test_knowledge_eval_text_match_is_relevant_when_title_is_not_exact(self) -> None:
        self.initialize_config()
        db.upsert_document(
            source_type="markdown",
            title="RAG 链路学习笔记",
            content="# RAG 链路学习笔记\n\n## 5. 文档入库链路\n\n### 5.4 向量索引\n\n写入向量时会调用 vector_store.replace_document()。",
            path="rag-chain.md",
        )

        created = self.client.post(
            "/knowledge/eval/cases",
            json={
                "question": "vector_store.replace_document",
                "caseType": "challenge",
                "expectedText": "vector_store.replace_document()",
                "expectedPath": "rag-chain.md",
                "expectedTitle": "RAG 链路学习笔记 / 5.4 向量索引",
            },
            headers=self.headers,
        )
        self.assertEqual(created.status_code, 200, created.text)
        self.assertEqual(created.json()["caseType"], "challenge")

        result = self.client.post(
            "/knowledge/eval/run",
            json={"caseIds": [created.json()["id"]], "limit": 5, "searchMode": "fts"},
            headers=self.headers,
        )

        self.assertEqual(result.status_code, 200, result.text)
        data = result.json()
        self.assertEqual(data["hitCount"], 1)
        self.assertEqual(data["typeSummaries"][0]["caseType"], "challenge")
        self.assertEqual(data["typeSummaries"][0]["hitCount"], 1)
        self.assertEqual(data["results"][0]["issueType"], "ok")
        hit = data["results"][0]["hits"][0]
        self.assertTrue(hit["relevant"])
        self.assertIn("text", hit["matchedExpectations"])

    def test_knowledge_eval_normalizes_expected_text_markdown_noise(self) -> None:
        case = KnowledgeEvalCase(
            id="case-normalized-text",
            question="TabKeep 收藏保存后如何自动进入知识库？",
            expectedText="index_saved_note()",
            expectedPath="siyuan://blocks/auto-index",
            expectedTitle="4.1 TabKeep 收藏自动入库",
            expectedDocumentId="",
            expectedParagraphId="",
            note="",
            createdAt="",
            updatedAt="",
        )
        item = KnowledgeCitation(
            documentId="doc-auto-index",
            paragraphId="para-auto-index",
            chunkId="chunk-auto-index",
            title="未命名 / TabKeep RAG 链路学习笔记 / 4. 数据来源链路 / 4.1 TabKeep 收藏自动入库",
            paragraphTitle="4.1 TabKeep 收藏自动入库",
            sourceType="markdown",
            path="siyuan://blocks/auto-index",
            content="保存 TabKeep 笔记后会自动调用 `index\u200b_saved_note()` 写入知识库。",
            matchedContent="自动调用 `index\u200b_saved_note()` 写入知识库。",
        )

        matches = matched_expectations(case, item)

        self.assertIn("path", matches)
        self.assertIn("title", matches)
        self.assertIn("text", matches)
        self.assertTrue(is_relevant(case, matches))

    def test_knowledge_eval_path_title_can_confirm_brittle_expected_text(self) -> None:
        item = KnowledgeCitation(
            documentId="doc-auto-index",
            paragraphId="para-auto-index",
            chunkId="chunk-auto-index",
            title="未命名 / TabKeep RAG 链路学习笔记 / 4. 数据来源链路 / 4.1 TabKeep 收藏自动入库",
            paragraphTitle="4.1 TabKeep 收藏自动入库",
            sourceType="markdown",
            path="siyuan://blocks/auto-index",
            content="保存后由 index_saved_note() 进入知识库。",
            matchedContent="保存后由 index_saved_note() 进入知识库。",
        )
        case = KnowledgeEvalCase(
            id="case-path-title-fallback",
            question="TabKeep 收藏保存后如何自动进入知识库？",
            expectedText="legacy_auto_save_anchor()",
            expectedPath="siyuan://blocks/auto-index",
            expectedTitle="4.1 TabKeep 收藏自动入库",
            expectedDocumentId="",
            expectedParagraphId="",
            note="",
            createdAt="",
            updatedAt="",
        )
        path_only_case = case.model_copy(update={"expectedTitle": ""})

        matches = matched_expectations(case, item)
        path_only_matches = matched_expectations(path_only_case, item)

        self.assertNotIn("text", matches)
        self.assertIn("path", matches)
        self.assertIn("title", matches)
        self.assertTrue(is_relevant(case, matches))
        self.assertFalse(is_relevant(path_only_case, path_only_matches))

    def test_knowledge_hit_test_reranks_candidates_when_configured(self) -> None:
        self.initialize_config(
            {
                "knowledgeConfig": {
                    "enabled": True,
                    "markdownPaths": [],
                    "maxFileBytes": 1_000_000,
                    "embedding": {
                        "enabled": True,
                        "baseURL": "https://api.siliconflow.cn/v1",
                        "apiKey": "test-shared-key",
                        "model": "BAAI/bge-m3",
                    },
                }
            }
        )
        db.upsert_document(
            source_type="markdown",
            title="Alpha 一号",
            content="# Alpha 一号\n\nAlphaRerankTarget 排序测试 A。",
            path="alpha-a.md",
        )
        db.upsert_document(
            source_type="markdown",
            title="Alpha 二号",
            content="# Alpha 二号\n\nAlphaRerankTarget 排序测试 B。",
            path="alpha-b.md",
        )

        async def fake_rerank(rerank_config, _query, items):
            self.assertEqual(rerank_config.apiKey, "test-shared-key")
            self.assertEqual(rerank_config.model, "BAAI/bge-reranker-v2-m3")
            ranked = list(reversed(items))
            for index, item in enumerate(ranked, start=1):
                item.rerankScore = 1 - index / 10
            return RerankResult(items=ranked, used=True)

        with patch("services.knowledge.retrieval.rerank_citations", side_effect=fake_rerank):
            result = self.client.post(
                "/knowledge/hit-test",
                json={"query": "AlphaRerankTarget", "limit": 2, "searchMode": "fts"},
                headers=self.headers,
            )

        self.assertEqual(result.status_code, 200, result.text)
        data = result.json()
        self.assertTrue(data["rerankUsed"])
        self.assertEqual(len(data["items"]), 2)
        first = data["items"][0]
        self.assertIn("rerank", first["matchedBy"])
        self.assertEqual(first["rrfRank"], 2)
        self.assertIsNotNone(first["rerankScore"])

    def test_knowledge_vector_inspect_links_chunks_to_paragraphs(self) -> None:
        self.initialize_config()
        _, chunks = db.upsert_document(
            source_type="markdown",
            title="向量调试文档",
            content="# 向量调试文档\n\n## 段落一\n\nAlphaVectorDebug 会进入向量表。",
            path="vector-debug.md",
        )
        vector_store.replace_document(chunks, [[1.0, 0.0] for _ in chunks])

        response = self.client.get(
            "/knowledge/vector/inspect",
            params={"query": "AlphaVectorDebug", "limit": 10},
            headers=self.headers,
        )

        self.assertEqual(response.status_code, 200, response.text)
        data = response.json()
        self.assertTrue(data["ok"], data.get("error"))
        self.assertTrue(data["tableExists"])
        self.assertTrue(data["schemaReady"])
        self.assertGreaterEqual(data["rowCount"], 1)
        self.assertEqual(len(data["records"]), 1)
        record = data["records"][0]
        self.assertIn("AlphaVectorDebug", record["content"])
        self.assertIsNotNone(record["paragraphId"])
        self.assertIn("AlphaVectorDebug", record["paragraphContentPreview"])


if __name__ == "__main__":
    unittest.main()
