"""动态追踪规则的离线交互测试。"""

import os
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import Browser, Route, expect, sync_playwright

ROOT = Path(os.getenv("TABKEEP_TRACKING_TEST_STATIC", Path(__file__).resolve().parents[1] / "backend/web_static"))
URL = "https://reader.test/reader/"


def exercise(browser: Browser) -> None:
    page = browser.new_page(viewport={"width": 1440, "height": 850})
    page.set_default_timeout(4500)
    errors: list[str] = []
    writes: dict[str, dict] = {}
    default = dict(githubMode="default", hidePrereleases=False, skipReadme=False, mergeCommits=False,
                   baseModel="", version="", targetCents=None, alertOnDrop=False)
    sources = [
        dict(id=kind, title=kind, sourceType=kind, url="https://example.test/author/model",
             itemCount=0, isActive=True, createdAt="2026-01-01T12:00:00Z")
        for kind in ("github", "huggingface", "civitai", "steam", "rss")
    ]

    def respond(route: Route) -> None:
        path = urlsplit(route.request.url).path
        if path.startswith("/reader/"):
            route.fulfill(path=ROOT / (path.removeprefix("/reader/") or "index.html"))
        elif path == "/news/sources":
            route.fulfill(json={"items": sources, "totalItemCount": 0})
        elif path.endswith("/tracking"):
            source = path.split("/")[-2]
            if route.request.method == "POST":
                writes[source] = route.request.post_data_json
            route.fulfill(json={
                "options": writes.get(source, default), "versions": ["V2"], "baseModels": ["SDXL 1.0"],
                "prices": [{"at": "2026-01-01T09:00:00Z", "cents": 5000}, {"at": "2026-01-03T08:00:00Z", "cents": 2200}],
            })
        elif path == "/news/items":
            route.fulfill(json={"items": [], "total": 0, "unreadCount": 0})
        else:
            route.fulfill(json={})

    page.on("pageerror", lambda error: errors.append(str(error)))
    page.route("**/*", respond)
    page.goto(URL + "?view=sources")
    expect(page.locator(".tracking-config")).to_have_count(4)
    for kind in ("github", "huggingface", "civitai", "steam"):
        page.get_by_role("button", name="追踪设置 " + kind).click()
        form = page.locator(".tracking-form")
        if kind == "github":
            form.get_by_label("显示内容").select_option("releases")
            expect(form.get_by_label("忽略预发布版本")).to_be_checked()
        elif kind == "huggingface":
            form.get_by_label("合并同一天的多次提交").check()
            form.get_by_label("隐藏仅更新 README 的提交").check()
        elif kind == "civitai":
            form.get_by_label("版本名包含").fill("V2")
            form.get_by_label("底模名称").fill("SDXL 1.0")
        else:
            page.set_viewport_size({"width": 375, "height": 760})
            expect(form.locator("svg circle")).to_have_count(2)
            form.get_by_label("国区目标价（元）").fill("16.88")
            form.get_by_label("每次降价都提醒").check()
            assert form.evaluate("el => el.scrollWidth <= el.clientWidth+1")
        page.get_by_role("button", name="保存设置").click()
        expect(form).to_have_count(0)
    assert writes["steam"]["targetCents"] == 1688 and writes["steam"]["alertOnDrop"]
    assert writes["github"]["githubMode"] == "releases"
    assert writes["huggingface"]["mergeCommits"] and writes["huggingface"]["skipReadme"]
    assert writes["civitai"]["version"] == "V2" and writes["civitai"]["baseModel"] == "SDXL 1.0"
    page.goto(URL + "?source=steam")
    page.get_by_role("button", name="追踪设置 steam").click()
    expect(page.get_by_label("国区目标价（元）")).to_have_value("16.88")
    assert not errors, errors
    print("PASS per-source tracking rules, Steam history and mobile settings")


if __name__ == "__main__":
    with sync_playwright() as pw:
        chromium = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        try:
            exercise(chromium)
        finally:
            chromium.close()
