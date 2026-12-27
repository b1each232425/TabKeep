"""在隔离数据库上验证阅读页、筛选、撤销及两个阅读清单，不连接外部站点。"""

import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from fastapi.testclient import TestClient
from playwright.sync_api import Page, Route, expect, sync_playwright

BACKEND = Path(__file__).resolve().parents[1] / "backend"
sys.path.insert(0, str(BACKEND))
from main import app
from services import storage
from services.news import db
from tests.helpers import IsolatedBackendState


def seed() -> None:
    now = datetime.now(timezone.utc).replace(microsecond=0)
    for source, kind, count in [("daily", "rss", 65), ("blog", "rss", 1), ("monitor", "web_monitor", 1)]:
        url = f"https://{source}.example.org/"
        db.create_source(source, url + "feed", source, now.isoformat(), kind)
        rows = []
        for i in range(count):
            key = f"{source}-{i}"
            body = "这是一段用于验证阅读进度的正文。" * 250 if i == 1 else "普通文章"
            if source != "daily" or i >= 62:
                body = "跨页检索样本"
            age = timedelta(days=40) if i == 64 else timedelta(minutes=i)
            if source != "daily":
                age = timedelta(days=1)
            rows.append(dict(id=key, dedupe_key=key, title=key, content=body, author=None,
                             url=url + str(i), published_at=(now - age).isoformat()))
        db.complete_fetch(source, None, None, None, now.isoformat(), rows)


def exercise(page: Page, client: TestClient) -> None:
    errors: list[str] = []
    page.on("pageerror", lambda exc: errors.append(str(exc)))

    def reply(route: Route) -> None:
        req = route.request
        url = urlsplit(req.url)
        path = url.path
        if url.hostname != "localhost":
            errors.append("外部请求 " + url.netloc)
            return route.abort()
        if path.startswith("/reader/"):
            return route.fulfill(path=BACKEND / "web_static" / (path[8:] or "index.html"))
        if path == "/news/items/search":
            assert "q" not in parse_qs(url.query) and req.post_data_json == {"q": "跨页检索"}
        if not path.startswith(("/news/items", "/news/sources", "/news/reading-progress", "/news/shelf/",
                                "/news/mark-read", "/news/interests/events")):
            return route.fulfill(json={})
        response = client.request(req.method, path + "?" + url.query, content=req.post_data_buffer,
                                  headers={"Content-Type": "application/json"})
        if response.status_code >= 400:
            errors.append(f"{req.method} {path} {response.status_code} {response.text[:200]}")
        route.fulfill(status=response.status_code, body=response.content, content_type="application/json")

    page.route("**/*", reply)
    page.goto("http://localhost/reader/")
    rows = page.locator(".reader-item-row-button")
    heading = page.locator(".reader-detail-article h2")
    search = page.get_by_role("searchbox", name="搜索资讯全文")
    expect(rows).to_have_count(50)
    expect(heading).to_have_text("daily-0")
    search.press("f")
    expect(search).to_have_value("f")
    search.fill("跨页检索")
    expect(rows).to_have_count(4)
    expect(rows.first).to_contain_text("daily-62")
    page.get_by_role("button", name="筛选", exact=True).click()
    dialog = page.get_by_role("dialog")
    dialog.get_by_label("订阅来源").select_option("daily")
    dialog.get_by_label("阅读状态").select_option("unread")
    dialog.get_by_label("起始日期").fill("2030-01-02")
    dialog.get_by_label("截止日期").fill("2030-01-01")
    expect(dialog.get_by_text("应用筛选")).to_be_disabled()
    dialog.get_by_text("最近 7 天").click()
    for width in (375, 862, 1440):
        page.set_viewport_size(dict(width=width, height=840))
        assert dialog.locator("form").evaluate("e=>e.scrollWidth<=e.clientWidth+1"), width
    dialog.get_by_text("应用筛选").click()
    expect(rows).to_have_count(2)
    for width in (375, 862, 1440):
        page.set_viewport_size(dict(width=width, height=840))
        assert page.locator(".reader-feed-heading").evaluate("e=>e.scrollWidth<=e.clientWidth+1"), width
    page.get_by_text("匹配项标为已读").click()
    expect(page.get_by_text("没有符合条件的资讯")).to_be_visible()
    assert client.get("/news/items?readOnly=true").json()["total"] == 2
    page.get_by_role("button", name="撤销批量已读").click()
    expect(rows).to_have_count(2)
    assert client.get("/news/items?readOnly=true").json()["total"] == 0
    page.get_by_role("button", name="筛选", exact=True).click()
    dialog.get_by_text("重置条件").click()
    dialog.get_by_text("应用筛选").click()
    search.fill("")
    expect(rows).to_have_count(50)
    rows.last.click()
    page.keyboard.press("ArrowDown")
    expect(heading).to_have_text("daily-50")
    rows.nth(2).click()
    page.keyboard.press("ArrowUp")
    expect(heading).to_have_text("daily-1")
    page.keyboard.press("f")
    expect(page.locator('[data-save="favorites"]')).to_have_text("已收藏")
    page.keyboard.press("l")
    expect(page.locator('[data-save="later"]')).to_have_text("已加入稍后再看")
    detail = page.locator(".reader-detail-panel")
    detail.evaluate("el => el.scrollTop = (el.scrollHeight-el.clientHeight)*.5")
    page.wait_for_function("()=>document.querySelector('.reader-detail-panel').scrollTop > 0")
    for label in ("我的收藏", "稍后再看"):
        page.locator(".reader-sidebar").get_by_text(label, exact=True).click()
        page.locator(".shelf-open").click()
        expect(dialog.locator(".reader-detail-article h2")).to_have_text("daily-1")
        expect(dialog.locator(".reader-item-content")).to_contain_text("阅读进度")
        page.wait_for_function("""() => {const e=document.querySelector('.shelf-article')
            return e && Math.abs(e.scrollTop/(e.scrollHeight-e.clientHeight)-.5)<.02}""", timeout=3500)
        page.keyboard.press("Escape")
        expect(dialog).to_have_count(0)
    assert len(page.context.pages) == 1 and not errors, errors
    print("PASS feed tools: search, filters, undo, keys, paging, favorites and later")


if __name__ == "__main__":
    workspace = IsolatedBackendState("news-feed-ui-" + str(os.getpid()))
    workspace.setup()
    try:
        db.init_db()
        seed()
        storage._state["apiToken"] = "feed-ui-token"
        client = TestClient(app, headers={"X-TabKeep-Token": "feed-ui-token"})
        try:
            with sync_playwright() as pw:
                browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
                exercise(browser.new_page(viewport=dict(width=1440, height=840)), client)
                browser.close()
        finally:
            client.close()
    finally:
        workspace.teardown()
