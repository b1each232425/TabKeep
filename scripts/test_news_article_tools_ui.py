"""对已构建资讯页做离线交互测试。拦截所有请求，不连接真实服务或用户浏览器。"""

import os
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import Browser, Route, expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1] / "backend/web_static"
URL = "https://reader.test/reader/"


def exercise(browser: Browser) -> None:
    page = browser.new_page(viewport={"width": 1440, "height": 850})
    page.set_default_timeout(4000)
    errors: list[str] = []
    calls: list[tuple[str, object]] = []
    source = dict(id="source", title="周刊", url="https://example.test/rss", sourceType="rss", isActive=True, itemCount=1)
    item = dict(id="one", sourceId="source", sourceTitle="周刊", sourceType="rss", title="First story",
                url="https://example.test/one", fetchedAt="2026-01-01T12:00:00Z",
                content="# A heading\nA long journey.\n" + ("a" * 1001))

    def respond(route: Route) -> None:
        path = urlsplit(route.request.url).path
        if path.startswith("/reader/"):
            route.fulfill(path=ROOT / (path.removeprefix("/reader/") or "index.html"))
        elif path == "/news/sources":
            route.fulfill(json={"items": [source], "totalItemCount": 1})
        elif path == "/news/items":
            route.fulfill(json={"items": [item], "total": 1})
        elif path.startswith("/news/article-tools/"):
            action = path.split("/")[-1]
            calls.append((action, route.request.post_data_json))
            if action == "note":
                route.fulfill(json={"created": True, "hasContent": True})
            elif action == "translate":
                route.fulfill(json={"text": "一段漫长的旅程。"})
            else:
                route.fulfill(json={"text": "中文解释"})
        elif path.startswith("/news/shelf/"):
            route.fulfill(json=[{"url": item["url"], "title": item["title"]}])
        else:
            route.fulfill(json={})

    page.route("**/*", respond)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(URL)
    expect(page.locator(".reader-detail-article h2")).to_have_text("First story")
    assert not calls
    page.get_by_role("button", name="翻译正文").click()
    expect(page.locator(".article-translation")).to_contain_text("一段漫长的旅程。")
    page.get_by_role("button", name="收起译文").click()
    page.get_by_role("button", name="显示译文").click()
    page.get_by_role("button", name="收起译文").click()
    page.get_by_role("button", name="双语对照").click()
    expect(page.locator(".article-comparison")).to_contain_text("一段漫长的旅程。")
    page.get_by_role("button", name="退出对照").click()
    assert calls == [("translate", {"itemId": "one"})]
    for selector, text in [("h3", "A heading"), ("p", "A long journey.")]:
        before = len(calls)
        page.locator(".reader-item-content " + selector).first.evaluate(
            "node => window.getSelection().selectAllChildren(node)"
        )
        explain = page.get_by_role("button", name="用模型解释选中文字")
        expect(explain).to_be_visible()
        assert len(calls) == before
        explain.click()
        expect(page.locator(".article-explain")).to_contain_text("中文解释")
        assert calls[-1] == ("explain", {"text": text}), calls
        page.get_by_role("button", name="关闭划词解释").click()
        expect(page.locator(".article-explain")).to_have_count(0)
    page.locator(".reader-item-content p").last.evaluate("node => window.getSelection().selectAllChildren(node)")
    expect(page.locator(".article-explain")).to_contain_text("请选择 1000 字以内")
    assert len(calls) == 3
    page.set_viewport_size({"width": 375, "height": 720})
    page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
    expect(page.locator(".article-explain")).to_contain_text("请选择 1000 字以内")
    page.locator(".reader-item-content p").first.evaluate(
        "node => { node.scrollIntoView(); window.getSelection().selectAllChildren(node) }"
    )
    expect(page.get_by_role("button", name="用模型解释选中文字")).to_be_visible()
    assert page.locator(".article-explain").evaluate(
        "node => node.getBoundingClientRect().left >= 0 && node.getBoundingClientRect().right <= innerWidth"
    )
    page.goto(URL + "?view=favorites")
    page.get_by_role("button", name="存为知识库笔记").click()
    expect(page.get_by_role("button", name="已存为笔记")).to_be_disabled()
    assert calls[-1] == ("note", {"url": item["url"]})
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.goto(URL + "?view=later")
    expect(page.locator(".shelf-line")).to_have_count(1)
    expect(page.locator(".favorite-to-note")).to_have_count(0)
    assert not errors, errors
    print("Article tools UI checks passed.")


if __name__ == "__main__":
    with sync_playwright() as pw:
        chromium = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        try:
            exercise(chromium)
        finally:
            chromium.close()
