"""不访问实际订阅，验证订阅管理与本次失败重试的交互。"""

import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import Page, Route, expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1] / "backend/web_static"


def exercise(page: Page) -> None:
    sources = [
        dict(id=key, sourceType=kind, title=title, isActive=True, url=f"https://{key}.example.org/",
             createdAt="2026-01-01T00:00:00Z", lastCheckedAt="2026-06-11T08:00:00Z",
             lastSuccessAt="2026-06-11T07:00:00Z", lastError="读取超时" if key == "blog" else None, itemCount=2)
        for key, kind, title in [
            ("blog", "rss", "技术周刊"), ("news", "rss", "每日新闻"), ("repo", "github", "TabKeep 项目"),
            ("steam", "steam", "星露谷物语"), ("site", "web_monitor", "随机名言监控"),
        ]
    ]
    writes = []
    errors = []

    def route_request(route: Route) -> None:
        req = route.request
        path = urlsplit(req.url).path
        if path.startswith("/reader/"):
            return route.fulfill(path=ROOT / (path[8:] or "index.html"))
        if path == "/news/sources":
            if "nextRetryAt" not in sources[2]:
                now = datetime.now(timezone.utc)
                sources[0]["nextRefreshAt"] = (now + timedelta(hours=1)).isoformat()
                sources[2].update(lastError="网络连接中断", nextRetryAt=(now + timedelta(seconds=2)).isoformat())
            return route.fulfill(json={"items": sources, "totalItemCount": 8})
        if path == "/news/refresh":
            sources[1]["lastError"] = "暂时无法获取内容"
            return route.fulfill(json={"items": [dict(sourceId="news", error="暂时无法获取内容")], "newItems": 0})
        if path in ("/news/sources/schedule", "/news/sources/retry"):
            body = req.post_data_json
            writes.append(body)
            targets = [s for s in sources if s["id"] in body["sourceIds"]]
            for s in targets:
                if "paused" in body:
                    s["refreshPaused"] = body["paused"]
                if "minutes" in body:
                    s["refreshMinutes"] = body["minutes"]
                if path.endswith("retry"):
                    s["lastError"] = None
            if path.endswith("retry"):
                return route.fulfill(json={"items": [dict(sourceId=s["id"]) for s in targets], "newItems": 1})
            return route.fulfill(json={"updated": len(targets)})
        if path == "/news/items":
            return route.fulfill(json={"items": [], "total": 0})
        route.fulfill(json={})

    page.route("**/*", route_request)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto("http://localhost/reader/?view=sources")
    panel = page.locator(".source-manager")
    rows = panel.locator(".source-manager-row")
    expect(rows).to_have_count(4)
    expect(panel).not_to_contain_text("随机名言监控")
    expect(panel).to_contain_text("上次成功")
    expect(panel.locator(".tracking-config")).to_have_count(2)
    expect(rows.nth(0)).to_contain_text("下次刷新")
    expect(rows.nth(2)).to_contain_text("下次重试")
    expect(rows.nth(2).locator("time")).to_have_attribute("datetime", sources[2]["nextRetryAt"])
    expect(panel.locator(".source-manager-next")).to_have_count(2)
    marked = panel.get_by_label("选择 TabKeep 项目", exact=True)
    marked.check()
    # 到时模拟后台已恢复。页面只应重读状态，不能再次发起刷新。
    sources[2].update(lastError=None, nextRetryAt=None)
    for width in (1440, 862, 740, 375):
        page.set_viewport_size(dict(width=width, height=860))
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1"), width
        assert panel.evaluate("e=>e.scrollWidth <= e.clientWidth+1"), width
        if directory := os.getenv("TABKEEP_UI_SCREENSHOTS"):
            panel.screenshot(path=Path(directory) / f"subscriptions-{width}.png")
    page.set_viewport_size(dict(width=1440, height=860))
    expect(rows.nth(2).locator(".source-manager-next")).to_have_count(0)
    expect(rows.nth(2)).not_to_contain_text("网络连接中断")
    expect(marked).to_be_checked()
    marked.uncheck()
    assert not writes, writes
    panel.get_by_label("筛选平台").select_option("rss")
    expect(rows).to_have_count(2)
    select_all = panel.get_by_label("选择筛选出的全部订阅源")
    select_all.check()
    panel.get_by_label("调整刷新频率").select_option("120")
    expect(panel.locator(".source-manager-rate").filter(has_text="每 2 小时")).to_have_count(2)
    select_all.check()
    panel.get_by_text("暂停刷新", exact=True).click()
    panel.get_by_role("button", name="已暂停 2").click()
    expect(rows).to_have_count(2)
    expect(panel.locator(".source-manager-next")).to_have_count(0)
    select_all.check()
    panel.get_by_text("恢复刷新", exact=True).click()
    expect(rows).to_have_count(0)
    assert writes == [dict(sourceIds=["blog", "news"], **data) for data in
                      [dict(minutes=120), dict(paused=True), dict(paused=False)]], writes
    page.get_by_role("button", name="全部刷新订阅源").click()
    page.get_by_text("查看本次失败").click()
    expect(rows).to_have_count(1)
    expect(rows.first).to_contain_text("每日新闻")
    panel.get_by_role("button", name="仅重试失败项 (1)").click()
    expect(panel).to_contain_text("已重试 1 个来源")
    expect(rows).to_have_count(0)
    panel.get_by_role("button", name="刷新失败 1").click()
    expect(rows.first).to_contain_text("技术周刊")
    assert writes[-1] == {"sourceIds": ["news"]}
    assert not errors, errors
    print("PASS subscription filters, schedules, pause, resume, failure batches and responsive layouts")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        page = browser.new_page()
        page.set_default_timeout(5500)
        exercise(page)
        browser.close()
