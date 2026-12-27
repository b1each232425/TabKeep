"""在隔离页面验证阅读流程，禁止访问真实资讯库、账号和模型。"""
import os
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import Browser, Route, expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1] / "backend/web_static"


def exercise(browser: Browser, overlap: str = "") -> None:
    page = browser.new_page(viewport={"width": 1440, "height": 850})
    page.set_default_timeout(5000)
    errors: list[str] = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    writes: list[str] = []
    offsets: list[int] = []
    delayed: list[tuple[Route, dict[str, Any]]] = []
    delayed_writes: list[Route] = []
    source = dict(id="rss", sourceType="rss", title="测试周刊", isActive=True, itemCount=5,
                  createdAt="2025-11-01T12:00:00Z", lastCheckedAt="2025-12-01T12:00:00Z",
                  lastSuccessAt="2025-11-12T08:00:00Z", lastError="连接超时", url="https://example.test/rss")
    sources = [source, {**source, "id": "paused", "isActive": False},
               {**source, "id": "recent", "lastSuccessAt": "2025-11-30T12:00:00Z"},
               {**source, "id": "monitor", "sourceType": "web_monitor"}]
    content = "\n".join(f"## 第{i}节\n" + ("这是资讯阅读器的测试段落，带有标点。"*50) for i in range(1, 6))
    rows: list[dict[str, Any]] = [
        dict(id=str(i), sourceId="rss", sourceType="rss", sourceTitle="测试周刊", title=f"文章 {i}",
             url=f"https://example.test/{i}", content=content if i == 1 else ("没有小标题的正文。" * 180 if i == 2 else "短内容"),
             fetchedAt="2025-10-01T10:00:00Z", isRead=i == 0, readingProgress=0) for i in range(5)
    ]
    last: dict[str, Any] | None = None

    def reply(route: Route) -> None:
        nonlocal last
        url = urlsplit(route.request.url)
        path = url.path
        if path.startswith("/reader/"):
            return route.fulfill(path=ROOT / (path[8:] or "index.html"))
        if route.request.method != "GET":
            writes.append(path)
        unread = [item for item in rows if not item["isRead"]]
        if path == "/news/sources":
            source["unreadCount"] = len(unread)
            return route.fulfill(json=dict(items=sources, totalItemCount=len(rows), unreadCount=len(unread)))
        if path in ("/news/items", "/news/items/search"):
            query = parse_qs(url.query)
            offset = int(query["offset"][0])
            filtered = query.get("unreadOnly") == ["true"]
            data = unread if filtered else rows
            if path.endswith("/search"):
                data = [row for row in data if route.request.post_data_json["q"] in row["title"]]
            elif filtered:
                offsets.append(offset)
            count = sum(not row["isRead"] for row in data)
            result = dict(items=data[offset:offset+2], total=len(data), unreadCount=count,
                          offset=offset, limit=2, view=query["view"][0])
            if overlap and filtered and offset == 2 and len(offsets) == 2:
                delayed.append((route, result))
                return
            return route.fulfill(json=result)
        if path == "/news/reading-progress":
            return route.fulfill(json=dict(item=last))
        if path.startswith("/news/reading-progress/"):
            assert route.request.method == "PUT"
            body = route.request.post_data_json
            assert body["markRead"] and 0 <= body["progress"] <= 1
            last = rows[int(path.split("/")[-1])]
            last.update(isRead=True, readingProgress=body["progress"])
            if overlap == "write-pending":
                delayed_writes.append(route)
                return
            return route.fulfill(json=dict(isRead=True, readingProgress=body["progress"]))
        if path == "/news/mark-read":
            assert "web_monitor" not in route.request.post_data_json["sourceTypes"]
            for row in unread:
                row["isRead"] = True
            return route.fulfill(json=dict(markedCount=len(unread)))
        return route.fulfill(json={})

    page.route("**/*", reply)
    page.goto("http://localhost/reader/")
    detail = page.locator(".reader-detail-article h2")
    panel = page.locator(".reader-detail-panel")
    expect(detail).to_have_text("文章 0")
    filter_read = page.get_by_role("checkbox", name="仅看未读")
    expect(page.locator(".reading-actions")).to_contain_text("4")
    page.get_by_role("button", name="订阅异常").click()
    expect(page.locator(".reading-failure-list section")).to_have_count(1)
    expect(page.get_by_role("dialog")).to_contain_text("连接超时")
    page.keyboard.press("Escape")
    filter_read.check()
    expect(detail).to_have_text("文章 1")
    assert not writes
    if overlap:
        with page.expect_request("**/news/items?*offset=2*"):
            page.get_by_role("button", name="加载更多").click()
    with page.expect_request("**/news/reading-progress/1"):
        page.locator(".reader-item-row-button").first.click()
    if overlap == "write-pending":
        # 后端已写入，但翻页结果比已读回执更早到达。
        pending, result = delayed.pop()
        result.update(items=rows[4:], total=3, unreadCount=3)
        with page.expect_response("**/news/items?*offset=2*"):
            pending.fulfill(json=result)
        page.evaluate("() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))")
        expect(page.locator(".reader-item-row h3")).to_have_text(["文章 1", "文章 2"])
        delayed_writes.pop().fulfill(json=dict(isRead=True, readingProgress=0))
    expect(page.locator(".reading-actions")).to_contain_text("3")
    expect(detail).to_have_text("文章 1")
    if overlap:
        # 同一个翻页请求，后端可能在已读写入前或写入后才取得该页。
        if delayed:
            pending, result = delayed.pop()
            if overlap == "after":
                result.update(items=rows[4:], total=3, unreadCount=3)
            pending.fulfill(json=result)
        expect(page.get_by_role("button", name="正在加载")).to_have_count(0)
        expect(page.locator(".reader-item-row h3")).to_have_text(["文章 2", "文章 3", "文章 4"])
        expect(page.locator(".reading-actions")).to_contain_text("3")
        expect(page.locator(".reader-tree-all").filter(has_text="全部来源")).to_contain_text("3 未读")
        expect(detail).to_have_text("文章 1")
        assert offsets == [0, 2, 1], offsets
        assert not errors, errors
        page.close()
        print("PASS concurrent unread pagination", overlap)
        return
    expect(page.locator(".reader-item-row")).to_have_count(1)
    page.get_by_role("button", name="加载更多").click()
    expect(page.locator(".reader-item-row h3")).to_have_text(["文章 2", "文章 3", "文章 4"])
    assert offsets == [0, 1], offsets
    expect(page.locator(".reader-tree-all").filter(has_text="全部来源")).to_contain_text("3 未读")
    page.locator(".reading-guide summary").click()
    page.get_by_role("button", name="第3节").click()
    expect(page.locator(".reading-body h3").nth(2)).to_be_focused()
    with page.expect_response(lambda r: r.url.endswith("/reading-progress/1")):
        panel.evaluate("e => e.scrollTop = 0.48 * (e.scrollHeight - e.clientHeight)")
    assert last is not None and abs(last["readingProgress"] - .48) < .01, last and last["readingProgress"]
    page.reload()
    expect(detail).to_have_text("文章 0")
    page.locator(".reading-resume").click()
    expect(detail).to_have_text("文章 1")
    page.wait_for_function("""() => {const el=document.querySelector('.reader-detail-panel')
        return Math.abs(el.scrollTop/(el.scrollHeight-el.clientHeight) - .48) < .01}""")
    for width in (1440, 1024, 862, 800, 375):
        page.set_viewport_size(dict(width=width, height=810))
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), width
        for area in (".reader-workspace", ".reader-feed-heading", ".reader-detail-panel"):
            assert page.locator(area).evaluate("e => e.scrollWidth <= e.clientWidth + 1"), (width, area)
    page.set_viewport_size(dict(width=1440, height=850))
    page.get_by_role("searchbox", name="搜索资讯全文").fill("文章")
    expect(page.get_by_role("button", name="全部标为已读")).to_have_count(0)
    page.get_by_role("searchbox", name="搜索资讯全文").fill("")
    filter_read.check()
    search = page.get_by_role("searchbox", name="搜索资讯全文")
    search.fill("文章 2")
    expect(page.locator(".reader-item-row-button")).to_have_count(1)
    expect(page.locator(".reader-item-row-button")).to_contain_text("文章 2")
    page.locator(".reader-item-row-button").first.click()
    expect(page.locator(".reading-actions")).to_contain_text("0")
    expect(detail).to_have_text("文章 2")
    page.locator(".reading-guide summary").click()
    assert page.get_by_role("navigation", name="文章目录").get_by_role("button").count() >= 2
    search.fill("")
    expect(page.locator(".reading-actions")).to_contain_text("2")
    page.get_by_role("button", name="全部标为已读").click()
    page.get_by_text("暂无未读资讯", exact=True).wait_for()
    page.get_by_role("button", name="查看全部资讯").click()
    expect(detail).to_have_text("文章 0")
    assert writes.count("/news/mark-read") == 1 and not errors, (writes, errors)
    print("Reading, unread pagination, resume, bulk marking, failure filtering and responsive checks OK")


