"""虚拟时钟验证阅读与看板切后台后的计时、上报和恢复，全程使用离线数据。"""

import os
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import Browser, Page, Route, expect, sync_playwright


ROOT = Path(os.getenv("TABKEEP_BOARD_TEST_STATIC", Path(__file__).resolve().parents[1] / "backend/web_static"))
CHARTS = "weibo zhihu baidu bilibili toutiao tieba v2ex hn douban hupu ithome sspai github juejin 36kr thepaper cls".split()
TWO_HOURS = 2 * 60 * 60 * 1000


def fixture(browser: Browser, board: bool, errors: list[str]) -> Page:
    page = browser.new_page(viewport={"width": 1440, "height": 850})
    page.set_default_timeout(4000)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.clock.install(time="2025-01-01T00:00:00Z")
    page.clock.pause_at("2025-01-01T00:00:01Z")
    page.add_init_script("""
        window.hidden = location.search === "?view=board"
        window.focused = true
        document.hasFocus = () => focused
        Object.defineProperty(document, "hidden", { get: () => hidden })
        window.hide = value => { hidden = value; document.dispatchEvent(new Event("visibilitychange")) }
        window.setFocus = value => { focused = value; window.dispatchEvent(new Event(value ? "focus" : "blur")) }
        window.ticks = 0
        const original = window.setInterval
        window.setInterval = (fn, delay, ...args) => original(() => {
          if (delay === 1000) ticks++
          fn(...args)
        }, delay)
        window.charts = []
        window.events = []
        const request = window.fetch
        window.fetch = (path, options) => {
          if (path.startsWith("/news/charts")) charts.push(path)
          // 模拟已返回、但仍在解析中的慢请求，即使页面切换也会给出结果。
          if (window.hold && path === "/news/charts/weibo?refresh=true") {
            window.hold = false
            window.pending = options.signal
            return new Promise(resolve => {
              window.finish = title => resolve(Response.json({ updated: 1700000001, stale: false,
                items: [{id: "weibo", rank: 1, title, url: "https://example.invalid/weibo"}] }))
            })
          }
          if (path === "/news/interests/events") {
            for (const e of JSON.parse(options.body).events) events.push(e.itemId + ":" + e.eventType)
          }
          return request(path, options)
        }
    """)

    def respond(route: Route) -> None:
        url = urlsplit(route.request.url)
        path = url.path
        if path.startswith("/reader/"):
            return route.fulfill(path=ROOT / (path.removeprefix("/reader/") or "index.html"))
        if path == "/news/sources":
            source = dict(id="rss", sourceType="rss", title="测试资讯", isActive=True, itemCount=2)
            return route.fulfill(json=dict(items=[source], totalItemCount=2))
        if path == "/news/items":
            rows = [dict(id=str(i), sourceId="rss", sourceType="rss", sourceTitle="测试资讯", title=f"文章 {i}",
                         content="正文。" * (1200 if i else 1), fetchedAt="2025-01-01T00:00:00Z",
                         isRead=True, readingProgress=0) for i in range(2)]
            return route.fulfill(json=dict(items=rows, total=2, limit=50, offset=0, view="latest"))
        if path == "/news/reading-progress":
            return route.fulfill(json=dict(item=None))
        if path.startswith("/news/reading-progress/"):
            return route.fulfill(json=dict(isRead=True, readingProgress=1))
        if path == "/news/charts":
            return route.fulfill(json=[dict(id=key, title=key) for key in CHARTS])
        if path.startswith("/news/charts/"):
            key = path.split("/")[-1]
            if url.query == "refresh=true":
                return route.fulfill(status=200, body="<html>临时错误</html>")
            item = dict(id=key, title=("历史 " if url.query else "") + key, rank=1, url=f"https://example.invalid/{key}")
            return route.fulfill(json=dict(items=[item], updated=1700000000, stale=False))
        return route.fulfill(json={})

    page.route("**/*", respond)
    page.goto("https://reader.test/reader/" + ("?view=board" if board else ""))
    return page


