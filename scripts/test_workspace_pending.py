"""验证切换网页和扩展重载期间工作空间待加载页的保留情况。"""
import json
import os
import shutil
from pathlib import Path
from tempfile import TemporaryDirectory

from test_history_sessions_ui import ROOT, sync_playwright


def check() -> None:
    with TemporaryDirectory() as folder, sync_playwright() as pw:
        production = os.getenv("TABKEEP_TEST_PROD") == "1"
        build = "chrome-mv3-prod" if production else "chrome-mv3-dev"
        ext = shutil.copytree(ROOT / "extension/build" / build, Path(folder) / "ext")
        # 仅隔离网络，向实际开发版运行时注入构建消息，不连接用户的开发服务。
        script = ext / "static/background/index.js"
        script.write_text("""
            globalThis.connections = []
            globalThis.reloadCount = 0
            const originalReload = chrome.runtime.reload.bind(chrome.runtime)
            chrome.runtime.reload = () => { reloadCount++; if (!self.countOnly) originalReload() }
            globalThis.WebSocket = class extends EventTarget {
                constructor(url) { super(); connections.push(this) }
                close() {}
            }
            globalThis.fetch = async () => new Response("{}", {status:503})
            self.addEventListener("error", event => {self.initError = event.message});
        """ + script.read_text(encoding="utf8"), encoding="utf8")
        manifest = ext / "manifest.json"
        config = json.loads(manifest.read_text(encoding="utf8"))
        config["content_scripts"] = []
        config.pop("key", None)
        config["permissions"] = [p for p in config["permissions"] if p != "nativeMessaging"]
        manifest.write_text(json.dumps(config), encoding="utf8")
        ctx = pw.chromium.launch_persistent_context(Path(folder) / "profile", channel="chromium", headless=True,
            executable_path=os.environ["CHROMIUM_PATH"],
            args=[f"--disable-extensions-except={ext}", f"--load-extension={ext}"])
        try:
            ctx.route("https://fixture.test/**", lambda r: r.fulfill(body="<title>Example</title>", content_type="text/html"))
            worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
            anchor = ctx.pages[0]
            anchor.goto(worker.url.split("/static/")[0] + "/tabs/restore.html")
            assert worker.evaluate("chrome.runtime.onMessage.hasListeners()"), worker.evaluate("self.initError")
            result = anchor.evaluate("""async () => {
                const groups = Array.from({length:6},(_,i)=>({title:'Group '+i,color:'blue',collapsed:i%2===1}))
                const tabs = Array.from({length:66},(_,i)=>({title:'Tab '+i, url:'https://fixture.test/'+i,
                    pinned:false, group:Math.floor(i/11), active:i===0}))
                return chrome.runtime.sendMessage({type:'TAB_TOOL',action:'workspace-restore',
                    windows:[{focused:true,groups,tabs}]})
            }""")
            assert result["opened"] == 1 and not result["incomplete"], result
            win = worker.evaluate("async () => (await chrome.tabGroups.query({}))[0].windowId")
            for index in [2, 5, 24]:
                worker.evaluate("""async ([windowId,index])=>{
                    const tabs=await chrome.tabs.query({windowId})
                    await chrome.tabs.update(tabs[index].id,{active:true})
                }""", [win, index])
                anchor.wait_for_timeout(350)
            anchor.wait_for_timeout(3000)
            inspect = """async windowId => {
                const tabs=await chrome.tabs.query({windowId})
                return [tabs.length,tabs.filter(t=>t.url.includes('/tabs/restore.html#')).length,
                    (await chrome.tabGroups.query({windowId})).length]
            }"""
            assert worker.evaluate(inspect, win) == [66, 62, 6]
            rebuild = """() => {
                for (const type of ['cs_changed','build_ready'])
                    for (const socket of connections)
                        socket.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({type})}))
            }"""
            if production:
                rebuild = "() => chrome.runtime.reload()"
            worker.evaluate(rebuild)
            anchor.wait_for_timeout(3500)
            assert worker.evaluate("reloadCount") == 0
            assert worker.evaluate(inspect, win) == [66, 62, 6]
            snapshot = anchor.evaluate("chrome.runtime.sendMessage({type:'TAB_TOOL',action:'workspace-capture'})")
            assert [t["url"] for t in snapshot["windows"][0]["tabs"]] == [
                f"https://fixture.test/{i}" for i in range(66)]
            print("PASS 66 个标签、6 个组、62 个待加载页在自动重载请求后仍完整")
            worker.evaluate("id => chrome.windows.remove(id)", win)
            anchor.wait_for_timeout(800)
            if production:
                ctx.new_page()
                anchor.close()
                anchor = ctx.pages[0]
            assert worker.evaluate("chrome.tabs.query({}).then(ts=>ts.length)") == 1
            worker.evaluate("() => {self.countOnly = true}")
            worker.evaluate(rebuild)
            anchor.wait_for_timeout(500)
            assert worker.evaluate("reloadCount") > 0, worker.evaluate("[connections.length, self.initError]")
            print("PASS 所有待加载标签关闭后，下一次构建可正常重载")
        finally:
            ctx.close()


if __name__ == "__main__":
    check()
