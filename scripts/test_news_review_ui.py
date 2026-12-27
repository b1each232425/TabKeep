"""使用独立页面和拦截请求验证日报阅读、周切换、导出与保存。"""
import os
from datetime import date, timedelta
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import Route, expect, sync_playwright

root = Path(os.getenv("TABKEEP_READER_ROOT") or Path(__file__).resolve().parents[1] / "backend/web_static")
calls: list[str] = []
saved: list[dict] = []
errors: list[str] = []
source = dict(id="essay", title="季度回顾", source="编辑部", url="https://example.org/card")


def mock(route: Route) -> None:
    url = urlsplit(route.request.url)
    path = url.path
    query = parse_qs(url.query)
    if path.startswith("/reader/"):
        return route.fulfill(path=root / (path[8:] or "index.html"))
    calls.append(route.request.method + " " + path)
    if path == "/news/sources":
        return route.fulfill(json=dict(items=[], totalItemCount=0))
    if path == "/news/daily/edition":
        day = query["day"][0]
        stories = [dict(**source, section="focus", summary="报告摘要", otherSources=[]),
                   dict(id="monitor", title="网站变化", section="monitors", source="监控站点", otherSources=[])]
        return route.fulfill(json=dict(day=day, time="07:30", savedAt=day + "T22:00:00", generating=False,
                                       brief=dict(day=day, stories=stories, insights=[])))
    if path == "/news/daily/item/essay":
        return route.fulfill(json={"item": dict(**source, sourceId="source", sourceTitle="编辑部", sourceType="rss",
                                               content="这里是文章全文", isRead=False, publishedAt="2026-06-20T08:30:00Z")})
    if path == "/news/daily/review":
        start = date.fromisoformat(query["day"][0])
        assert start.weekday() == 0
        events = [dict(section="progress", entries=[
            dict(day=str(start), title="计划", summary="第一阶段", sources=[dict(source, id="old")]),
            dict(day=str(start + timedelta(days=1)), title="发布", summary="第二阶段", sources=[source]),
        ])]
        return route.fulfill(json=dict(start=str(start), end=str(start + timedelta(days=6)), title="每周回顾", events=events,
                                       days=[str(start), str(start + timedelta(days=1))], revision="weekly"))
    if path == "/news/daily/review/notebooks":
        return route.fulfill(json=[dict(key="opaque", label="思源笔记 · 测试位置")])
    if path == "/news/daily/review/save":
        saved.append(route.request.post_data_json)
        return route.fulfill(json=dict(destination="思源笔记 · 测试位置", duplicate=False))
    if path == "/news/daily/review/markdown":
        assert query["revision"][0]
        return route.fulfill(body="# 简报", content_type="text/markdown")
    route.fulfill(json={})


with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
    page = browser.new_page()
    page.set_default_timeout(6000)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.route("**/*", mock)
    page.goto("http://localhost/reader/?view=daily")
    daily = page.locator(".daily-panel")
    expect(daily.locator(".brief-actions")).to_have_count(1)
    assert "GET /news/daily/review/notebooks" not in calls
    for name in ["收藏", "稍后再看", "阅读正文"]:
        daily.get_by_role("button", name=name, exact=True).click()
    expect(page.get_by_role("dialog")).to_contain_text("这里是文章全文")
    page.keyboard.press("Escape")
    assert "POST /news/shelf/favorites" in calls and "POST /news/shelf/later" in calls
    for period in ["day", "week"]:
        if period == "week":
            daily.get_by_role("button", name="每周回顾").click()
            daily.get_by_role("button", name="上一周").click()
            expect(daily).to_contain_text("已收录 2/7 天日报")
            expect(daily).to_contain_text("第二阶段")
            expect(daily.locator(".weekly-days button")).to_have_count(7)
        for width in (375, 820, 1440):
            page.set_viewport_size({"width": width, "height": 860})
            assert daily.evaluate("el => el.scrollWidth <= el.clientWidth + 1"), width
        with page.expect_download() as result:
            daily.get_by_role("button", name="导出 Markdown").click()
        assert result.value.suggested_filename.endswith(".md")
        before = len(saved)
        daily.get_by_role("button", name="保存到笔记").click()
        dialog = page.get_by_role("dialog")
        expect(dialog).to_contain_text("思源笔记 · 测试位置")
        assert len(saved) == before
        dialog.get_by_role("button", name="确认保存").click()
        expect(dialog).to_contain_text("已保存到")
        assert saved[-1]["period"] == period and saved[-1]["destination"] == "opaque"
        assert set(saved[-1]) == {"day", "period", "revision", "destination"}
        dialog.get_by_role("button", name="完成").click()
    daily.locator(".weekly-days button").first.click()
    expect(daily).to_contain_text("报告摘要")
    assert len(saved) == 2 and not errors, errors
    assert "POST /news/daily/edition" not in calls and "POST /news/daily/insights" not in calls
    browser.close()
    print("PASS daily and weekly review")