def reading(browser: Browser) -> None:
    errors: list[str] = []
    page = fixture(browser, False, errors)
    page.locator('[data-reader-id="1"]').click()
    page.clock.run_for(2000)
    page.evaluate("hide(true); ticks = 0")
    page.clock.run_for(10000)
    hidden = page.evaluate("ticks")
    assert page.evaluate("events") == []
    page.evaluate("hide(false); hide(false)")
    page.clock.run_for(1100)
    assert page.evaluate("events") == ["1:reader_select"]
    page.evaluate("setFocus(false); ticks = 0")
    page.clock.run_for(10000)
    blurred = page.evaluate("ticks")
    page.evaluate("setFocus(true); setFocus(true)")
    page.clock.run_for(13200)
    assert page.evaluate("events") == ["1:reader_select", "1:reader_read"], page.evaluate("events")
    page.clock.run_for(28000)
    page.evaluate("ticks = 0")
    page.clock.run_for(60000)
    idle = page.evaluate("ticks")
    print("Article ticks while hidden, blurred, idle:", hidden, blurred, idle)
    panel = page.locator(".reader-detail-panel")
    scroll = "el => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll')) }"
    # 后台排版变化造成的滚动不能被当成用户读到底部，也不能让闲置的计时器重新启动。
    page.evaluate("hide(true)")
    panel.evaluate(scroll)
    page.evaluate("hide(false)")
    page.clock.run_for(30000)
    assert page.evaluate("events") == ["1:reader_select", "1:reader_read"], page.evaluate("events")
    panel.evaluate(scroll)
    page.clock.run_for(30000)
    expected = ["1:reader_select", "1:reader_read", "1:reader_deep_read"]
    assert page.evaluate("events") == expected, page.evaluate("events")
    page.locator('[data-reader-id="0"]').click()
    page.evaluate("document.body.appendChild(document.createElement('dialog')).showModal()")
    page.clock.run_for(5000)
    assert page.evaluate("events") == expected
    page.evaluate("document.querySelector('dialog[open]').remove()")
    page.clock.run_for(8100)
    assert page.evaluate("events") == expected + ["0:reader_select", "0:reader_read"]
    assert not errors, errors
    assert (hidden, blurred, idle) == (0, 0, 0)
    page.close()


def board(browser: Browser) -> None:
    errors: list[str] = []
    page = fixture(browser, True, errors)
    expect(page.locator(".news-board")).to_be_visible()
    page.clock.fast_forward(10000)
    initial = page.evaluate("charts.length")
    page.evaluate("hide(false); hide(false)")
    expect(page.locator(".board-card li")).to_have_count(len(CHARTS))
    print("Board requests before and after becoming visible:", initial, page.evaluate("charts.length"))
    assert page.evaluate("charts.length") == len(CHARTS) + 1
    page.clock.fast_forward(TWO_HOURS - 12000)
    page.evaluate("hide(true); hide(false)")
    assert page.evaluate("charts.length") == len(CHARTS) + 1
    page.evaluate("hide(true)")
    page.clock.fast_forward(3 * TWO_HOURS)
    assert page.evaluate("charts.length") == len(CHARTS) + 1
    page.evaluate("hide(false); hide(false)")
    expect(page.locator(".board-card footer span").filter(has_text="更新")).to_have_count(len(CHARTS))
    assert page.evaluate("charts.length") == 2 * len(CHARTS) + 1
    # 网关返回非 JSON 时仍应保留旧榜单。
    first = page.locator(".board-card").first
    first.get_by_title("刷新此榜单").click()
    expect(first.locator(".board-warning")).to_be_visible()
    assert page.evaluate("charts.at(-1)") == "/news/charts/weibo?refresh=true"
    assert first.locator("li").count() == 1, first.inner_text()
    # 在途刷新不会因隐藏和恢复而重复发起。
    page.evaluate("window.hold = true")
    first.get_by_title("刷新此榜单").click()
    expect(first.locator("footer")).to_contain_text("刷新中")
    page.evaluate("hide(true); hide(false); finish('更新完成')")
    expect(first.locator("li a")).to_have_text("更新完成")
    assert page.evaluate("charts.length") == 2 * len(CHARTS) + 3
    # 从最新切到历史时取消上一个请求，迟到的结果不能覆盖历史，历史榜单不轮询。
    page.evaluate("window.hold = true")
    first.get_by_title("刷新此榜单").click()
    expect(first.locator("footer")).to_contain_text("刷新中")
    page.get_by_label("热榜日期").select_option(index=1)
    expect(first.locator("li a")).to_have_text("历史 weibo")
    assert page.evaluate("pending.aborted")
    page.evaluate("finish('已过期')")
    page.clock.fast_forward(TWO_HOURS + 1000)
    page.evaluate("hide(true); hide(false)")
    expect(first.locator("li a")).to_have_text("历史 weibo")
    assert page.evaluate("charts.length") == 3 * len(CHARTS) + 4
    assert not errors, errors
    assert initial == 0
    page.close()


if __name__ == "__main__":
    with sync_playwright() as pw:
        chromium = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        try:
            reading(chromium)
            board(chromium)
        finally:
            chromium.close()
