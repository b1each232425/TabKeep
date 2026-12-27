"""对本地构建做离线阅读测试，模拟两个独立的浏览器环境。"""

import os
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import Browser, Route, expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1] / "backend/web_static"


def exercise(browser: Browser) -> None:
    errors = []
    saved = {}
    source = dict(id="source", title="阅读周刊", url="https://example.test/rss", sourceType="rss", isActive=True, itemCount=2)
    story = dict(id="one", sourceId="source", sourceTitle="阅读周刊", sourceType="rss", title="Walking through a city",
                 translatedTitle="在城市里散步", imageUrl="/images/one", url="https://example.test/one",
                 fetchedAt="2026-01-01T12:00:00Z", content="A long walk.\n" * 80,
                 translatedContent="\n".join(f"第 {i} 段。沿着旧城的石板路慢慢走，河边的水面泛着细小的波纹，晨光越过屋顶。" for i in range(80)))
    stories = [story, dict(story, title="Another story", translatedTitle="山间的小路", id="two", imageUrl="/images/two")]

    def respond(route: Route) -> None:
        path = urlsplit(route.request.url).path
        if path.startswith("/reader/"):
            route.fulfill(path=ROOT / (path.removeprefix("/reader/") or "index.html"))
        elif path == "/news/sources":
            route.fulfill(json={"items": [source], "totalItemCount": 2})
        elif path == "/news/items":
            route.fulfill(json={"items": stories, "total": 2})
        elif path == "/news/reader-preferences":
            if route.request.method == "PUT":
                saved.update(route.request.post_data_json)
            route.fulfill(json=saved)
        elif path.startswith("/images/"):
            route.fulfill(content_type="image/svg+xml", body='<svg xmlns="http://www.w3.org/2000/svg" width="600" height="120"><rect fill="#57859e" width="600" height="120"/></svg>')
        else:
            route.fulfill(json={})

    def open_reader():
        page = browser.new_page(viewport={"width": 1280, "height": 800}, color_scheme="light")
        page.set_default_timeout(3500)
        page.route("**/*", respond)
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto("https://reader.test/reader/")
        expect(page.locator(".reader-detail-article h2")).to_have_text("在城市里散步")
        return page

    page = open_reader()

    def click(name: str):
        page.get_by_role("button", name=name, exact=True).click()

    click("阅读设置")
    dialog = page.get_by_role("dialog")
    for name in ("深色", "衬线", "特大", "宽松", "窄", "完成"):
        dialog.get_by_role("button", name=name, exact=True).click()
    body = page.locator(".reading-body")
    expect(body).to_have_css("font-size", "21px")
    expect(page.locator("html")).to_have_attribute("data-theme", "dark")
    if out := os.getenv("TABKEEP_UI_SCREENSHOTS"):
        page.screenshot(path=Path(out) / "dark.png")
    click("查看大图")
    page.keyboard.press("ArrowRight")
    expect(dialog.locator("figcaption")).to_have_text("山间的小路")
    click("放大图片")
    expect(dialog.locator("[data-zoom]")).to_have_attribute("data-zoom", "true")
    page.keyboard.press("Escape")
    click("双语对照")
    expect(body).to_have_count(2)
    click("退出对照")
    panel = page.locator(".reader-detail-panel")
    body.locator("p").nth(22).evaluate("p=>p.scrollIntoView({block:'start'})")
    page.wait_for_function("document.querySelector('progress').value > .1")
    # Use a pointer at the visible sticky button. Auto-scrolling the locator changes the starting paragraph.
    rect = panel.get_by_role("button", name="专注阅读").bounding_box()
    page.mouse.click(rect["x"] + 16, rect["y"] + 13)
    expect(panel).to_have_css("position", "fixed")
    page.wait_for_function("Math.abs(document.querySelectorAll('.reading-body p')[22].getBoundingClientRect().top - 62) < 20")
    if out:
        page.screenshot(path=Path(out) / "focus.png")
    panel.get_by_role("button", name="阅读设置").click()
    page.keyboard.press("Escape")
    expect(panel).to_have_css("position", "fixed")
    page.keyboard.press("Escape")
    expect(page.locator(".article-bar")).to_have_attribute("data-focus", "false")
    assert saved["width"] == "narrow"
    second = open_reader()
    expect(second.locator("html")).to_have_attribute("data-theme", "dark")
    expect(second.locator(".reading-body")).to_have_css("font-size", "21px")
    page.set_viewport_size({"width": 375, "height": 700})
    click("专注阅读")
    assert panel.evaluate("p=>p.scrollWidth <= p.clientWidth+1")
    click("退出专注")
    assert not errors, errors


if __name__ == "__main__":
    with sync_playwright() as pw:
        exercise(pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH")))
