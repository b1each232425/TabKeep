"""重启隔离 Chromium 后重新打开同一个待加载标签，确认无需桌面端或原工作进程。"""
from pathlib import Path
from tempfile import TemporaryDirectory

from test_workspace_ui import build_fixture, sync_playwright


def check() -> None:
    with TemporaryDirectory() as folder, sync_playwright() as pw:
        ext = build_fixture(Path(folder))
        chrome = next((Path.home() / "AppData/Local/ms-playwright").glob("chromium-*/chrome-win64/chrome.exe"))
        options = dict(executable_path=str(chrome), channel="chromium", headless=True,
                       args=[f"--disable-extensions-except={ext}", f"--load-extension={ext}"])
        profile = Path(folder) / "profile"
        ctx = pw.chromium.launch_persistent_context(profile, **options)
        ctx.route("https://**/*", lambda r: r.fulfill(body="<title>Fixture</title>", content_type="text/html"))
        worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
        target = "https://fixture.test/notes?topic=mysql#part-2"
        result = worker.evaluate("""url => {
            globalThis.later=[{id:'first',url:'https://fixture.test/first'},{id:'second',url,title:'笔记'}]
            return runTabTool({action:'open',saved:['first','second']})
        }""", target)
        assert not result.get("error"), result
        assert worker.evaluate("openedLater") == ["first"]
        ctx.pages[0].wait_for_timeout(450)
        pending = worker.evaluate("""async () => (await chrome.tabs.query({})).find(t =>
          t.url.includes('/tabs/restore.html#')).url""")
        ctx.close()

        ctx = pw.chromium.launch_persistent_context(profile, **options)
        try:
            ctx.route("https://**/*", lambda r: r.fulfill(body="<title>Fixture</title>", content_type="text/html"))
            worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
            worker.evaluate("registerTabTools()")
            tab_id = worker.evaluate("url => chrome.tabs.create({active:false,url}).then(t=>t.id)", pending)
            ctx.pages[0].wait_for_timeout(450)
            assert worker.evaluate("id => chrome.tabs.get(id).then(t=>t.title)", tab_id) == "笔记"
            assert not worker.evaluate("globalThis.openedLater")
            worker.evaluate("id => chrome.tabs.update(id,{active:true})", tab_id)
            ctx.pages[0].wait_for_timeout(600)
            assert worker.evaluate("id => chrome.tabs.get(id).then(t=>t.url)", tab_id) == target
            marked = worker.evaluate("globalThis.openedLater")
            assert marked == ["second"], marked
            print("PASS 重启后只在唤醒时标记原待看记录")
            print("PASS 浏览器重启后重开待加载标签、唤醒与查询参数和锚点保留")
        finally:
            ctx.close()


if __name__ == "__main__":
    check()
