"""Check the account dialog with a stalled cancellation and no network access."""
import os
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1] / "backend/web_static"
pending = []


def respond(route):
    path = urlsplit(route.request.url).path
    if path.startswith("/reader/"):
        return route.fulfill(path=root / (path[8:] or "index.html"))
    if path == "/news/sources":
        return route.fulfill(json=dict(items=[], totalItemCount=0))
    if "/auth/" in path:
        provider = path.split("/auth/")[1].split("/")[0]
        if path.endswith("/tieba/cancel"):
            pending.append(route)
            return
        waiting = path.endswith(("/start", "/complete"))
        return route.fulfill(json=dict(provider=provider, connected=False, useAuthenticated=False,
                                       state="connecting" if waiting else "disconnected", message=""))
    route.fulfill(json={})


with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
    for action in ("返回平台列表", "取消登录", "关闭弹窗"):
        page = browser.new_page()
        page.set_default_timeout(3000)
        page.route("**/*", respond)
        page.goto("http://localhost/reader/?view=search")
        manage = page.get_by_text("管理平台账号", exact=True)
        manage.click()
        assert page.get_by_text('抖音', exact=True).count() == 0
        cards = page.locator(".topic-search-auth-card")
        with page.expect_request("**/tieba/complete"):
            cards.first.get_by_text("连接账号").click()
        with page.expect_request("**/tieba/cancel"):
            page.get_by_role("button", name=action, exact=True).click()
        if action == "关闭弹窗":
            manage.click()
        with page.expect_request("**/weibo/start"):
            cards.filter(has_text="微博").get_by_text("连接账号").click()
        page.get_by_text("微博扫码登录").wait_for()
        pending.pop().fulfill(json=dict(provider="tieba", state="disconnected", connected=False,
                                       useAuthenticated=False, message=""))
        page.get_by_text("微博扫码登录").wait_for()
        page.close()
        print("PASS", action)
    browser.close()
