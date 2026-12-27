"""默认验证构建后的资讯页，也可通过 TABKEEP_UI_URL 指向本地开发服务。"""
import os
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import Browser, Route, sync_playwright, expect


def exercise(browser: Browser) -> None:
    page = browser.new_page()
    errors = []
    writes = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    source = dict(id="rss1", sourceType="rss", title="阅读周刊", url="https://example.test/rss", itemCount=2, isActive=True)
    items = [dict(id=str(i), sourceId="rss1", sourceTitle=source["title"], title=title,
                  url="https://example.test/article", content=title + "的详情", fetchedAt="2026-01-01T10:00:00Z")
             for i, title in enumerate(["阅读方法", "图谱技巧"])]

    def reply(route: Route) -> None:
        if urlsplit(route.request.url).path == "/news/items/search":
            assert "q=" not in route.request.url
            query = route.request.post_data_json["q"]
            matches = [row for row in items if query in row["title"]]
            return route.fulfill(json=dict(items=matches, total=len(matches)))
        if urlsplit(route.request.url).path == "/news/reader-preferences":
            return route.fulfill(json=route.request.post_data_json if route.request.method == "PUT" else {})
        if route.request.method != "GET":
            writes.append(route.request.method)
        route.fulfill(json=(dict(items=[source], totalItemCount=2) if route.request.url.endswith("/news/sources")
                            else dict(items=items, total=2)))

    url = os.getenv("TABKEEP_UI_URL")
    if not url:
        root = Path(__file__).resolve().parents[1] / "backend/web_static"

        def assets(route: Route) -> None:
            path = urlsplit(route.request.url).path
            if path.startswith("/reader/"):
                route.fulfill(path=root / (path.removeprefix("/reader/") or "index.html"))
            else:
                route.fulfill(status=404)

        page.route("**/*", assets)
    page.route("**/news/**", reply)
    page.goto(url or "http://localhost/reader/")
    expect(page.locator(".reader-detail-article h2")).to_have_text("阅读方法")
    for width in (1440, 1024, 862, 800, 375):
        page.set_viewport_size(dict(width=width, height=800))
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), width
        for area in (".reader-workspace", ".reader-feed-heading", ".reader-detail-panel"):
            assert page.locator(area).evaluate("n=>n.scrollWidth <= n.clientWidth+1"), (width, area)
        if out := os.getenv("TABKEEP_UI_SCREENSHOTS"):
            page.screenshot(path=Path(out) / f"reader-{width}.png")
    page.set_viewport_size(dict(width=1280, height=820))
    separator = page.get_by_role("separator", name="资讯列表宽度")
    width = page.locator(".reader-feed").bounding_box()["width"]
    separator.press("ArrowRight")
    assert page.locator(".reader-feed").bounding_box()["width"] > width
    search = page.get_by_role("searchbox", name="搜索资讯全文")
    search.fill("图谱")
    expect(page.locator(".reader-detail-article h2")).to_have_text("图谱技巧")
    page.get_by_role("button", name="大字").click()
    expect(page.locator(".reader-item-content")).to_have_css("font-size", "18px")
    search.fill("不存在")
    page.get_by_role("button", name="清空搜索").click()
    page.get_by_role("combobox", name="搜索订阅源").fill("周刊")
    page.get_by_role("option", name="阅读周刊").click()
    page.get_by_role("button", name="取消订阅 阅读周刊").click()
    page.get_by_role("button", name="保留订阅").click()
    assert not writes and not errors, (writes, errors)
    browser.close()


if __name__ == "__main__":
    with sync_playwright() as pw:
        exercise(pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH")))
