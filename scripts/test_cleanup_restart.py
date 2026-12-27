"""用两个独立进程复测清理撤销，所有页面都由本地测试响应提供。"""
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.sync_api import BrowserContext, Worker

from test_workspace_ui import build_fixture, sync_playwright


def start_tools(context: BrowserContext) -> Worker:
    context.route("https://**/*", lambda r: r.fulfill(body="<title>本地测试</title>", content_type="text/html"))
    worker = context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker", timeout=8000)
    worker.evaluate("registerTabTools()")
    return worker


def check(*, reload_extension: bool) -> None:
    with TemporaryDirectory() as folder, sync_playwright() as pw:
        ext = build_fixture(Path(folder))
        chrome = next((Path.home() / "AppData/Local/ms-playwright").glob("chromium-*/chrome-win64/chrome.exe"))
        options = dict(executable_path=str(chrome), channel="chromium", headless=True,
                       args=[f"--disable-extensions-except={ext}", f"--load-extension={ext}"])
        profile = Path(folder) / "profile"
        ctx = pw.chromium.launch_persistent_context(profile, **options)
        try:
            worker = start_tools(ctx)
            for index in (1, 2, 3):
                page = ctx.new_page()
                page.goto(f"https://fixture.test/clean/{index}?q=test#{index}")
            # 前两页为候选，最后一页保持活动，防止清理活动页。
            clean = worker.evaluate("""async () => {
              const all = (await chrome.tabs.query({})).filter(tab => tab.url.startsWith('https://fixture.test/clean/'))
              await chrome.storage.session.set(Object.fromEntries(all.map(t => ['tk.http.' + t.id, t.url.split('#')[0]])))
              const {rows} = await runTabTool({action:'scan'})
              const pages = rows.filter(t => t.kind==='dead')
              const result = await runTabTool({action:'clean', pages})
              return {pages, result}
            }""")
            assert "已关闭 2 页" in clean["result"].get("message", ""), clean
            opened = worker.evaluate("runTabTool({action:'undo'})")
            assert opened.get("message") == "已打开 2 / 2 页", opened
            pending = worker.evaluate("""async () => {
              for (let i = 0; i < 100; i++) {
                const tab = (await chrome.tabs.query({})).find(t => t.url.includes('/tabs/restore.html#'))
                if (tab) return tab.url
                await new Promise(resolve => setTimeout(resolve, 25))
              }
            }""")
            assert pending and "cleanupId" in pending, pending
            assert not worker.evaluate("runTabTool({action:'scan'}).then(r=>r.undo)")
            assert worker.evaluate("runTabTool({action:'undo'}).then(r=>!!r.error)")
            expected = clean["pages"][1]["url"]
            backup = worker.evaluate("chrome.storage.local.get('tk.lastCleanup').then(s=>s['tk.lastCleanup'])")
            assert [p["url"] for p in backup] == [expected] and backup[0]["cleanupId"], backup
            if reload_extension:
                # Page 事件可能晚于 chrome.tabs.query 返回，等独立网页也完成首次导航。
                for _ in range(120):
                    ready = [p.url for p in ctx.pages]
                    if pending in ready and clean["pages"][0]["url"] in ready:
                        break
                    ctx.pages[0].wait_for_timeout(50)
                assert clean["pages"][0]["url"] in ready, ready
                # 命令行临时扩展在重载时会卸载。只检查这一阶段，独立的重启用例验证恢复。
                placeholder = next(p for p in ctx.pages if p.url == pending)
                with placeholder.expect_event("close", timeout=8000):
                    worker.evaluate("() => { setTimeout(() => chrome.runtime.reload(), 80) }")
                urls = [p.url for p in ctx.pages]
                assert urls.count(clean["pages"][0]["url"]) == 1, urls
                assert urls.count("https://fixture.test/clean/3?q=test#3") == 1, urls
                assert pending not in urls and expected not in urls, urls
                print("PASS 重载临时扩展时仅占位页关闭，卸载前其地址仍在撤销清单")
                return
        finally:
            ctx.close()

        ctx = pw.chromium.launch_persistent_context(profile, **options)
        try:
            worker = start_tools(ctx)
            result = worker.evaluate("runTabTool({action:'undo'})")
            assert result.get("message") == "已打开 1 / 1 页", result
            visible = worker.evaluate("""async url => {
              for (let i = 0; i < 100; i++) {
                const tabs = await chrome.tabs.query({})
                if (tabs.some(t => t.url===url)) return tabs.filter(t=>t.url.startsWith("https://fixture.test")).map(t=>t.url)
                await new Promise(resolve => setTimeout(resolve, 25))
              }
            }""", expected)
            assert visible == [expected], visible
            assert not worker.evaluate("runTabTool({action:'scan'}).then(r=>r.undo)")
            print("PASS 重启隔离 Chromium，只找回丢失的待加载页面，完整保留链接参数")
        finally:
            ctx.close()


if __name__ == "__main__":
    check(reload_extension=True)
    check(reload_extension=False)
