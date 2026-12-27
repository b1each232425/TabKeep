"""使用隔离浏览器和本地响应验证网页监控汇总与免打扰设置。"""
import os
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import Browser, Route, expect, sync_playwright

STATIC = Path(os.getenv("TABKEEP_WATCH_STATIC", Path(__file__).resolve().parents[1] / "backend/web_static"))
BASE = "https://reader.test/reader/?collection=web_monitor&watchBatch="
BATCH = "a" * 32


def exercise(browser: Browser) -> None:
    page = browser.new_page(viewport={"width": 1280, "height": 810}, service_workers="block")
    page.set_default_timeout(4500)
    errors: list[str] = []
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    sources = [
        dict(id=key, title=title, sourceType="web_monitor", createdAt="2026-01-01T00:00:00Z",
             url="https://example.org/" + key, isActive=True, itemCount=1)
        for key, title in [("a1", "随机名言"), ("b2", "最新帖子")]
    ]
    settings = dict(quiet=False, start="22:00", end="08:00", interval=0, digest=0)
    requests: list[str] = []

    def respond(route: Route) -> None:
        url = urlsplit(route.request.url)
        path = url.path
        requests.append(path)
        if url.hostname != "reader.test":
            errors.append("外部请求 " + url.netloc)
            return route.abort()
        if path.startswith("/reader/"):
            route.fulfill(path=STATIC / (path[8:] or "index.html"))
        elif path == "/news/browser-session/exchange":
            route.fulfill(json={"ok": True})
        elif path == "/news/sources":
            route.fulfill(json={"items": sources, "totalItemCount": 0})
        elif path == "/news/items":
            route.fulfill(json={"items": [], "total": 0, "view": "latest", "offset": 0, "limit": 50})
        elif path == "/news/monitors":
            route.fulfill(json=[])
        elif path == "/news/monitors/notifications/settings":
            if route.request.method == "PUT":
                settings.update(route.request.post_data_json)
            route.fulfill(json=settings)
        elif path.startswith("/news/monitors/notifications/batches/"):
            route.fulfill(json=[
                dict(id=row["id"], title=row["title"], article="文字变化", notice="发现一条更新", created=1700000000)
                for row in sources
            ] if path.endswith(BATCH) else [])
        elif path == "/news/sources/health":
            route.fulfill(json={"items": []})
        else:
            route.fulfill(json={})

    page.route("**/*", respond)
    page.goto(BASE + BATCH + "#ticket=test")
    dialog = page.get_by_role("dialog")
    expect(dialog.get_by_role("heading")).to_contain_text("监控提醒汇总")
    expect(dialog.locator(".watch-batch-list button")).to_have_count(2)
    assert "ticket" not in page.url and "/news/browser-session/exchange" in requests
    dialog.get_by_role("button", name="最新帖子").click()
    expect(dialog).to_have_count(0)
    assert parse_qs(urlsplit(page.url).query) == {"monitor": ["b2"]}, page.url
    page.get_by_role("button", name="管理网页监控").click()
    dialog.get_by_role("button", name="通知设置", exact=True).click()
    dialog.get_by_label("免打扰", exact=True).check()
    expect(dialog.get_by_text("至次日", exact=True)).to_be_visible()
    dialog.get_by_label("免打扰结束").fill("22:00")
    expect(dialog.get_by_role("button", name="保存通知设置")).to_be_disabled()
    dialog.get_by_label("免打扰结束").fill("07:30")
    dialog.get_by_label("变化汇总").select_option("15")
    dialog.get_by_label("最小通知间隔").select_option("60")
    page.set_viewport_size({"width": 390, "height": 790})
    assert dialog.evaluate("node => node.scrollWidth <= node.clientWidth + 1")
    dialog.get_by_role("button", name="保存通知设置").click()
    expect(dialog.get_by_text("通知设置已保存。")).to_be_visible()
    assert settings == dict(quiet=True, start="22:00", end="07:30", interval=60, digest=15)
    page.goto(BASE + "c"*32)
    expect(dialog.get_by_text("本次汇总已过期", exact=False)).to_be_visible()
    dialog.get_by_role("button", name="关闭").click()
    assert "watchBatch" not in page.url
    assert not errors, errors
    print("PASS notification summary, source navigation, quiet hours, intervals, mobile and expired batch")


if __name__ == "__main__":
    with sync_playwright() as pw:
        chromium = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"), headless=True)
        try:
            exercise(chromium)
        finally:
            chromium.close()
