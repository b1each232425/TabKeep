"""隔离桌面端和浏览器用户目录，使用真实 Chromium 窗口、标签组与临时数据库。"""
import json
import os
import re
import shutil
import threading
import socket
from contextlib import contextmanager
from typing import Iterator
import uvicorn
from fastapi.responses import HTMLResponse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import subprocess
from urllib.parse import urlsplit
from uuid import uuid4

from test_history_sessions_ui import BRIDGE, DIST, FastAPI, IsolatedBackendState, Route, TestClient, expect, storage, sync_playwright
from routers import knowledge, workspaces
from services.knowledge import db as notes_db
from playwright.sync_api import BrowserContext, Page, Worker


@contextmanager
def serve(app: FastAPI) -> Iterator[str]:
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        server = uvicorn.Server(uvicorn.Config(app, log_level="error", access_log=False, lifespan="off"))
        thread = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{listener.getsockname()[1]}"
        finally:
            server.should_exit = True
            thread.join(timeout=5)


def build_fixture(tmp: Path) -> Path:
    ext = tmp / "extension"
    ext.mkdir()
    subprocess.run(["node", "node_modules/typescript/bin/tsc", "--target", "es2022", "--module", "esnext",
                    "--skipLibCheck", "--outDir", str(ext), "src/services/workspaces.ts"],
                   cwd=DIST.parents[1] / "extension", check=True)
    (ext / "manifest.json").write_text(json.dumps({
        "manifest_version": 3, "name": "Workspace fixture", "version": "1",
        "host_permissions": ["<all_urls>"], "permissions": ["tabs", "tabGroups", "storage", "scripting", "alarms"], "background": {"service_worker": "worker.js", "type": "module"}
    }))
    module = ext / "workspaces.js"
    source = module.read_text(encoding="utf8")
    for name in ("watchTabs", "restore"):
        source = source.replace(f'"./{name}"', f'"./{name}.js"')
    module.write_text(source, encoding="utf8")
    shutil.copytree(DIST.parents[1] / "extension/build/chrome-mv3-prod/tabs", ext / "tabs")
    for asset in (DIST.parents[1] / "extension/build/chrome-mv3-prod").glob("popup.*"):
        shutil.copy2(asset, ext)
    # 保留实际的分组快照、恢复、历史和稍后再看逻辑，不连接外部平台。
    subprocess.run(["node", "-e", """
        const ts = require("typescript"), fs = require("fs")
        for(const name of ["browserClose", "workspaceSession", "tabTools", "tabSync", "tabGroupArchive"]) {
          let src = fs.readFileSync("src/services/"+name+".ts","utf8")
          if (name==="tabGroupArchive") src += "\\nexport {executeCommandOnce,collectGroups}"
          const js = ts.transpileModule(src,{compilerOptions:{target:ts.ScriptTarget.ES2022,
            module:ts.ModuleKind.ESNext}}).outputText
          fs.writeFileSync(process.argv[1]+"/"+name+".js",
            js.replaceAll("../config/api","./api").replace(/from "(\\.\\/\\w+)"/g,'from "$1.js"'))
        }
    """, str(ext)], cwd=DIST.parents[1] / "extension", check=True)
    for module_name, function in (("topicTool", "topicTool"), ("steamForum", "steamForum"),
                                  ("tabGrouping", "groupingTool")):
        (ext / f"{module_name}.js").write_text(
            f"export async function {function}() {{ throw Error('Unexpected {function} in workspace test') }}",
            encoding="utf8",
        )
    (ext / "api.js").write_text("""
      export const FASTAPI_URL="", ensureApiToken=async()=>null, upgradeLegacyToken=async()=>false
      export async function apiFetch(path, init={}) {
        if (path.startsWith("/workspaces") && globalThis.endpoint) {
          return fetch(globalThis.endpoint+path, {...init,headers:{...init.headers,"X-TabKeep-Token":globalThis.token}})
        }
        if (path==="/read-later") return Response.json(globalThis.later)
        if (path==="/read-later/change") {
          const change = JSON.parse(init.body)
          if (change.action === "opened") (globalThis.openedLater ??= []).push(...change.ids)
          return Response.json({})
        }
        throw Error("unexpected request")
      }
    """)
    (ext / "worker.js").write_text("""
      import * as ws from "./workspaces.js"
      import * as archives from "./tabGroupArchive.js"
      import {runTabTool, registerTabTools} from "./tabTools.js"
      import {registerWorkspaceEvents} from "./workspaceSession.js"
      Object.assign(globalThis, {ws,archives,runTabTool,registerWorkspaceEvents,registerTabTools})
    """)
    # 导入缺失时 Chromium 可能已上报工作线程，但首次求值会无限等待。
    for script in ext.glob("*.js"):
        if script.name.startswith("popup."):
            continue
        for dependency in re.findall(r"""\bfrom\s+['"]([^'"]+)['"]""", script.read_text(encoding="utf8")):
            if not dependency.startswith("./") or not (ext / dependency).is_file():
                raise RuntimeError(f"缺少工作空间测试依赖 {script.name} → {dependency}")
    return ext


