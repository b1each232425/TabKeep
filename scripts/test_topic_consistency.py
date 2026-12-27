"""离线验证同一帖子被本地订阅和平台搜索同时命中时的来源、补采与分析依据。"""
import os
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import Browser, Page, Route, expect, sync_playwright


STATIC = Path(os.getenv("TABKEEP_TOPIC_TEST_STATIC", Path(__file__).resolve().parents[1] / "backend/web_static"))


def fixture(browser: Browser, errors: list[str]) -> Page:
    page = browser.new_page(service_workers="block")
    page.set_default_timeout(3500)
    page.on("pageerror", lambda error: errors.append(str(error)))

    def respond(route: Route) -> None:
        url = urlsplit(route.request.url)
        if url.hostname == "reader.test" and url.path.startswith("/reader/"):
            return route.fulfill(path=STATIC / (url.path.removeprefix("/reader/") or "index.html"))
        errors.append(f"unexpected request {url.path}")
        route.abort()

    page.route("**/*", respond)
    page.add_init_script("""
        window.pending = {}
        window.analyses = []
        window.fetch = async (path, options) => {
          const url = path.split("?")[0]
          if (url === "/news/sources") return Response.json({items:[], totalItemCount:0})
          if (url === "/news/topic-analysis") {
            analyses.push(JSON.parse(options.body))
            if (window.deferAnalysis) return new Promise(resolve => {
              pending.report = () => resolve(Response.json({findings:[{view:"上次分析", refs:[1]}]}))
            })
            return Response.json({findings:[{view:"分析完成", refs:[1]}]})
          }
          if (url === "/news/topic-search") {
            const {query, providers:[provider], cursor} = JSON.parse(options.body)
            const title = provider === "local" ? "本地资讯" : "百度贴吧"
            return new Promise(resolve => {
              pending[provider] = ({state="success", keys=["same"], task=null, more=null}) => {
                delete pending[provider]
                const items = keys.map(key => ({key:"url:" + key, provider, providerTitle:title,
                  title:title + key, content:"", url:"https://example.test/posts/" + key}))
                resolve(Response.json({query, items, states:[{provider,title,state,message:""}],
                  nextCursor:more, commentTaskId:task, localTotal:provider === "local" ? (cursor || more ? 2 : items.length) : null}))
              }
              pending[provider].cursor = cursor
            })
          }
          if (url.startsWith("/news/topic-search/comments/")) {
            const name = decodeURIComponent(url.split("/").pop())
            return new Promise(resolve => {
              pending[name] = () => {
                delete pending[name]
                resolve(Response.json({taskId:name, state:"completed", items:[{
                  key:"url:same", provider:"tieba", state:"completed",
                  comments:[{key:"comment", content:name + "回复", likeCount:9}]
                }]}))
              }
            })
          }
          return Response.json({})
        }
    """)
    page.goto("https://reader.test/reader/?view=search")
    page.get_by_role("button", name="清空选择").click()
    for title in ("本地资讯", "百度贴吧"):
        page.get_by_role("checkbox", name=title).check()
    box = page.locator("#topic-search-query")
    box.fill("热度")
    box.press("Enter")
    return page


def release(page: Page, name: str, **result: object) -> None:
    page.wait_for_function("name => !!pending[name]", arg=name)
    page.evaluate("([name, result]) => pending[name](result)", [name, result])


def same_link(browser: Browser, errors: list[str], local_first: bool) -> None:
    page = fixture(browser, errors)
    if local_first:
        release(page, "local")
        expect(page.locator("#topic-toggle-local")).to_have_attribute("aria-expanded", "true")
    release(page, "tieba", task="本次")
    if not local_first:
        release(page, "local")
    release(page, "本次")
    page.locator(".topic-analysis > summary").click()
    page.locator(".topic-leaders").get_by_text("本次回复").wait_for()
    page.get_by_role("button", name="生成观点分析").click()
    page.locator(".topic-finding").wait_for()
    samples = page.evaluate("analyses[0].samples")
    assert [(row["platform"], row["text"]) for row in samples] == [
        ("百度贴吧", "本次回复"), ("百度贴吧", "百度贴吧same"),
    ], samples
    expect(page.locator(".topic-search-result-meta")).to_contain_text("已加载 1 条")
    expect(page.locator("#topic-toggle-tieba")).to_have_attribute("aria-expanded", "true")
    expect(page.locator("[aria-label='本地资讯搜索进度']")).to_contain_text("合并")
    # 本地独立重试保留原平台评论。原平台重搜没有结果时，仍应能看到本地副本。
    page.get_by_role("button", name="重试本地资讯搜索").click()
    release(page, "local")
    expect(page.locator("[aria-label='百度贴吧搜索进度']")).to_contain_text("评论 1 条")
    page.get_by_role("button", name="重试百度贴吧搜索").click()
    release(page, "tieba", state="empty", keys=[])
    expect(page.locator("#topic-toggle-local")).to_have_attribute("aria-expanded", "true")
    page.locator("#topic-toggle-local").click()
    expect(page.locator("#topic-toggle-local")).to_have_attribute("aria-expanded", "false")
    expect(page.locator(".topic-leaders")).to_have_count(0)
    page.get_by_text("样本已变化", exact=False).wait_for()
    page.get_by_role("button", name="重新分析").click()
    page.wait_for_function("analyses.length === 2")
    assert page.evaluate("analyses[1].samples") == [{"platform": "本地资讯", "kind": "内容", "text": "本地资讯same"}]
    page.close()