def exercise_shelf(browser: Browser) -> None:
    page = browser.new_page(viewport={"width": 1440, "height": 850})
    page.set_default_timeout(5000)
    errors: list[str] = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    rows = [dict(url=f"https://example.test/{i}", title=f"清单文章 {i}", hasContent=True) for i in (1, 2)]
    delayed: list[Route] = []
    hold_refresh = False
    hold_delete = False

    def reply(route: Route) -> None:
        path = urlsplit(route.request.url).path
        if path.startswith("/reader/"):
            return route.fulfill(path=ROOT / (path[8:] or "index.html"))
        if path == "/news/sources":
            return route.fulfill(json=dict(items=[], totalItemCount=0))
        if path == "/news/shelf/article":
            delayed.append(route)
            return
        if path in ("/news/shelf/later", "/news/shelf/favorites"):
            deleting = route.request.method == "DELETE"
            if (deleting and hold_delete) or (not deleting and hold_refresh):
                delayed.append(route)
                return
            return route.fulfill(json={} if deleting else rows)
        return route.fulfill(json={})

    page.route("**/*", reply)
    page.goto("http://localhost/reader/?view=later")
    entries = page.locator(".shelf-open")
    remove = page.get_by_role("button", name="从列表移除")
    expect(entries).to_have_count(2)
    # 窗口重新聚焦时请求过的是移除前的列表。故意让旧列表最后到达。
    hold_refresh = True
    with page.expect_request("**/news/shelf/later"):
        page.evaluate("window.dispatchEvent(new Event('focus'))")
    remove.first.click()
    expect(entries).to_have_count(1)
    with page.expect_response("**/news/shelf/later"):
        delayed.pop().fulfill(json=rows)
    page.evaluate("() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))")
    expect(entries).to_have_count(1)
    expect(entries).to_contain_text("清单文章 2")

    hold_refresh = False
    page.locator(".reader-sidebar").get_by_text("我的收藏", exact=True).click()
    expect(entries).to_have_count(2)
    with page.expect_request("**/news/shelf/article"):
        entries.first.click()
    expect(remove.first).to_be_disabled()
    expect(remove.last).to_be_enabled()
    delayed.pop().fulfill(json=dict(item=None))
    expect(remove.first).to_be_enabled()
    hold_delete = True
    with page.expect_request("**/news/shelf/favorites"):
        remove.last.click()
    expect(entries.last).to_be_disabled()
    expect(remove.last).to_be_disabled()
    delayed.pop().fulfill(status=503, json={})
    expect(entries.last).to_be_enabled()
    expect(remove.last).to_be_enabled()
    expect(page.get_by_role("alert")).to_contain_text("移除失败")
    hold_delete = False
    remove.last.click()
    expect(page.locator(".shelf-line")).to_have_count(1)
    expect(page.get_by_role("alert")).to_have_count(0)
    assert not errors, errors
    page.close()
    print("PASS shelf refresh, removal, retry and concurrent opening")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        exercise_shelf(browser)
        exercise(browser, "after")
        exercise(browser, "before")
        exercise(browser, "write-pending")
        exercise(browser)
        browser.close()
