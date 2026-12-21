"""使用构建后的扩展弹窗、隔离知识库和测试笔记库验证收藏弹窗直接保存全文。"""
import os
from urllib.parse import urlsplit
from uuid import uuid4

from test_history_sessions_ui import ROOT, FastAPI, IsolatedBackendState, Route, TestClient, expect, storage, sync_playwright
from routers import history, knowledge, notes
from services.news import db as news_db
from services.knowledge import db

DIST = ROOT / os.getenv("TABKEEP_TEST_EXTENSION", "extension/build/chrome-mv3-prod")
OLD = "联合索引遵循最左前缀原则。"
NEW = "MySQL 8.0 可以用 EXPLAIN ANALYZE 查看实际耗时。"
BRIDGE = """
const tab={id:7,url:"https://example.test/mysql",active:true,title:"MySQL 索引优化"};
const event={addListener(){},removeListener(){}};
const cfg={tabkeepApiToken:"isolated"};
Object.assign(window.chrome ||= {},{
  tabs:{get:async()=>tab,query:async()=>[tab],sendMessage:async()=>({})},
  storage:{local:{get:async k=>({[k]:cfg[k]}),set:async data=>Object.assign(cfg,data)},onChanged:event},
  runtime:{onMessage:event,getURL:p=>location.origin+"/"+p,sendMessage:async msg=>
    msg.type==="QUICK_SAVE"?{ok:true,picker:true}:
    msg.type==="EXTRACT_CONTENT_FOR_PICKER"?{ok:true,content:"# MySQL\\n\\n旧段落\\n\\n新段落"}:{}}
})
""".replace("旧段落", OLD).replace("新段落", NEW)


def check() -> None:
    state = IsolatedBackendState("page-ui-"+uuid4().hex)
    vault = state.setup() / "vault"
    try:
        vault.mkdir()
        file = vault/"索引.md"
        file.write_text(OLD, encoding="utf-8")
        storage._state.update(apiToken="isolated", noteAdapter=dict(provider="obsidian", vault=str(vault)))
        db.upsert_document(source_type="markdown", title="MySQL 索引笔记", content=OLD, path=str(file))
        news_db.init_db()
        app = FastAPI()
        app.include_router(history.router)
        app.include_router(knowledge.router)
        app.include_router(notes.router)
        with TestClient(app) as api, sync_playwright() as pw:
            lookups: list[str] = []
            def intercept(route: Route) -> None:
                req = route.request
                url = urlsplit(req.url)
                headers = {"Access-Control-Allow-Origin":"*", "Access-Control-Allow-Headers":"*",
                           "Access-Control-Allow-Methods":"GET,POST,OPTIONS"}
                if req.method == "OPTIONS":
                    route.fulfill(status=200, headers=headers)
                elif url.netloc == "127.0.0.1:38471":
                    if url.path == "/knowledge/page":
                        lookups.append(url.path)
                    if url.path == "/":
                        route.fulfill(json={}, headers=headers)
                        return
                    res = api.request(req.method, url.path, content=req.post_data, headers={
                        "Content-Type":"application/json", "X-TabKeep-Token":req.headers.get("x-tabkeep-token", "")})
                    route.fulfill(status=res.status_code, json=res.json(), headers=headers)
                elif url.netloc == "fixture.test":
                    asset = (DIST/url.path.lstrip("/")).resolve()
                    if asset.is_relative_to(DIST) and asset.is_file():
                        route.fulfill(path=asset)
                    else:
                        route.abort()
                else:
                    route.abort()

            browser = pw.chromium.launch(headless=True, executable_path=os.getenv("CHROMIUM_PATH"))
            page = browser.new_page(viewport={"width":500, "height":400})
            page.on("pageerror", lambda error: print(error))
            page.set_default_timeout(3500)
            page.set_default_navigation_timeout(12000)
            page.route("**/*", intercept)
            page.add_init_script(BRIDGE)
            page.goto("http://fixture.test/popup.html")
            page.locator('[title^="收藏全文"]').first.click()
            expect(page.get_by_text("全文已就绪", exact=False)).to_be_visible()
            expect(page.get_by_text("增量分析", exact=True)).to_have_count(0)
            expect(page.get_by_text("相关笔记", exact=False)).to_have_count(0)
            expect(page.get_by_text("生成并保存摘要", exact=True)).to_be_visible()
            page.get_by_text("全文保存", exact=True).click()
            expect(page.get_by_text("全文已就绪", exact=False)).to_have_count(0)
            assert not lookups, lookups
            assert file.read_text(encoding="utf-8") == OLD
            assert any(OLD in text and NEW in text for text in
                       (note.read_text(encoding="utf-8") for note in vault.rglob("*.md")))
            browser.close()
            print("PASS 收藏弹窗无知识查询，全文完整保存")
    finally:
        state.teardown()


if __name__ == "__main__":
    check()