def pagination_and_fallback(browser: Browser, errors: list[str]) -> None:
    page = fixture(browser, errors)
    release(page, "local", keys=["本地"], more="next")
    release(page, "tieba", task="登录", keys=["same", "仅登录"])
    release(page, "登录")
    page.get_by_role("button", name="加载更多结果").click()
    assert page.evaluate("pending.local.cursor") == "next"
    release(page, "local", state="timeout", keys=[])
    page.get_by_text("搜索超时", exact=True).first.wait_for()
    page.get_by_role("button", name="重试本地资讯搜索").click()
    assert page.evaluate("pending.local.cursor") == "next"
    release(page, "local")
    expect(page.locator(".topic-search-result-meta")).to_contain_text("已加载 3 条")
    expect(page.locator("[aria-label='百度贴吧搜索进度']")).to_contain_text("评论 1 条")
    # 登录失效且匿名搜索也没有可用结果时，保留已有帖子和评论。
    retry = page.get_by_role("button", name="重试百度贴吧搜索")
    retry.click()
    release(page, "tieba", state="auth_expired_fallback", keys=[])
    expect(page.locator("[aria-label='百度贴吧搜索进度']")).to_contain_text("评论 1 条")
    retry.click()
    release(page, "tieba", state="auth_expired_fallback", keys=["匿名"])
    expect(page.locator(".topic-search-result-meta")).to_contain_text("已加载 3 条")
    expect(page.locator("#topic-toggle-local")).to_contain_text("2 条")
    expect(page.locator("#topic-toggle-tieba")).to_contain_text("1 条")
    page.locator(".topic-analysis > summary").click()
    page.get_by_role("button", name="生成观点分析").click()
    page.locator(".topic-finding").wait_for()
    samples = page.evaluate("analyses[0].samples")
    assert {s["text"] for s in samples} == {"本地资讯本地", "本地资讯same", "百度贴吧匿名"}, samples
    page.close()


def delayed_results(browser: Browser, errors: list[str]) -> None:
    page = fixture(browser, errors)
    release(page, "tieba", task="之前")
    release(page, "local")
    page.locator(".topic-analysis > summary").click()
    page.evaluate("window.deferAnalysis = true")
    page.get_by_role("button", name="生成观点分析").click()
    page.wait_for_function("() => !!pending.report")
    page.get_by_role("checkbox", name="百度贴吧").uncheck()
    box = page.locator("#topic-search-query")
    box.fill("新话题")
    box.press("Enter")
    release(page, "local")
    page.locator(".topic-analysis > summary").click()
    # 模拟上次已取消的请求仍然到达。新话题命中了同一个链接。
    release(page, "之前")
    release(page, "report")
    page.evaluate("window.deferAnalysis = false")
    page.get_by_role("button", name="生成观点分析").click()
    expect(page.locator(".topic-finding")).to_contain_text("分析完成")
    assert page.evaluate("analyses[1]") == {"query": "新话题", "samples": [
        {"platform": "本地资讯", "kind": "内容", "text": "本地资讯same"},
    ]}
    page.close()


if __name__ == "__main__":
    errors: list[str] = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"), args=["--disable-background-networking"])
        for first in (False, True):
            same_link(browser, errors, first)
        pagination_and_fallback(browser, errors)
        delayed_results(browser, errors)
        assert not errors, errors
        browser.close()
    print("PASS topic consistency")