def check() -> None:
    state = IsolatedBackendState("workspace-" + uuid4().hex)
    tmp = state.setup()
    try:
        ext = build_fixture(tmp)
        token = uuid4().hex
        storage._state.update(apiToken=token)
        app = FastAPI()
        app.include_router(workspaces.router)
        app.include_router(knowledge.router)
        notes_db.upsert_document(source_type="tabkeep_note", title="测试项目笔记", content="技术选型记录")

        @app.get("/sample/{name}")
        def sample_page(name: str) -> HTMLResponse:
            return HTMLResponse("<title>Sample</title><body>Example</body>")

        with TestClient(app, headers={"X-TabKeep-Token": token}) as api, serve(app) as endpoint, sync_playwright() as pw:
            ctx = pw.chromium.launch_persistent_context(str(tmp / "profile"), channel="chromium", headless=True,
                executable_path=str(next((tmp.home() / "AppData/Local/ms-playwright").glob("chromium-*/chrome-win64/chrome.exe"))),
                args=[f"--disable-extensions-except={ext}", f"--load-extension={ext}"])
            # 测试网页由本机服务提供，避免在浏览器命令回调内嵌套拦截导航。
            worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker", timeout=5000)
            worker.evaluate("settings => {Object.assign(globalThis, settings); registerWorkspaceEvents()}",
                            {"endpoint": endpoint, "token": token})
            worker.evaluate("""async () => {
              const a = await chrome.windows.create({url:[endpoint+"/sample/a",endpoint+"/sample/b",endpoint+"/sample/b"]})
              const tabs = await chrome.tabs.query({windowId:a.id})
              await chrome.tabs.update(tabs[0].id,{pinned:true,active:true})
              const id = await chrome.tabs.group({tabIds:tabs.slice(1).map(t=>t.id),createProperties:{windowId:a.id}})
              await chrome.tabGroups.update(id,{title:"Study",color:"purple",collapsed:true})
              await chrome.windows.create({url:[endpoint+"/sample/c",endpoint+"/sample/a"]})
            }""")
            ctx.pages[0].wait_for_timeout(400)
            sample = worker.evaluate("ws.captureWindows()")
            assert len(sample["windows"]) == 2
            assert sum(len(w["tabs"]) for w in sample["windows"]) == 5

            captures: list[dict] = []
            target = worker.evaluate("chrome.tabs.query({active:false}).then(ts=>ts.find(t=>t.url.endsWith('/sample/a')))")
            previous = worker.evaluate("id=>chrome.tabs.query({windowId:id,active:true}).then(ts=>ts[0].id)", target["windowId"])

            def intercept(route: Route) -> None:
                req = route.request
                url = urlsplit(req.url)
                asset = (DIST / (url.path.lstrip("/") or "index.html")).resolve()
                if url.netloc != "fixture.test":
                    route.abort()
                elif url.path == "/tab-groups/open-tabs":
                    route.fulfill(json=[dict(client="fixture", browser="chrome", title="测试项目标签", id=target["id"], url=target["url"])])
                elif url.path == "/history/query":
                    route.fulfill(json={"rows": [{"title": "测试项目历史", "url": "https://example.com/history"}] * 2})
                elif url.path == "/news/local-search":
                    route.fulfill(json=[{"title": "测试项目资讯", "url": "https://example.com/news"}])
                elif url.path.startswith(("/workspaces", "/knowledge/local-search", "/knowledge/page/note/")):
                    res = api.request(req.method, url.path, content=req.post_data, headers={"Content-Type": "application/json"})
                    route.fulfill(status=res.status_code, json=res.json())
                elif url.path == "/tab-groups/tools/fixture":
                    body = req.post_data_json
                    if body["action"] not in ("workspace-capture", "workspace-restore"):
                        route.fulfill(json=worker.evaluate("data => runTabTool(data)", body))
                    elif body["action"] == "workspace-capture":
                        captures.append(worker.evaluate("ws.captureWindows()"))
                        route.fulfill(json=captures[-1])
                    else:
                        assert body["action"] == "workspace-restore"
                        route.fulfill(json=worker.evaluate("data => ws.restoreWindows(data)", body["windows"]))
                elif asset.is_relative_to(DIST) and asset.is_file():
                    route.fulfill(path=asset)
                else:
                    route.abort()

            browser = pw.chromium.launch(headless=True, executable_path=os.getenv("CHROMIUM_PATH"))
            page = browser.new_page(viewport={"width": 1160, "height": 800})
            page.set_default_timeout(6000)
            page.route("**/*", intercept)
            page.add_init_script(BRIDGE.replace('p.startsWith("/history/")',
                '["/workspaces","/history/query","/tab-groups/open-tabs","/knowledge/local-search","/knowledge/page/note/","/news/local-search"].some(s=>p.startsWith(s))')
                .replace('"/read-later":[]', '"/read-later":[{id:"1",title:"测试项目待读",url:"https://example.com/later"}]'))
            page.goto("http://fixture.test/", wait_until="networkidle")

            def click(name: str) -> None:
                page.get_by_role("button", name=name, exact=True).click()

            click("标签管理")
            page.get_by_role("tab", name="工作空间", exact=True).click()
            click("保存当前窗口")
            page.get_by_label("工作空间名称").fill("测试项目")
            page.get_by_role("switch", name="自动保存这些窗口").uncheck()
            click("保存快照")
            expect(page.get_by_text("已保存 2 个窗口。")).to_be_visible()
            page.keyboard.press("Control+k")
            field = page.get_by_role("combobox", name="全局搜索")
            expect(page.get_by_role("option")).to_have_count(3)
            field.fill("测试项目")
            expect(page.get_by_role("option")).to_have_count(6)
            if output := os.getenv("TABKEEP_UI_SCREENSHOTS"):
                page.screenshot(path=os.path.join(output, "search.png"))
            field.fill("@笔记 测试项目")
            expect(page.get_by_role("option")).to_have_count(1)
            field.press("Enter")
            expect(page.get_by_text("技术选型记录")).to_be_visible()
            click("返回搜索")
            click("标签")
            expect(page.get_by_role("option", name="测试项目标签", exact=False)).to_be_visible()
            field.press("Enter")
            expect(page.get_by_role("dialog")).to_have_count(0)
            assert worker.evaluate("id=>chrome.tabs.get(id).then(t=>t.active)", target["id"])
            worker.evaluate("id=>chrome.tabs.update(id,{active:true})", previous)
            click("全局搜索")
            page.get_by_role("option", name="测试项目", exact=False).first.click()
            expect(page.get_by_role("dialog")).to_have_count(0)
            assert len(worker.evaluate("ws.captureWindows()")["windows"]) == 2
            print("PASS 全局搜索、笔记预览、切换已有标签、工作空间仅查看")
            expect(page.get_by_role("button", name="恢复窗口", exact=True)).to_have_count(0)
            click("继续工作")
            expect(page.get_by_role("dialog")).to_have_count(0)
            expect(page.get_by_text("正在使用 · 测试项目", exact=True)).to_be_visible()
            expect(page.get_by_role("button", name="继续工作", exact=True)).to_have_count(0)
            ctx.pages[0].wait_for_timeout(400)
            opened = worker.evaluate("ws.captureWindows()")
            restored = opened["windows"]
            assert len(restored) == 4
            active = worker.evaluate("runTabTool({action:'workspace-status'})")["active"]
            assert set(active["windowIds"]) == set(opened["windowIds"]) - set(sample["windowIds"])

            def signature(w: dict) -> tuple:
                return (w["groups"], [(t["url"], t["active"], t["pinned"], t["group"]) for t in w["tabs"]])

            for w in sample["windows"]:
                assert sum(signature(x) == signature(w) for x in restored) == 2, restored
            worker.evaluate("id => chrome.tabs.create({windowId:id,url:endpoint+'/sample/resumed'})",
                            active["windowIds"][0])
            for _ in range(24):
                page.wait_for_timeout(250)
                saved = api.get("/workspaces").json()[0]
                if saved["automatic"] and saved["tabs"] == 6:
                    break
            assert saved["automatic"] and saved["windows"] == 2 and saved["tabs"] == 6, saved
            print("PASS 一键继续工作，无需确认，仅自动保存新恢复的窗口")
            click("停止自动保存")
            click("确认停止")
            expect(page.get_by_text("已停止自动保存，窗口保持打开。")).to_be_visible()
            click("保存进度")
            page.get_by_label("选择窗口 1").uncheck()
            click("保存快照")
            expect(page.get_by_text("已保存 3 个窗口。")).to_be_visible()
            history = api.get("/workspaces").json()
            latest, old = history[0], history[-1]
            assert latest["windows"] == 3 and old["windows"] == 2
            key = latest["id"]
            assert api.delete(f"/workspaces/{key}/1").status_code == 409
            assert api.get(f"/workspaces/{key}/1").json()["windows"] == captures[0]["windows"]
            assert api.get(f"/workspaces/{key}/{latest['revision']}").json()["windows"] == captures[1]["windows"][1:]
            click("删除工作空间")
            click("确认删除")
            expect(page.get_by_text("还没有工作空间")).to_be_visible()
            assert not api.get("/workspaces").json()
            assert len(worker.evaluate("ws.captureWindows()")["windows"]) == 4
            from workspace_cases import exercise
            exercise(page, worker, api, click, endpoint)
            snap = {"name": "版本测试", "browser": "chrome", "windows": captures[0]["windows"]}
            key = api.post("/workspaces", json=snap).json()["id"]
            assert api.post("/workspaces", json=snap).status_code == 409
            for version in range(1, 11):
                assert api.post(f"/workspaces/{key}/{version}", json=snap).is_success
            assert len([v for v in api.get("/workspaces").json() if v["id"] == key]) == 10
            assert api.get(f"/workspaces/{key}/1").status_code == 404
            snap["windows"][0]["tabs"][0]["url"] = "file:///private"
            assert api.post(f"/workspaces/{key}/11", json=snap).status_code == 422
            for version in range(11, 23):
                snap["windows"][0]["tabs"][0]["url"] = f"https://versions.test/{version}"
                assert api.post(f"/workspaces/{key}/{version}/auto", json=snap).is_success
            versions = [v for v in api.get("/workspaces").json() if v["id"] == key]
            assert len(versions) == 20 and sum(v["automatic"] for v in versions) == 10
            assert api.get(f"/workspaces/{key}/2").is_success
            reduced = {**snap, "windows": snap["windows"][1:]}
            assert api.post(f"/workspaces/{key}/23/auto", json=reduced).is_success
            click("刷新")
            page.get_by_text("版本测试", exact=True).first.click()
            click("查看缩减前快照")
            expect(page.get_by_text("缩减前", exact=False).first).to_be_visible()
            expect(page.get_by_role("button", name="继续工作", exact=True)).to_have_count(0)
            expect(page.get_by_role("button", name="回到此版", exact=True)).to_be_visible()
            click("打开副本")
            expect(page.get_by_text("已打开 2 个独立窗口，不会自动保存到工作空间。")).to_be_visible()
            assert not worker.evaluate("runTabTool({action:'workspace-status'})").get("active")
            assert api.get(f"/workspaces/{key}/24").json()["windows"] == reduced["windows"]
            print("PASS 桌面端可查看缩减前的完整版本")
            check_restore_paths(ctx, worker)
            page.get_by_role("button", name="设置", exact=True).click()
            page.get_by_role("tab", name="标签页恢复").click()
            expect(page.get_by_text("按需加载", exact=True)).to_be_visible()
            page.get_by_role("switch", name="立即加载工作空间的固定标签页").click()
            click("保存设置")
            expect(page.get_by_text("已保存", exact=True)).to_be_visible()
            assert worker.evaluate("runTabTool({action:'restore-options'})")["loadPinned"]
            browser.close()
            resume_id = next(v["id"] for v in api.get("/workspaces").json() if v["name"] == "阅读项目")
            started = worker.evaluate("id=>runTabTool({action:'workspace-switch',workspaceId:id})", resume_id)
            assert not started.get("error"), started
            ctx.close()
            ctx = pw.chromium.launch_persistent_context(str(tmp / "profile"), channel="chromium", headless=True,
                executable_path=str(next((tmp.home() / "AppData/Local/ms-playwright").glob("chromium-*/chrome-win64/chrome.exe"))),
                args=[f"--disable-extensions-except={ext}", f"--load-extension={ext}"])
            worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker", timeout=5000)
            worker.evaluate("settings => {Object.assign(globalThis,settings)}", {"endpoint":endpoint,"token":token})
            status = worker.evaluate("runTabTool({action:'workspace-status'})")
            assert not status.get("active") and status["previous"] == resume_id, status
            worker.evaluate("registerTabTools()")
            popup = ctx.new_page()
            workspace_reads: list[str] = []
            popup_errors: list[str] = []
            popup.on("pageerror", lambda error: popup_errors.append(str(error)))

            def popup_request(route: Route) -> None:
                path = urlsplit(route.request.url).path
                if path == "/workspaces":
                    workspace_reads.append(path)
                    route.fulfill(json=api.get(path).json())
                elif path == "/history/collection":
                    route.fulfill(json={"history": "off"})
                else:
                    route.fulfill(status=404, json={})

            popup.route("http://**/*", popup_request)
            popup.goto(worker.url.replace("/worker.js", "/popup.html"))
            menu = popup.get_by_text("工作空间 · 选择工作空间", exact=True)
            expect(menu).to_be_visible(timeout=6000)
            assert not workspace_reads, workspace_reads
            menu.click()
            resume = popup.get_by_role("button", name="继续工作", exact=True)
            expect(resume).to_be_enabled()
            assert len(workspace_reads) == 1
            # 另一个窗口写入新版本时，旧列表不能直接切回历史版本。
            latest = next(v for v in api.get("/workspaces").json() if v["id"] == resume_id)
            path = f"/workspaces/{resume_id}/{latest['revision']}"
            assert api.post(path, json=api.get(path).json()).is_success
            resume.click()
            expect(popup.get_by_text("工作空间已有更新，请刷新后再切换。")).to_be_visible()
            assert not worker.evaluate("runTabTool({action:'workspace-status'})").get("active")
            popup.get_by_role("button", name="刷新工作空间", exact=True).click()
            popup.get_by_role("button", name="继续工作", exact=True).click(timeout=6000)
            expect(popup.get_by_text("工作空间 · 阅读项目", exact=True)).to_be_visible(timeout=8000)
            assert worker.evaluate("runTabTool({action:'workspace-status'})")["active"]["id"] == resume_id
            assert not popup_errors, popup_errors
            ctx.close()
            print("PASS 弹窗按需读取工作空间，旧快照拒绝切换后可刷新重试")
            print("PASS 重启后继续上次工作空间，不沿用旧窗口编号")
            print("PASS 工作空间保存、恢复、更新、旧版保护与删除")
    finally:
        state.teardown()


