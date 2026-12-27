"""离线测量桌面概览加载的构建产物和渲染时间，不启动桌面进程。"""
import os
from pathlib import Path
from statistics import median
from urllib.parse import urlsplit

from playwright.sync_api import Browser, Page, Route, expect, sync_playwright

from test_overview import BRIDGE

DIST = (Path(__file__).resolve().parents[1] / "desktop" / "dist").resolve()
ORIGIN = "http://desktop.test"


def serve_build(page: Page, files: set[Path]) -> None:
    def reply(route: Route) -> None:
        url = urlsplit(route.request.url)
        target = (DIST / (url.path.lstrip("/") or "index.html")).resolve()
        if url.netloc != "desktop.test" or not target.is_relative_to(DIST) or not target.is_file():
            return route.abort()
        files.add(target)
        return route.fulfill(path=target)
    page.route("**/*", reply)


def measure(browser: Browser) -> tuple[float, set[Path]]:
    page = browser.new_page(viewport={"width": 1160, "height": 760})
    files: set[Path] = set()
    errors: list[str] = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    serve_build(page, files)
    page.add_init_script("(" + BRIDGE + ")()")
    page.add_init_script("""new MutationObserver((_, observer) => {
      if (!document.querySelector('main')?.textContent.includes('项目开发与调研')) return
      observer.disconnect()
      requestAnimationFrame(() => { window.overviewReady = performance.now() })
    }).observe(document, {subtree: true, childList: true, characterData: true})""")
    page.goto(ORIGIN)
    expect(page.get_by_text("项目开发与调研", exact=True)).to_be_visible()
    page.wait_for_function("window.overviewReady > 0", timeout=5000)
    ready = page.evaluate("window.overviewReady")
    page.close()
    if errors:
        raise AssertionError(errors)
    return ready, files


if __name__ == "__main__":
    if not (DIST / "index.html").is_file():
        raise SystemExit("请先构建 desktop")
    with sync_playwright() as pw:
        chrome = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        measure(chrome)
        samples = [measure(chrome) for _ in range(7)]
        chrome.close()
    print(f"概览就绪时间中位数 {median(t for t, _ in samples):.1f} ms（隔离 Chromium，7 次，模拟本地服务）")
    for suffix in (".js", ".css", ".png", ""):
        sizes = [sum(path.stat().st_size for path in files if path.name.endswith(suffix)) for _, files in samples]
        print(f"{suffix or '全部'} {median(sizes) / 1000:.2f} kB")
    print(" | ".join(sorted(path.name for path in samples[-1][1])))
