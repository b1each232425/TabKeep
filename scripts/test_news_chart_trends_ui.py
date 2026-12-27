"""离线验证热榜排名对比及搜索、舆情入口，无真实账号或平台请求。"""

import os
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import Browser, Route, expect, sync_playwright

ROOT = Path(os.getenv("TABKEEP_BOARD_TEST_STATIC", Path(__file__).resolve().parents[1] / "backend/web_static"))
URL = "https://reader.test/reader/?view=board"
HEADING = "新一代芯片发布"


def exercise(browser: Browser) -> None:
    page = browser.new_page(viewport={"width": 1440, "height": 850})
    page.set_default_timeout(5000)
    errors: list[str] = []
    requests: list[str] = []
    queries: list[str] = []
    comparisons: list[dict] = []
    platforms = {"weibo": "微博热搜", "baidu": "百度热搜", "zhihu": "知乎热榜"}
    rows = [
        dict(platform=platform, title=HEADING, updated=1700000000, url=f"https://example.test/{platform}",
             ranks=[None, None, index + 1, 0, None, 3, index + 1])
        for index, platform in enumerate(platforms)
    ]

    def respond(route: Route) -> None:
        path = urlsplit(route.request.url).path
        requests.append(path)
        if path.startswith("/reader/"):
            route.fulfill(path=ROOT / (path.removeprefix("/reader/") or "index.html"))
        elif path == "/news/sources":
            route.fulfill(json={"items": [], "totalItemCount": 0})
        elif path == "/news/charts":
            route.fulfill(json=[dict(id=key, title=value) for key, value in platforms.items()])
        elif path.startswith("/news/charts/"):
            platform = path.split("/")[-1]
            item = dict(id=platform + "1", rank=1, title=f"#{HEADING}#", url=f"https://example.test/{platform}")
            route.fulfill(json={"items": [item], "updated": 1700000000, "stale": False})
        elif path == "/news/chart-trends":
            comparisons.append(route.request.post_data_json)
            shown = rows if "focus" not in comparisons[-1] else [
                rows[0], {**rows[1], "ranks": rows[1]["ranks"][:-1] + [0]},
                {**rows[2], "ranks": rows[2]["ranks"][:-1] + [None]},
            ]
            route.fulfill(json={
                "days": [f"2023-11-{i:02d}" for i in range(8, 15)],
                "topics": [{"title": HEADING, "platforms": shown}], "recordedPlatforms": len(platforms),
            })
        elif path == "/news/topic-search":
            payload = route.request.post_data_json
            provider = payload["providers"][0]
            queries.append(payload["query"])
            item = dict(key=provider, title=HEADING, content="内容", provider=provider,
                        providerTitle="平台", url=f"https://example.test/{provider}")
            route.fulfill(json={
                "query": queries[-1], "items": [item], "states": [], "commentTaskId": None, "nextCursor": None,
            })
        elif path == "/news/sources/health":
            route.fulfill(json={"items": []})
        else:
            route.fulfill(json={})

    page.on("pageerror", lambda error: errors.append(str(error)))
    page.route("**/*", respond)
    page.goto(URL)
    first = page.locator(".board-card li").first
    expect(page.locator(".board-card li")).to_have_count(len(platforms))
    assert not queries and not comparisons
    loads = sum(path.startswith("/news/charts/") for path in requests)
    page.get_by_role("button", name="跨平台热点", exact=True).click()
    expect(page.locator(".board-topic-ranks a")).to_have_count(3)
    expect(page.locator(".board-topic-ranks a").first).to_contain_text("第 1 名")
    page.get_by_text("近 7 天排名").click()
    expect(page.locator(".board-history tbody tr")).to_have_count(7)
    expect(page.locator(".board-history")).to_contain_text("未上榜")
    expect(page.locator(".board-history")).to_contain_text("无记录")
    for width in (375, 860, 1440):
        page.set_viewport_size({"width": width, "height": 830})
        for selector in (".news-board", ".tk-dialog-content"):
            assert page.locator(selector).evaluate("el => el.scrollWidth <= el.clientWidth + 1"), (width, selector)
    page.keyboard.press("Escape")
    first.locator(".board-topic-trends").click()
    expect(page.locator(".board-history")).to_be_visible()
    expect(page.locator(".board-topic-ranks a")).to_have_count(1)
    expect(page.locator(".board-history tbody tr").last).to_contain_text("无记录")
    assert comparisons[-1]["focus"] == {"platform": "weibo", "id": "weibo1", "updated": 1700000000}
    assert sum(path.startswith("/news/charts/") for path in requests) == loads
    assert not queries
    page.locator(".board-search-actions").get_by_text("舆情分析").click()
    expect(page.locator("#topic-search-query")).to_have_value(HEADING)
    expect(page.locator(".topic-analysis[open]")).to_have_count(1)
    assert queries and set(queries) == {HEADING}
    page.goto(URL)
    first.hover()
    first.locator('[title="跨平台搜索"]').click()
    expect(page.locator("#topic-search-query")).to_have_value(HEADING)
    expect(page.locator(".topic-analysis:not([open])")).to_have_count(1)
    assert "/news/topic-analysis" not in requests
    assert not errors, errors
    print("PASS board trends, viewport and search handoffs")


if __name__ == "__main__":
    with sync_playwright() as pw:
        chromium = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        try:
            exercise(chromium)
        finally:
            chromium.close()
