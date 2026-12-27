"""隔离验证阅读器跨页摘要、慢请求及后台暂停，不使用用户数据或网络。"""
import os
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import Browser, Route, expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1] / "backend/web_static"


def exercise(browser: Browser) -> None:
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    page.set_default_timeout(5000)
    page.clock.install()
    errors: list[str] = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    reads: list[int] = []
    polls: list[list[str]] = []
    delayed: list[Route] = []
    source = dict(id="rss", sourceType="rss", title="测试资讯", isActive=True, itemCount=52, unreadCount=52,
                  createdAt="2025-10-01T12:00:00Z", url="https://example.test/rss")
    rows: list[dict[str, Any]] = [
        dict(id=str(i), sourceId="rss", sourceType="rss", sourceTitle="测试资讯", title=f"文章 {i}",
             content=f"原文 {i}", fetchedAt="2025-10-01T12:00:00Z", isRead=False, readingProgress=0,
             agentStatus="pending" if i == 50 else "waiting_model" if i == 51 else None) for i in range(52)
    ]

    def reply(route: Route) -> None:
        url = urlsplit(route.request.url)
        path = url.path
        if path.startswith("/reader/"):
            return route.fulfill(path=ROOT / (path[8:] or "index.html"))
        if path == "/news/sources":
            return route.fulfill(json=dict(items=[source], totalItemCount=len(rows), unreadCount=len(rows)))
        if path == "/news/items":
            query = parse_qs(url.query)
            offset = int(query["offset"][0])
            reads.append(offset)
            return route.fulfill(json=dict(items=rows[offset:offset+50], total=len(rows), unreadCount=len(rows),
                                           limit=50, offset=offset, view="latest"))
        if path == "/news/items/processing":
            assert route.request.method == "POST"
            polls.append(route.request.post_data_json["ids"])
            if len(polls) == 1:
                delayed.append(route)
                return
            return route.fulfill(json=[dict(id="51", agentStatus="failed")])
        if path.startswith("/news/reading-progress/"):
            return route.fulfill(json=dict(isRead=True, readingProgress=.5))
        if path == "/news/reading-progress":
            return route.fulfill(json=dict(item=None))
        return route.fulfill(json={})

    def hide(hidden: bool) -> None:
        page.evaluate("""value => {
            Object.defineProperty(document, "hidden", { configurable: true, value })
            document.dispatchEvent(new Event("visibilitychange"))
        }""", hidden)

    page.route("**/*", reply)
    page.goto("http://localhost/reader/")
    expect(page.locator(".reader-item-row")).to_have_count(50)
    page.get_by_role("button", name="加载更多").click()
    expect(page.locator(".reader-item-row")).to_have_count(52)
    expect(page.locator(".reader-agent-status")).to_have_count(2)
    with page.expect_request("**/news/items/processing") as first:
        page.clock.fast_forward(8200)
    assert first.value.post_data_json == {"ids": ["50", "51"]}
    # 请求尚未返回时，继续阅读不能触发重复请求或被迟到的更新清除。
    row = page.locator('[data-reader-id="50"]')
    row.click()
    expect(row.locator(".reading-dot")).to_have_count(0)
    page.clock.fast_forward(8500)
    assert len(polls) == 1
    delayed.pop().fulfill(json=[dict(id="50", agentStatus="completed", agentSummary="第二页的摘要",
                                     agentHighlights=["要点"], translatedTitle="译文 50", translatedContent="已翻译"),
                                dict(id="51", agentStatus="waiting_model")])
    expect(page.locator(".reader-agent-summary")).to_contain_text("第二页的摘要")
    expect(row).to_have_attribute("aria-pressed", "true")
    expect(row.locator(".reading-dot")).to_have_count(0)
    expect(page.locator(".reader-agent-status")).to_have_text("等待配置模型")
    page.clock.fast_forward(9000)
    assert len(polls) == 1
    hide(True)
    page.clock.fast_forward(60000)
    assert len(polls) == 1
    with page.expect_request("**/news/items/processing"):
        hide(False)
    expect(page.locator(".reader-agent-status")).to_have_text("摘要生成失败")
    page.clock.fast_forward(60000)
    assert polls == [["50", "51"], ["51"]], polls
    assert reads == [0, 50], reads
    assert not errors, errors
    page.close()
    print("PASS cross-page summary, slow responses, read state, visibility and polling stop")