def check_restore_paths(ctx: "BrowserContext", worker: "Worker") -> None:
    requests: list[str] = []

    class Server(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if "?lang" in self.path:
                requests.append(base + self.path)
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.end_headers()
            self.wfile.write(b'<title>Example</title><link rel="icon" href="data:,">')

        def log_message(self, *args: object) -> None:
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Server) as server:
        base = f"http://127.0.0.1:{server.server_port}"
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            run_cases(ctx, worker, requests, [f"{base}/{i}?lang=zh" for i in range(16)])
        finally:
            server.shutdown()


def run_cases(ctx: BrowserContext, worker: Worker, requests: list[str], urls: list[str]) -> None:
    tabs = [dict(index=i, url=url, active=i == 1, title=f"Saved {i}") for i, url in enumerate(urls[:3])]
    # 走完整命令，包含完成记录及清理恢复进度。进行中的归档按协议不提供成员快照。
    worker.evaluate("""tabs => archives.executeCommandOnce({id:'cmd',kind:'restore',archiveId:'sample',target:'new',
        payload:{title:'Archive',color:'blue',tabs}},'session')""", tabs)
    anchor = ctx.pages[0]
    anchor.wait_for_timeout(600)
    assert requests == [urls[1]], (requests, worker.evaluate("chrome.tabs.query({lastFocusedWindow:true}).then(ts=>ts.map(t=>[t.status,t.url,t.title]))"))
    saved = worker.evaluate("archives.collectGroups('session')")
    archived = next(g for g in saved if g["title"] == "Archive")
    assert [t["url"] for t in archived["tabs"]] == urls[:3]
    assert archived["tabs"][2]["title"] == "Saved 2"
    result = worker.evaluate("urls => runTabTool({action:'history-open',urls,group:true})", urls[3:6])
    assert not result.get("error"), result
    anchor.wait_for_timeout(500)
    assert requests == [urls[1], urls[3]], requests
    result = worker.evaluate("""urls => {
      globalThis.later=urls.map((url,i)=>({url,id:String(i),title:"Later "+i}))
      return runTabTool({action:'open',saved:['0','1','2']})
    }""", urls[6:9])
    assert not result.get("error"), result
    anchor.wait_for_timeout(500)
    assert requests == [urls[1], urls[3], urls[6]], requests
    size = worker.evaluate("chrome.tabs.query({}).then(t=>t.length)")
    worker.evaluate("urls => runTabTool({action:'history-open',urls})", [urls[8]])
    anchor.wait_for_timeout(500)
    assert requests[-1] == urls[8] and worker.evaluate("chrome.tabs.query({}).then(t=>t.length)") == size
    worker.evaluate("chrome.storage.local.set({'tk.restore.options':{mode:'batch',loadPinned:true,reuse:false}})")
    assert worker.evaluate("runTabTool({action:'restore-options'})") == {
        "mode": "lazy", "loadPinned": True, "reuse": False,
    }
    before = len(requests)
    worker.evaluate("urls => runTabTool({action:'history-open',urls})", urls[9:14])
    anchor.wait_for_timeout(3000)
    assert requests[before:] == [urls[9]], requests
    worker.evaluate("runTabTool({action:'restore-options',options:{mode:'immediate',reuse:false}})")
    worker.evaluate("urls => runTabTool({action:'history-open',urls})", urls[9:14])
    anchor.wait_for_timeout(1000)
    assert sorted(requests[-5:]) == sorted(urls[9:14]), requests
    worker.evaluate("runTabTool({action:'restore-options',options:{mode:'lazy'}})")
    print("PASS 归档快照、历史分组、稍后再看、复用唤醒、旧设置回退到按需加载和全部立即加载")
    check_isolation(anchor, worker, urls)


