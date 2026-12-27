"""Isolated topic analysis flow. No live account or model calls."""
import os
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import Route, sync_playwright

root = Path(__file__).resolve().parents[1] / "backend/web_static"
queries, calls, errors = [], [], []


def respond(route: Route) -> None:
    path = urlsplit(route.request.url).path
    if path.startswith("/reader/"):
        return route.fulfill(path=root / (path[8:] or "index.html"))
    if path == "/news/sources":
        return route.fulfill(json=dict(items=[], totalItemCount=0))
    if path == "/news/topic-search":
        provider = route.request.post_data_json["providers"][0]
        queries.append(provider)
        items = []
        names = {"local":"站点","tieba":"百度贴吧","zhihu":"知乎","xiaoheihe":"小黑盒"}
        if provider in names:
            items.append(dict(provider=provider, providerTitle=names[provider],
                              key=provider, title="更新介绍", content="说明", url="https://example.org",
                              author="隐藏作者"))
        states = [dict(provider=provider, title="微博", state="login_required", message="需登录")] if provider == "weibo" else []
        return route.fulfill(json=dict(query="更新", items=items, states=states,
                                       commentTaskId=provider if items and provider!="local" else None))
    if "/comments/" in path:
        key = path.split("/")[-1]
        limited = key=="xiaoheihe"
        return route.fulfill(json=dict(state="completed", items=[dict(key=key, state="limited" if limited else "completed",
            comments=[] if limited else [dict(key="1", author="用户", content="操作方便" if key == "tieba" else "操作繁琐",
                                               likeCount=12, url="https://example.org/reply")])]))
    if path == "/news/topic-analysis":
        calls.append(route.request.post_data_json)
        refs = [i for i,s in enumerate(calls[-1]["samples"],1) if s["kind"]=="评论"]
        return route.fulfill(json=dict(findings=[
            dict(kind="平台差异", view="用户讨论操作体验", refs=refs),
            dict(kind="争议", view="便捷性评价不同", refs=refs),
        ], sentiments={"正面": refs[:1], "中性": [], "负面": refs[1:]},
            keywords=[dict(term="操作", refs=refs)]))
    route.fulfill(json={})


with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
    page = browser.new_page()
    page.set_default_timeout(5000)
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.route("**/*", respond)
    page.goto("http://localhost/reader/?view=search")
    page.locator("#topic-search-query").fill("更新")
    page.locator("#topic-search-query").press("Enter")
    toggle = page.locator(".topic-analysis > summary")
    toggle.click()
    assert page.url.endswith("?view=search")
    assert page.locator(".topic-search-result-groups").is_visible()
    page.get_by_text("6 条摘录",exact=False).wait_for()
    page.locator(".sample-issues").get_by_text("访问受限",exact=True).wait_for()
    page.locator(".sample-issues").get_by_text("需登录",exact=True).wait_for()
    assert page.locator(".topic-leaders blockquote").filter(has_text="12 赞").count() == 2
    assert not calls and sorted(queries) == ['bilibili', 'local', 'tieba', 'weibo', 'xiaoheihe', 'zhihu']
    page.get_by_text("生成观点分析",exact=True).click()
    page.locator(".topic-finding summary").first.click()
    page.locator(".topic-finding blockquote").filter(has_text="操作方便").first.wait_for()
    assert page.locator(".topic-finding a").first.get_attribute("href") == "https://example.org/reply"
    assert page.locator(".platform-tones").filter(has_text="百度贴吧").filter(has_text="正面 1").count()
    page.locator(".topic-keywords summary").filter(has_text="操作 2").click()
    page.locator(".topic-keywords blockquote").nth(1).wait_for()
    page.locator(".tone-list summary").filter(has_text="负面 1").click()
    page.locator(".tone-list blockquote").filter(has_text="操作繁琐").wait_for()
    assert all(set(s)=={"platform","kind","text"} for s in calls[0]["samples"])
    assert "本地资讯" in str(calls) and "站点" not in str(calls)
    assert {s["platform"] for s in calls[0]["samples"] if s["kind"]=="评论"}=={"百度贴吧","知乎"}
    for width in (1440,820,375):
        page.set_viewport_size(dict(width=width,height=850))
        assert page.evaluate("document.documentElement.scrollWidth<=innerWidth"),width
    page.set_viewport_size(dict(width=1440,height=850))
    toggle.click()
    assert not page.locator(".topic-finding").first.is_visible()
    toggle.click()
    page.locator(".topic-finding").first.wait_for()
    assert not errors and sorted(queries) == ['bilibili', 'local', 'tieba', 'weibo', 'xiaoheihe', 'zhihu'] and len(calls)==1, errors
    page.goto("http://localhost/reader/?view=analysis")
    page.locator("#topic-search-query").wait_for()
    assert not page.get_by_role("button", name="舆情分析", exact=True).count()
    browser.close()
    print("PASS analysis")
