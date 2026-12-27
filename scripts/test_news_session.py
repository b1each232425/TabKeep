"""隔离验证资讯入口票据、本机会话、推荐上报和扫码失败时的行为。"""
import os
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import Browser, Page, Route, expect, sync_playwright


STATIC = Path(os.getenv("TABKEEP_SESSION_TEST_STATIC", Path(__file__).resolve().parents[1] / "backend/web_static"))
BASE = "https://reader.test/reader/?view=recommended"


def fixture(browser: Browser, errors: list[str], ticket: bool = False) -> Page:
    page = browser.new_page(viewport={"width": 1440, "height": 850}, service_workers="block")
    page.set_default_timeout(3500)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.clock.install(time="2025-01-01T00:00:00Z")
    page.clock.pause_at("2025-01-01T00:00:01Z")
    page.add_init_script("""
        document.hasFocus = () => true
        window.samples = []
        window.polls = 0
        window.exchanges = []
        window.responses = {}
        window.calls = []
        window.aborts = 0
        window.fetch = async (path, options) => {
          const url = path.split("?")[0]
          calls.push(url)
          if (url === "/news/browser-session/exchange") {
            exchanges.push(location.hash)
            return new Promise((resolve, reject) => {
              window.accept = () => resolve(Response.json({ok: true}))
              window.fail = () => reject(new TypeError("offline"))
              options.signal?.addEventListener("abort", () => { aborts++; fail() })
            })
          }
          if (url === "/news/interests/events") {
            const kind = JSON.parse(options.body).events[0].eventType
            samples.push(kind)
            return reply(kind, options)
          }
          if (url === "/news/background") return reply("background", options, {mode:"off", queued:0, canManage:true})
          if (url === "/news/sources") return reply("sources", options, { items: [
            { id:"rss", sourceType:"rss", title:"测试来源", isActive:true, itemCount:1 }
          ], totalItemCount:1 })
          if (url === "/news/items") return Response.json({ items: [
            { id:"one", sourceId:"rss", sourceType:"rss", sourceTitle:"测试来源", title:"测试标题",
              fetchedAt:"2025-01-01T00:00:00Z", isRead:true, content:"离线合成正文。" }
          ], total:1, offset:0, limit:50, view:"recommended" })
          if (url === "/news/xiaoheihe/account") return Response.json({ connected: !!responses.provider })
          if (url === "/news/xiaoheihe/topics") return reply("provider", options)
          const task = {loginId:"fixture", state:"waiting_scan", message:"等待扫码", expiresAt:"2025-01-01T00:05:00Z",
            qrImage:"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E"}
          if (url === "/news/xiaoheihe/login/qr") return Response.json(task)
          if (url === "/news/xiaoheihe/login/fixture" && options.method === "GET") {
            polls++
            return reply("qr", options, task)
          }
          return Response.json({})
        }
        function reply(kind, options, result = {}) {
          const code = responses[kind]
          if (code === "offline") throw new TypeError("offline")
          if (code === "hold") return new Promise((resolve, reject) => {
            options.signal?.addEventListener("abort", () => { aborts++; reject(new TypeError("aborted")) })
          })
          if (code === "expired") return Response.json({ detail:"本机会话已过期" },
            {status:401, headers:{"X-TabKeep-News-Session":"expired"}})
          if (code) return Response.json({detail:"平台登录失效"}, {status:code})
          return Response.json(result)
        }
    """)

    def respond(route: Route) -> None:
        url = urlsplit(route.request.url)
        if url.hostname == "reader.test" and url.path.startswith("/reader/"):
            return route.fulfill(path=STATIC / (url.path.removeprefix("/reader/") or "index.html"))
        errors.append(f"unexpected request {url.path}")
        route.abort()

    page.route("**/*", respond)
    page.goto(BASE + ("#ticket=fixture" if ticket else ""))
    if not ticket:
        expect(page.locator("[data-rec-id]")).to_be_visible()
    return page


def entry(browser: Browser, errors: list[str]) -> None:
    for result in ("accept", "fail", "timeout"):
        page = fixture(browser, errors, ticket=True)
        assert page.evaluate("exchanges") == [""], page.evaluate("exchanges")
        assert page.url == BASE and page.evaluate("calls") == ["/news/browser-session/exchange"]
        if result == "timeout":
            page.clock.run_for(13000)
            assert page.evaluate("aborts") == 1
        else:
            page.evaluate(result + "()")
        selector = "[data-rec-id]" if result == "accept" else "[data-session-expired]"
        expect(page.locator(selector)).to_be_visible()
        assert page.url == BASE and page.evaluate("exchanges.length") == 1
        page.close()
    print("PASS entry ticket cleared before exchange on success, offline failure and timeout")


