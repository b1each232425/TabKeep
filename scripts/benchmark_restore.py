"""在独立 Chromium 配置中比较立即与按需恢复，所有测试页面均由回环地址提供。"""
import ctypes
import json
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from test_workspace_ui import build_fixture, sync_playwright

HTML = b"""<!doctype html><link rel="icon" href="data:,"><title>Fixture</title><body>
<script>
window.buf = new Uint8Array(2*1024*1024).fill(42);
document.body.innerHTML = '<article>TabKeep sample</article>'.repeat(300);
fetch('/ready/' + location.pathname.split('/').pop())
</script>"""
hits: list[str] = []


class Fixture(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        hits.append(self.path)
        body = HTML if self.path.startswith("/page/") else b"ok"
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args: Any) -> None:
        pass


def memory(cdp: Any) -> float:
    # Windows PROCESS_MEMORY_COUNTERS_EX 的最后一个字段为进程私有提交量。
    kernel = ctypes.windll.kernel32
    kernel.OpenProcess.restype = ctypes.c_void_p
    total = 0
    for info in cdp.send("SystemInfo.getProcessInfo")["processInfo"]:
        handle = ctypes.c_void_p(kernel.OpenProcess(0x1010, False, info["id"]))
        if not handle:
            continue
        counters = (ctypes.c_size_t * 10)()
        try:
            if ctypes.windll.psapi.GetProcessMemoryInfo(handle, counters, ctypes.sizeof(counters)):
                total += counters[9]
        finally:
            kernel.CloseHandle(handle)
    assert total > 0
    return total / 1048576


def measure(pw: Any, ext: Path, base: str, n: int, mode: str) -> None:
    chrome = next((Path.home() / "AppData/Local/ms-playwright").glob("chromium-*/chrome-win64/chrome.exe"))
    ctx = pw.chromium.launch_persistent_context(str(ext.parent / f"{mode}{n}"), executable_path=str(chrome),
        headless=True, channel="chromium", args=[f"--disable-extensions-except={ext}", f"--load-extension={ext}"])
    try:
        worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker", timeout=6000)
        cdp = ctx.browser.new_browser_cdp_session()
        worker.evaluate("mode => chrome.storage.local.set({'tk.restore.options':{mode}})", mode)
        first = n // 2
        tabs = [dict(url=f"{base}/page/{i}", title=f"Page {i}", active=i == first, pinned=i == 0,
                     group=0 if 0 < i < first else -1) for i in range(n)]
        windows = [dict(tabs=tabs, focused=True, groups=[dict(title="Sample", color="blue", collapsed=True)])]
        page = ctx.pages[0]
        page.wait_for_timeout(350)
        hits.clear()
        before = memory(cdp)
        start = time.perf_counter()
        result = worker.evaluate("windows => ws.restoreWindows(windows)", windows)
        elapsed = round((time.perf_counter() - start) * 1000)
        assert result == {"opened": 1, "incomplete": 0}, result
        count = 1 if mode == "lazy" else n
        while len([p for p in hits if p.startswith("/ready/")]) < count and time.perf_counter() - start < 40:
            page.wait_for_timeout(30)
        ready = round((time.perf_counter() - start) * 1000)
        page.wait_for_timeout(1200)
        delta = round(memory(cdp) - before, 1)
        docs = [p for p in hits if p.startswith("/page/")]
        print(json.dumps(dict(n=n, mode=mode, restore_ms=elapsed, ready_ms=ready, pages=len(docs),
                              requests=len(hits), private_mib=delta)), flush=True)
        assert len(docs) == count and len(hits) == count * 2, hits[:12]
        saved = worker.evaluate("ws.captureWindows()")["windows"][0]
        assert [t["url"] for t in saved["tabs"]] == [t["url"] for t in tabs]
        assert saved["tabs"][first]["active"] and saved["tabs"][0]["pinned"] and saved["groups"][0]["collapsed"]
        if mode == "lazy":
            assert docs == [f"/page/{first}"]
            assert saved["tabs"][-1]["title"] == tabs[-1]["title"]
            worker.evaluate("""async () => {
              const tabs = await chrome.tabs.query({lastFocusedWindow:true})
              await chrome.tabs.update(tabs[tabs.length-1].id,{active:true})
            }""")
            page.wait_for_timeout(850)
            assert hits[-2:] == [f"/page/{n-1}", f"/ready/{n-1}"] and len(hits) == 4, hits
    finally:
        ctx.close()


def main() -> None:
    with tempfile.TemporaryDirectory() as folder, ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        ext = build_fixture(Path(folder))
        try:
            with sync_playwright() as pw:
                for n in (10, 50, 100):
                    for mode in ("immediate", "lazy"):
                        measure(pw, ext, f"http://127.0.0.1:{server.server_port}", n, mode)
        finally:
            server.shutdown()


if __name__ == "__main__":
    main()
