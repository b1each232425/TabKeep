"""加载构建后的扩展，使用临时待看库、网页和 Markdown 库验收按需收藏。"""
import os
import shutil
import time
from uuid import uuid4

from fastapi.responses import HTMLResponse
from test_history_sessions_ui import ROOT, FastAPI, IsolatedBackendState, storage, sync_playwright
from test_workspace_ui import serve
from routers import notes, read_later
from schemas.collection import CollectionSettings


def check() -> None:
    state = IsolatedBackendState("lazy-collection-" + uuid4().hex)
    tmp = state.setup()
    try:
        vault = tmp / "notes"
        vault.mkdir()
        token = uuid4().hex
        storage._state.update(apiToken=token, noteAdapter=dict(provider="obsidian", vault=str(vault)))
        storage.set_collection(CollectionSettings(enabled=True, confirm=False))
        app = FastAPI()
        hits: list[int] = []

        @app.get("/article/{number}")
        def article(number: int) -> HTMLResponse:
            hits.append(number)
            body = f"ArticleMarker{number} MySQL indexes work best when matching the leading columns. " * 16
            return HTMLResponse(f"<title>Article {number}</title><article><h1>MySQL</h1><p>{body}</p></article>")

        @app.post("/notes/summarize")
        def summarize(payload: dict) -> dict:
            assert "ArticleMarker2" in payload["content"]
            return {"ok": True, "summary_markdown": "SummaryMarker2"}

        app.include_router(notes.router)
        app.include_router(read_later.router)
        with serve(app) as endpoint, sync_playwright() as pw:
            ext = shutil.copytree(ROOT / "extension/build/chrome-mv3-prod", tmp / "ext")
            for path in ext.rglob("*.js"):
                code = path.read_text(encoding="utf8")
                for port in ("38471", "38472"):
                    code = code.replace("http://127.0.0.1:" + port, endpoint)
                path.write_text(code, encoding="utf8")
            ctx = pw.chromium.launch_persistent_context(str(tmp / "profile"), headless=True,
                channel="chromium", executable_path=os.getenv("CHROMIUM_PATH"),
                args=[f"--disable-extensions-except={ext}", f"--load-extension={ext}"])
            worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
            worker.evaluate("token => chrome.storage.local.set({tabkeepApiToken:token})", token)
            popup = ctx.new_page()
            popup.goto(worker.url.split("/static/")[0] + "/popup.html")
            urls = [endpoint + f"/article/{i}" for i in range(6)]
            pages = [read_later.Page(url=url, title=f"Article {i}", source="manual")
                     for i, url in enumerate(urls)]
            # 待看列表按保存时间倒序，系统时钟精度可能让同批记录时间相同。
            for item in reversed(pages):
                read_later.save_pages([item])
                time.sleep(0.025)

            def pending() -> list[str]:
                return [row["url"] for row in read_later.pending_pages()]

            def wait_pending(expected: list[str]) -> None:
                deadline = time.monotonic() + 5
                while set(pending()) != set(expected) and time.monotonic() < deadline:
                    popup.wait_for_timeout(100)
                assert set(pending()) == set(expected), pending()

            def send(**msg: object) -> dict:
                return popup.evaluate("msg => chrome.runtime.sendMessage(msg)", msg)

            result = send(type="TAB_TOOL", action="open", saved=[r["id"] for r in read_later.pending_pages()])
            assert not result.get("error"), result
            popup.wait_for_timeout(700)
            wait_pending(urls[1:])
            assert hits == [0], hits
            tabs = worker.evaluate("""async () => Object.fromEntries((await chrome.tabs.query({}))
              .filter(t=>t.url.includes("/tabs/restore.html#"))
              .map(t=>[JSON.parse(decodeURIComponent(t.url.split("#")[1])).url,t.id]))""")
            assert len(tabs) == 5, tabs
            # 再次打开同一批待看时复用占位页，不提前移出后面的条目。
            read_later.save_pages([pages[0]])
            before = len(ctx.pages)
            result = send(type="TAB_TOOL", action="open", saved=[r["id"] for r in read_later.pending_pages()])
            assert not result.get("error"), result
            wait_pending(urls[1:])
            assert len(ctx.pages) == before and hits == [0], hits
            for i, mode in [(1, "full"), (2, "summary")]:
                tab = dict(id=tabs[urls[i]], url=urls[i], title=f"Article {i}")
                result = send(type="QUICK_SAVE", tab=tab, mode=mode)
                assert result.get("ok") and not result.get("picker"), result
                wait_pending(urls[i+1:])
                assert hits == list(range(i+1)), hits
                assert worker.evaluate("chrome.tabs.query({active:true,lastFocusedWindow:true}).then(ts=>ts[0].url)") == urls[0]
            content = "\n".join(f.read_text(encoding="utf8") for f in vault.rglob("*.md"))
            assert "ArticleMarker1" in content and "SummaryMarker2" in content
            print("PASS 后台单页唤醒、全文与摘要写入、焦点不变")
            worker.evaluate("id=>chrome.tabs.remove(id)", tabs[urls[3]])
            worker.evaluate("id=>chrome.tabs.update(id,{active:true})", tabs[urls[4]])
            wait_pending([urls[3], urls[5]])
            read_later.save_pages([pages[5]])
            worker.evaluate("id=>chrome.tabs.update(id,{active:true})", tabs[urls[5]])
            popup.wait_for_timeout(500)
            assert hits == [0, 1, 2, 4, 5], hits
            wait_pending([urls[3], urls[5]])
            result = send(type="QUICK_SAVE", mode="full", tab=dict(id=tabs[urls[5]], url=urls[3]))
            assert not result["ok"] and "跳转" in result["error"], result
            print("PASS 关闭未加载页仍保留、点击后移出、同网址重新保存及跳转保护")
            # 再次打开时复用已有标签，验证手动选笔记的提取路径。
            result = send(type="TAB_TOOL", action="history-open", urls=[urls[0], urls[3]])
            assert not result.get("error"), result
            popup.wait_for_timeout(400)
            target = worker.evaluate("""async () => (await chrome.tabs.query({}))
                .find(t => t.url.includes('/tabs/restore.html#')).id""")
            result = send(type="EXTRACT_CONTENT_FOR_PICKER", tab=dict(id=target, url=urls[3]))
            assert result["ok"] and "ArticleMarker3" in result["content"], result.get("error")
            wait_pending([urls[3], urls[5]])
            print("PASS 历史恢复后手动提取正文，不移除独立的待看记录")
            before = len(ctx.pages)
            result = send(type="TAB_TOOL", action="open", saved=[r["id"] for r in read_later.pending_pages()])
            assert not result.get("error"), result
            wait_pending([])
            assert len(ctx.pages) == before
            print("PASS 复用已加载网页时移出待看且不新增标签")
            ctx.close()
    finally:
        state.teardown()


if __name__ == "__main__":
    check()
