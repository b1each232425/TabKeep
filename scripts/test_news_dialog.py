"""用离线数据验证资讯弹窗的键盘边界、嵌套关闭和焦点恢复。"""

import os
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import Browser, Page, Route, expect, sync_playwright


STATIC = Path(os.getenv("TABKEEP_DIALOG_TEST_STATIC", Path(__file__).resolve().parents[1] / "backend/web_static"))


def exercise(browser: Browser) -> None:
    page = browser.new_page(viewport={"width": 1440, "height": 850}, service_workers="block")
    page.set_default_timeout(3000)
    errors: list[str] = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    pending: list[Route] = []
    article = dict(id="article", title="测试文章", sourceId="rss", sourceType="rss", sourceTitle="测试来源",
                   url="https://reader.test/article", content="测试段落。", imageUrl="https://reader.test/picture.svg",
                   isRead=True, fetchedAt="2025-01-01T00:00:00Z")

    def respond(route: Route) -> None:
        path = urlsplit(route.request.url).path
        if path.startswith("/reader/"):
            return route.fulfill(path=STATIC / (path[8:] or "index.html"))
        if path == "/picture.svg":
            return route.fulfill(content_type="image/svg+xml", body=(
                '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="80">'
                '<rect width="100" height="80" fill="grey"/></svg>'
            ))
        if path == "/news/sources":
            return route.fulfill(json=dict(items=[], totalItemCount=0))
        if path == "/news/shelf/later":
            return route.fulfill(json=[dict(title=article["title"], url=article["url"], hasContent=True)])
        if path == "/news/shelf/article":
            pending.append(route)
            return
        if path == "/news/background":
            return route.fulfill(json=dict(mode="off", queued=0, canManage=True))
        if path == "/news/monitors":
            return route.fulfill(json=[])
        return route.fulfill(json={})

    page.route("**/*", respond)
    page.goto("https://reader.test/reader/?view=later")
    entry = page.locator(".shelf-open")
    entry.focus()
    with page.expect_request("**/news/shelf/article"):
        page.keyboard.press("Enter")
    expect(entry).to_be_disabled()
    # 等待浏览器完成禁用控件引起的焦点变化，再让异步正文请求返回。
    page.evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))")
    page.keyboard.press("Enter")
    pending.pop(0).fulfill(json=dict(item=article))
    detail = page.get_by_role("dialog", name="稍后再看", exact=True)
    expect(detail).to_be_visible()
    assert not pending
    preview = page.get_by_role("button", name="查看大图")
    preview.focus()
    page.keyboard.press("Enter")
    gallery = page.get_by_role("dialog", name="文章配图", exact=True)
    expect(gallery).to_be_visible()
    page.keyboard.press("Escape")
    expect(gallery).to_have_count(0)
    expect(detail).to_be_visible()
    expect(preview).to_be_focused()
    print("PASS Escape closes only the top dialog")

    page.keyboard.press("Enter")
    zoom = gallery.get_by_role("button", name="放大图片")
    close = gallery.get_by_role("button", name="关闭")
    expect(zoom).to_be_focused()
    for key, target in [("Shift+Tab", close), ("Tab", zoom), ("Tab", close), ("Tab", zoom)]:
        page.keyboard.press(key)
        expect(target).to_be_focused()
    close.click()
    expect(preview).to_be_focused()
    page.keyboard.press("Escape")
    expect(detail).to_have_count(0)
    expect(entry).to_be_focused()
    print("PASS Tab loop and focus return to the asynchronous opener")

    monitor_draft(page)
    assert not errors, errors
    page.close()


def monitor_draft(page: Page) -> None:
    page.get_by_role("button", name="管理网页监控").click()
    page.get_by_text("新建监控", exact=True).click()
    page.get_by_label("网页地址").fill("https://article.test")
    draft = page.get_by_label("关注内容")
    draft.fill("保留我的草稿")
    trigger = page.get_by_role("button", name="设置后台处理")
    trigger.click()
    settings = page.get_by_role("dialog", name="资讯后台处理")
    expect(settings).to_be_visible()
    # 跳过尚不能提交的保存按钮，仍然保留原生单选组的键盘导航。
    page.keyboard.press("Shift+Tab")
    expect(settings.get_by_role("button", name="取消")).to_be_focused()
    page.keyboard.press("Shift+Tab")
    expect(settings.get_by_role("radio", checked=True)).to_be_focused()
    page.keyboard.press("Escape")
    expect(trigger).to_be_focused()
    expect(draft).to_have_value("保留我的草稿")
    print("PASS opening background settings preserves the monitor draft")


if __name__ == "__main__":
    with sync_playwright() as pw:
        chromium = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"), args=["--disable-background-networking"])
        try:
            exercise(chromium)
        finally:
            chromium.close()
