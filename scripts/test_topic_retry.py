"""全程拦截网络；验证单平台重试和补采保留已加载内容，并提示更新旧报告。"""
import os
from collections import Counter
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import Route, sync_playwright

root = Path(__file__).resolve().parents[1] / "backend/web_static"
searches: Counter[str] = Counter()
requests: list[str] = []
errors: list[str] = []
names = {"local": "本地资讯", "tieba": "百度贴吧", "zhihu": "知乎", "xiaoheihe": "小黑盒",
         "bilibili": "哔哩哔哩", "weibo": "微博"}


def respond(route: Route) -> None:
    url = urlsplit(route.request.url)
    path = url.path
    if path.startswith("/reader/"):
        return route.fulfill(path=root / (path[8:] or "index.html"))
    if path == "/news/sources":
        return route.fulfill(json=dict(items=[], totalItemCount=0))
    if path == "/news/topic-search":
        body = route.request.post_data_json
        assert body["query"] == "更新" and len(body["providers"]) == 1
        provider = body["providers"][0]
        searches[provider] += 1
        state = {"local": "success", "tieba": "success", "weibo": "empty",
                 "zhihu": "timeout" if searches[provider] == 1 else "success",
                 "bilibili": "auth_expired_fallback", "xiaoheihe": "limited"}[provider]
        if provider == "xiaoheihe" and searches[provider] > 1:
            return route.fulfill(status=500, json={})
        items = [dict(key=provider, provider=provider, providerTitle=names[provider],
                      title=names[provider] + "更新", content="内容", url="https://example.org")] if state == "success" else []
        states = [dict(provider=provider, title=names[provider], state=state, message="")]
        return route.fulfill(json=dict(query="更新", items=items, states=states,
                                       commentTaskId="task" if provider == "tieba" and searches[provider] == 1 else None))
    if path == "/news/topic-search/comments/task/retry":
        assert route.request.method == "POST" and parse_qs(url.query) == {"provider": ["tieba"]}
        requests.append("retry")
        return route.fulfill(json=dict(taskId="task", state="queued", items=[
            dict(key="tieba", state="queued", comments=[])]))
    if path == "/news/topic-search/comments/task":
        complete = "retry" in requests
        state = "completed" if complete else "failed"
        return route.fulfill(json=dict(taskId="task", state=state, items=[dict(key="tieba", state=state,
            comments=[dict(key="c1", content="新增回复", likeCount=5)] if complete else [])]))
    if path == "/news/topic-analysis":
        requests.append("analysis")
        return route.fulfill(json=dict(findings=[dict(view="已生成观点", refs=[1])]))
    route.fulfill(json={})


with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
    page = browser.new_page()
    page.set_default_timeout(6000)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.route("**/*", respond)
    page.goto("http://localhost/reader/?view=search")
    box = page.locator("#topic-search-query")
    box.fill("更新")
    box.press("Enter")
    progress = page.locator(".topic-progress-list")
    for text in ["无匹配结果", "平台限制", "搜索超时", "登录失效，已改用匿名搜索", "评论采集失败"]:
        progress.get_by_text(text, exact=True).wait_for()
    assert searches == Counter(names.keys()) and not requests
    page.locator(".topic-analysis > summary").click()
    page.get_by_role("button", name="生成观点分析").click()
    page.locator(".topic-finding").wait_for()
    assert requests == ["analysis"]
    page.get_by_role("button", name="补采百度贴吧评论").click()
    page.locator("progress[aria-label='百度贴吧评论采集进度']").wait_for()
    page.get_by_text("样本已变化", exact=False).wait_for()
    page.locator(".topic-leaders").get_by_text("新增回复").wait_for()
    assert requests == ["analysis", "retry"] and searches == Counter(names.keys())
    box.fill("尚未提交的词")
    page.get_by_role("button", name="重试知乎搜索").click()
    page.locator("#topic-toggle-zhihu").wait_for()
    page.get_by_role("button", name="重试小黑盒搜索").click()
    progress.get_by_text("搜索失败", exact=True).wait_for()
    assert page.locator("#topic-toggle-tieba").is_visible()
    assert page.locator("#topic-toggle-local").is_visible()
    assert searches == Counter(names.keys()) + Counter(["zhihu", "xiaoheihe"])
    # 同一帖子重新搜索成功，但这次没有评论任务。不能把上一次的评论算进新结果。
    page.get_by_role("button", name="重试百度贴吧搜索").click()
    page.locator(".topic-leaders").get_by_text("新增回复").wait_for(state="hidden", timeout=3000)
    assert searches == Counter(names.keys()) + Counter(["zhihu", "xiaoheihe", "tieba"])
    assert box.input_value() == "尚未提交的词"
    assert requests == ["analysis", "retry"] and not errors and len(page.context.pages) == 1, errors
    browser.close()
    print("PASS topic retry")