def exercise_races(browser: Browser, scenario: str) -> None:
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    page.set_default_timeout(4000)
    page.clock.install()
    errors: list[str] = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    polls: list[list[str]] = []
    writes: list[Route] = []
    count = 127 if scenario == "recovery" else 2
    rows = [
        dict(id=str(i), sourceId="rss", sourceType="rss", sourceTitle="测试资讯", title=f"文章 {i}",
             content=f"原文 {i}", fetchedAt="2025-10-01T12:00:00Z", isRead=False, readingProgress=0,
             agentStatus="pending" if i == 0 or scenario == "recovery" else None)
        for i in range(count)
    ]

    def reply(route: Route) -> None:
        url = urlsplit(route.request.url)
        path = url.path
        if path.startswith("/reader/"):
            return route.fulfill(path=ROOT / (path[8:] or "index.html"))
        if path == "/news/sources":
            source = dict(id="rss", sourceType="rss", title="测试资讯", isActive=True,
                          itemCount=count, unreadCount=count, createdAt="2025", url="https://example.test/rss")
            return route.fulfill(json=dict(items=[source], totalItemCount=count, unreadCount=count))
        if path == "/news/items":
            offset = int(parse_qs(url.query)["offset"][0])
            return route.fulfill(json=dict(items=rows[offset:offset+50], total=count, unreadCount=count,
                                           limit=50, offset=offset, view="latest"))
        if path == "/news/items/processing":
            ids = route.request.post_data_json["ids"]
            polls.append(ids)
            if scenario == "recovery":
                if len(polls) == 1:
                    return route.fulfill(status=503, json={})
                if len(polls) == 2:
                    return route.fulfill(json=[{}])
                if len(polls) == 3:
                    return route.fulfill(json=[dict(id=key, agentStatus="processing") for key in ids])
                return route.fulfill(status=401, json={"detail": "测试会话过期"})
            return route.fulfill(json=[dict(id="0", agentStatus="completed", agentSummary="新摘要")])
        if path.startswith("/news/reading-progress/"):
            writes.append(route)
            return
        if path == "/news/reading-progress":
            return route.fulfill(json=dict(item=None))
        return route.fulfill(json={})

    def tick(ms: int) -> None:
        page.clock.fast_forward(ms)
        page.evaluate("() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))")

    page.route("**/*", reply)
    page.goto("http://localhost/reader/")
    visible = page.locator(".reader-item-row")
    expect(visible).to_have_count(min(count, 50))
    if scenario == "recovery":
        for total in (100, count):
            page.get_by_role("button", name="加载更多").click()
            expect(visible).to_have_count(total)
        tick(8200)
        expected = [str(i) for i in range(100)]
        assert polls == [expected]
        tick(10000)
        assert len(polls) == 1, "服务尚未恢复时不应每 8 秒重复请求"
        tick(7000)
        assert polls == [expected, expected]
        tick(18000)
        assert len(polls) == 2
        expect(page.locator(".reader-agent-status")).to_have_count(count)
        tick(15000)
        assert polls == [expected] * 3
        tick(8500)
        assert polls[3] == [str(i) for i in range(100, count)]
        expect(page.locator("[data-session-expired]")).to_contain_text("测试会话过期")
        tick(120000)
        assert len(polls) == 4
        print("PASS transient failures back off, valid batches rotate, expired session stops polling")
    else:
        with page.expect_response("**/news/items?*unreadOnly=true*"):
            page.get_by_role("checkbox", name="仅看未读").check()
        with page.expect_request("**/news/reading-progress/0"):
            page.locator('[data-reader-id="0"]').click()
        tick(8200)
        summary = page.locator(".reader-agent-summary")
        expect(summary).to_contain_text("新摘要")
        writes.pop().fulfill(json=dict(isRead=True, readingProgress=.3))
        expect(visible).to_have_count(1)
        expect(summary).to_contain_text("新摘要")
        tick(30000)
        assert polls == [["0"]], polls
        print("PASS completed summary survives a late read receipt in unread-only mode")
    assert not errors, errors
    page.close()


if __name__ == "__main__":
    with sync_playwright() as pw:
        chrome = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        exercise(chrome)
        exercise_races(chrome, "unread")
        exercise_races(chrome, "recovery")
        chrome.close()