def check_isolation(anchor: Page, worker: Worker, urls: list[str]) -> None:
    source = worker.evaluate("""async urls => {
        const ids = []
        const tabs = [0,1,2,2,3].map((n,i)=>({url:urls[n],title:'Tab '+n,active:i===0,pinned:false,group:-1}))
        await ws.restoreWindows([{focused:true,groups:[],tabs}],ids)
        await chrome.storage.local.set({['tk.seen.'+urls[1]]:Date.now()-9*86400000})
        return ids[0]
    }""", [url + "&isolation=1" for url in urls[:4]])
    anchor.wait_for_timeout(700)
    result = worker.evaluate("""async windowId => {
        const tabs = await chrome.tabs.query({windowId})
        const scan = async () => (await runTabTool({action:'scan',idleHours:168})).rows
            .filter(row => tabs.some(t=>t.id===row.id))
        const during = await scan()
        await chrome.storage.session.remove(tabs.map(t=>ws.cleanupGraceKey(t.id)))
        const after = await scan()
        return [tabs.length,during.length,after.length]
    }""", source)
    assert result == [5, 0, 0], result
    target = worker.evaluate("async () => (await chrome.windows.create({focused:true,url:'about:blank'})).id")
    anchor.wait_for_timeout(400)
    result = worker.evaluate("""async ([source,target,url])=>{
        await chrome.windows.update(target,{focused:true})
        const before = await chrome.tabs.query({windowId:source})
        await archives.executeCommandOnce({id:'isolation',archiveId:'independent',target:'current',kind:'restore',
            payload:{title:'Independent',color:'green',collapsed:false,tabs:[{title:'Tab 3',url,index:0,active:false}]}},'session')
        const after = await chrome.tabs.query({windowId:source})
        const groups = await chrome.tabGroups.query({windowId:target})
        return [after.length,after.every((t,i)=>t.id===before[i].id),groups.length]
    }""", [source, target, urls[3] + "&isolation=1"])
    assert result == [5, True, 1], result
    print("PASS 休眠标签跳过闲置和重复清理，跨窗口恢复不移动原标签")


if __name__ == "__main__":
    check()