def impressions(browser: Browser, errors: list[str]) -> None:
    for failure, expected in (("expired", 1), ("offline", 3), (401, 1)):
        page = fixture(browser, errors)
        page.evaluate("value => responses.reader_impression = value", failure)
        page.clock.run_for(60000)
        actual = page.evaluate("samples.length")
        print(f"Impressions per minute on {failure}: {actual}")
        assert actual == expected, actual
        selector = "[data-session-expired]" if failure == "expired" else "[data-rec-id]"
        expect(page.locator(selector)).to_be_visible()
        page.close()
    page = fixture(browser, errors)
    page.clock.run_for(3000)
    page.evaluate("responses.recommendation_click = 'offline'")
    page.locator("[data-reader-id]").press("Enter")
    page.clock.run_for(6000)
    assert page.evaluate("samples.filter(s => s === 'reader_impression').length") == 1
    assert page.evaluate("samples.includes('recommendation_click')")
    page.close()
    print("PASS failed click keeps the previous impression")


def provider(browser: Browser, errors: list[str]) -> None:
    for mode in ("provider", "hold", "offline", 404, "expired"):
        page = fixture(browser, errors)
        if mode == "provider":
            page.evaluate("responses.provider = 401")
        else:
            page.evaluate("value => responses.qr = value", mode)
        page.get_by_role("button", name="添加资讯来源").press("Enter")
        page.get_by_role("button", name="选择账号来源").press("Enter")
        page.locator(".reader-provider-card").filter(has_text="小黑盒").press("Enter")
        if mode == "provider":
            expect(page.get_by_text("小黑盒登录已失效，请重新扫码。")).to_be_visible()
        else:
            expect(page.locator(".reader-qr-image")).to_be_visible()
            if mode == "hold":
                page.clock.run_for(1800)
                page.get_by_role("button", name="返回平台列表").press("Enter")
                expect(page.locator(".reader-qr-image")).to_have_count(0)
                assert page.evaluate("aborts") == 1
            page.clock.run_for(60000)
            count = page.evaluate("polls")
            print(f"QR polls per minute on {mode}: {count}")
            assert count == (3 if mode == "offline" else 1)
            if mode in ("offline", 404):
                expect(page.get_by_role("button", name="生成登录二维码")).to_be_enabled()
        expect(page.locator("[data-session-expired]")).to_have_count(int(mode == "expired"))
        page.close()
    print("PASS provider failure stays local, abandoned QR requests stop")


def focus(browser: Browser, errors: list[str]) -> None:
    page = fixture(browser, errors, ticket=True)
    # 让请求跨过会话过期时间，验证挂起的来源列表和被替换的后台查询都会终止。
    page.evaluate("responses.sources = 'hold'; accept()")
    expect(page.locator("[data-rec-id]")).to_be_visible()
    page.evaluate("""() => {
      responses.background = "offline"
      dispatchEvent(new Event("focus"))
    }""")
    expect(page.locator("[data-rec-id]")).to_be_visible()
    page.evaluate("""() => {
      responses.background = "hold"
      dispatchEvent(new Event("focus"))
      responses.background = "expired"
      dispatchEvent(new Event("focus"))
    }""")
    expect(page.locator("[data-session-expired]")).to_be_visible()
    expect(page.locator("[data-rec-id]")).to_have_count(0)
    assert page.evaluate("aborts") == 2
    count = page.evaluate("calls.length")
    page.evaluate("dispatchEvent(new Event('focus'))")
    page.clock.run_for(60000)
    assert page.evaluate("calls.length") == count
    page.close()
    print("PASS temporary disconnect preserves reading and expired local session stops background requests")


if __name__ == "__main__":
    with sync_playwright() as pw:
        chromium = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"), args=["--disable-background-networking"])
        try:
            failures: list[str] = []
            for scenario in (entry, impressions, provider, focus):
                scenario(chromium, failures)
                assert not failures, failures
        finally:
            chromium.close()
