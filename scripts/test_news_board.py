"""Exercise the built news board without touching the user's subscriptions."""
import os
from pathlib import Path
from urllib.parse import urlsplit, parse_qs
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1] / "backend/web_static"
ids = "weibo zhihu baidu bilibili toutiao tieba v2ex hn douban hupu ithome sspai github juejin 36kr thepaper cls".split()
platforms = [dict(id=ids[i], title=name) for i, name in enumerate(
    ["微博热搜", "知乎热榜", "百度热搜", "哔哩哔哩排行榜", "今日头条热榜", "贴吧热议榜", "V2EX 热门", "Hacker News",
     "豆瓣讨论精选", "虎扑步行街热帖", "IT之家日榜", "少数派热门文章", "GitHub Trending", "掘金热榜",
     "36氪 24小时热榜", "澎湃新闻热榜", "财联社热门文章"])]
requested = []


def respond(route):
    url = urlsplit(route.request.url)
    requested.append(url.path)
    if url.path.startswith("/reader/"):
        return route.fulfill(path=root / (url.path[8:] or "index.html"))
    if url.path == "/news/sources":
        if route.request.method == "POST":
            return route.fulfill(json={"source":{"id":"example","title":"test"}})
        return route.fulfill(json=dict(items=[], totalItemCount=0))
    if url.path.startswith("/news/shelf/"):
        return route.fulfill(json=[] if route.request.method=="GET" else {"saved":1})
    if url.path == "/news/charts":
        return route.fulfill(json=platforms)
    if url.path.endswith("/read-later"):
        return route.fulfill(json={"saved": 1})
    if url.path.startswith("/news/charts/"):
        return route.fulfill(json=dict(updated=1700000000, stale=False, items=[
            dict(id=str(i), title=f"第 {i+1} 个话题", url=f"https://example.org/story/{i}",
                 rank=i+1, previous=i+3, heat=12345, unit="阅读")
            for i in range(20)]))
    return route.fulfill(json={})


with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
    page = browser.new_page(viewport={"width": 1500, "height": 900})
    page.set_default_timeout(4000)
    page.on("pageerror", lambda e: print(e))
    page.route("**/*", respond)
    page.goto("http://localhost/reader/?view=board")
    cards = page.locator(".board-card")
    page.locator(".board-card li").nth(169).wait_for()
    assert cards.count() == 17
    assert cards.first.locator(".rank-up").first.inner_text() == "↑2"
    page.get_by_label("看板列数").select_option("3")
    page.get_by_role("button",name="综合",exact=True).click()
    assert cards.count() == 4
    page.get_by_role("button",name="全部",exact=True).click()
    with page.expect_request("**/news/charts/weibo?day=*"):
        page.get_by_label("热榜日期").select_option(index=1)
    page.get_by_label("热榜日期").select_option("")
    assert "/news/items" not in requested
    assert cards.first.locator("li a").first.get_attribute("href") == "https://example.org/story/0"
    cards.first.locator("li").first.hover()
    cards.first.locator(".board-save").first.click()
    page.locator('[title="已加入稍后再看"]').wait_for()
    cards.first.get_by_text("查看全部").click()
    assert cards.first.locator("li").count() == 20
    with page.expect_request("**/news/charts/weibo?refresh=true"):
        cards.first.locator('[title="刷新此榜单"]').click()
    cards.first.locator(".board-grip").drag_to(cards.nth(1))
    assert cards.first.locator("strong").inner_text() == "知乎热榜"
    cards.first.locator(".board-name").click()
    page.get_by_text("管理平台").click()
    page.locator(".board-choice").last.click()
    page.get_by_text("保存（16）").click()
    page.reload()
    cards.nth(6).wait_for()
    assert cards.first.locator(".board-name").get_attribute("aria-expanded") == "false"
    for width in (1500, 860, 375):
        page.set_viewport_size({"width": width, "height": 850})
        assert page.locator(".news-board").evaluate("b=>b.scrollWidth<=b.clientWidth"), width
    assert cards.count() == 16
    assert cards.first.locator("strong").inner_text() == "知乎热榜"
    page.set_viewport_size({"width": 1500, "height": 900})
    page.get_by_text("订阅源市场",exact=True).click()
    page.locator(".market-grid article").first.wait_for()
    assert page.locator(".market-grid article").count() >= 60
    page.get_by_role("button", name="游戏", exact=True).click()
    page.get_by_text("游研社", exact=True).wait_for()
    assert page.locator(".market-grid article").count() >= 8
    page.get_by_role("button", name="全部", exact=True).click()
    page.get_by_label("搜索站点或域名").fill("github")
    assert page.locator(".market-grid article").count() == 1
    page.locator(".market-grid button").click()
    page.get_by_text("已订阅",exact=True).wait_for()
    data = b'<opml><body><outline><outline xmlUrl="https://example.org/rss"/><outline xmlUrl="https://example.org/rss"/><outline xmlUrl="javascript:void(0)"/></outline></body></opml>'
    toggle = page.get_by_text("导入与导出", exact=True)
    toggle.click()
    assert page.get_by_role("button", name="导出订阅列表").is_disabled()
    page.keyboard.press("Escape")
    assert not page.get_by_text("导入订阅列表", exact=True).is_visible()
    toggle.click()
    with page.expect_file_chooser() as chooser:
        page.get_by_role("button", name="导入订阅列表").click()
    chooser.value.set_files(dict(name="test.opml",mimeType="application/xml",buffer=data))
    page.get_by_text("订阅（1）",exact=True).click()
    page.get_by_text("我的收藏",exact=True).click()
    page.locator(".news-library h2").filter(has_text="我的收藏").wait_for()
    browser.close()
    print("PASS public charts without subscriptions")
