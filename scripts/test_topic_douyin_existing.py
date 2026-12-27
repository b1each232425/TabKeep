"""在开发版资讯页面测试抖音现有页读取。拦截所有业务请求，不连接真实账号。"""

import os
from urllib.parse import urlsplit

from playwright.sync_api import Route, expect, sync_playwright

origin = "http://localhost:" + os.getenv("TABKEEP_UI_PORT", "38474")
calls: list[dict] = []
other_calls: list[str] = []
comments: list[str] = []
page_reads: list[dict] = []
reports: list[dict] = []
errors: list[str] = []
responses = iter([
    ("success", "后台结果", False, "next"),
    ("limited", "平台限制", True, None),
    ("error", "请打开对应页面", True, None),
    ("empty", "未找到符合时间范围的视频", False, None),
    ("success", "已读取无链接的卡片", False, None),
    ("success", "读取到视频链接", False, None),
    ("success", "新旧视频重叠", False, None),
    ("success", "重复读取", False, None),
    ("error", "请允许访问抖音", False, None),
    ("limited", "平台限制", True, None),
    ("success", "不限时间的结果", False, None),
    ("success", "不限时间的结果", False, None),
    ("success", "读取到视频链接", False, None),
    ("success", "新旧视频重叠", False, None),
    ("success", "不限时间的结果", False, None),
    ("limited", "请完成抖音验证", False, None),
    ("success", "读取到视频链接", False, None),
    ("success", "读取到视频链接", False, None),
])


def video(key: str, title: str, path: str = "") -> dict:
    return dict(key=key, title=title, provider="douyin", providerTitle="抖音", author="作者",
                content="", url="https://www.douyin.com/" + path if path else None)


first = video("video-1", "测试抖音视频", "video/1234567890123456789")
second = video("video-2", "第二个视频", "video/120")
same_title = video("video-3", first["title"], "video/121")
page_responses = iter([
    ("video", same_title, "success", "独立视频已读取", ["独立视频评论"]),
    ("search", first, "success", "已读取一条", ["第一条评论"]),
    ("search", first, "success", "已读取两条", ["第一条评论", "第二条评论"]),
    ("video", None, "empty", "请展开评论区", []),
    (None, None, "limited", "请在抖音完成验证", []),
    ("search", first, "success", "新话题读取完成", ["新话题评论"]),
])
pages = {
    "已读取无链接的卡片": [video("card-1", first["title"]), video("note", "图文", "note/119")],
    "读取到视频链接": [first],
    "新旧视频重叠": [first, second],
    "重复读取": [first, second],
    "不限时间的结果": [first],
}


def respond(route: Route) -> None:
    url = urlsplit(route.request.url)
    if not route.request.url.startswith(origin + "/"):
        route.abort()
    elif url.path == "/news/sources":
        route.fulfill(json={"items": [], "totalItemCount": 0})
    elif url.path == "/news/topic-search":
        body = route.request.post_data_json
        provider, = body["providers"]
        if provider == "douyin":
            calls.append(body)
            state, message, can_read, cursor = next(responses)
        else:
            other_calls.append(provider)
            state = "success" if provider == "local" else "empty"
            message, can_read, cursor = "本地资讯", False, None
        item = dict(key=message, provider=provider, providerTitle=provider, title=message, content="")
        result = dict(provider=provider, state=state, message=message, canReadExistingPage=can_read)
        items = pages.get(message, [item] if state == "success" else [])
        task = "page-" + str(len(calls)) if message in pages and first in items else None
        route.fulfill(json=dict(query=body["query"], items=items, states=[result], nextCursor=cursor,
                                douyinPageCommentTaskId=task, commentTaskId=None))
    elif url.path == "/news/topic-search/douyin-page-comments":
        assert route.request.method == "POST"
        page_reads.append(route.request.post_data_json)
        source, item, state, message, texts = next(page_responses)
        rows = [dict(key=text, content=text, author="用户") for text in texts]
        route.fulfill(json=dict(source=source, item=item, state=state, message=message, comments=rows))
    elif url.path == "/news/topic-analysis":
        reports.append(route.request.post_data_json)
        route.fulfill(json=dict(findings=[dict(view="分析完成", refs=[1])]))
    elif url.path.startswith("/news/topic-search/comments/"):
        task = url.path.split("/")[4]
        comments.append(task)
        if task == "page-11":
            route.fulfill(status=410, json={})
            return
        assert task in ("page-6", "page-7", "page-12")
        key = second["key"] if task == "page-7" else first["key"]
        if url.path.endswith("/retry"):
            assert route.request.method == "POST" and url.query == "provider=douyin"
            assert route.request.post_data_json == {"keys": [key]}
            route.fulfill(json=dict(taskId=task, state="running", items=[dict(key=key, state="running", comments=[])]))
        else:
            assert route.request.method == "GET"
            route.fulfill(json=dict(taskId=task, state="completed", items=[
                dict(key=key, state="completed", comments=[dict(key="c1", content="已采集 " + key)])]))
    elif url.path.startswith("/news/"):
        route.fulfill(json={})
    else:
        route.continue_()


with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
    page = browser.new_page()
    page.set_default_timeout(8000)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.route("**/*", respond)
    page.goto(origin + "/news-reader/?view=search")
    box = page.locator("#topic-search-query")
    box.fill("blg")
    box.press("Enter")
    page.get_by_role("button", name="加载更多结果").click()
    read = page.get_by_role("button", name="读取已打开的搜索页")
    expect(read).to_be_visible()
    assert len(calls) == 2 and calls[1]["cursor"] == "next"
    box.fill("未提交的修改")
    for message in ["请打开对应页面", "未找到符合时间范围的视频", "已读取无链接的卡片"]:
        read.click()
        expect(page.locator(".topic-page-read strong")).to_have_text(message)
        assert calls[-1] == dict(query="blg", timeRange="7d", providers=["douyin"], douyinExistingPage=True)
        expect(page.locator("#topic-toggle-local")).to_be_visible()
        expect(page.locator("#topic-toggle-douyin")).to_be_visible()
    collect = page.get_by_role("button", name="采集评论", exact=True)
    again = page.get_by_role("button", name="再次读取搜索页")
    panel = page.locator(".topic-page-read")
    progress = page.locator(".topic-progress[aria-label='抖音搜索进度']")
    expect(panel).to_contain_text("0 条有视频链接")
    expect(panel).to_contain_text("无法采集评论")
    expect(collect).to_have_count(0)
    again.click()
    expect(panel).to_contain_text("2 条，其中 1 条有视频链接")
    for width in (375, 820, 1280):
        page.set_viewport_size(dict(width=width, height=800))
        expect(collect).to_be_visible()
        expect(again).to_be_visible()
        assert panel.evaluate("el => el.scrollWidth <= el.clientWidth"), width
    expect(page.locator("#topic-toggle-douyin")).to_contain_text("3 条")
    expect(page.get_by_role("button", name="加载更多结果")).to_be_visible()
    assert not comments
    collect.click()
    expect(collect).to_have_count(0)
    expect(progress).to_contain_text("评论 1 条")
    again.click()
    expect(panel).to_contain_text("3 条，其中 2 条有视频链接")
    expect(panel).to_contain_text("本次可采集 1 个视频")
    assert comments == ["page-6", "page-6"]
    collect.click()
    expect(progress).to_contain_text("评论 2 条")
    again.click()
    expect(panel).to_contain_text("重复读取")
    expect(collect).to_have_count(0)
    expect(progress).to_contain_text("评论 2 条")
    expect(page.locator("#topic-toggle-douyin")).to_contain_text("4 条")
    expect(page.locator("#topic-toggle-local")).to_be_visible()
    page.get_by_role("button", name="重试抖音搜索").click()
    expect(page.locator(".topic-progress[aria-label='抖音搜索进度'] details")).to_contain_text("请允许访问抖音")
    expect(read).to_have_count(0)
    expect(again).to_have_count(0)
    expect(progress).to_contain_text("评论 2 条")
    assert calls[-1] == {**calls[0], "cursor": "next"}
    box.fill("blg")
    page.locator("#topic-search-range").select_option("all")
    box.press("Enter")
    read.click()
    expect(panel).to_contain_text("不限时间的结果")
    expect(collect).to_be_visible()
    assert calls[-1] == dict(query="blg", timeRange="all", providers=["douyin"], douyinExistingPage=True)
    assert comments == ["page-6", "page-6", "page-7", "page-7"]
    collect.click()
    expect(progress).to_contain_text("请再次读取搜索页")
    again.click()
    collect.click()
    expect(progress).to_contain_text("评论 1 条")
    assert comments[-3:] == ["page-11", "page-12", "page-12"]
    assert len(calls) == 12 and len(page.context.pages) == 1 and not errors, errors

    # 单选抖音时直接读取。关键词、时间更改后才开启新查询，重读保留本轮已有结果。
    before = len(other_calls), len(comments)
    page.goto(origin + "/news-reader/?view=search")
    direct = page.get_by_role("button", name="读取已打开的抖音页")
    page.get_by_role("button", name="清空选择").click()
    expect(direct).to_have_count(0)
    page.get_by_role("checkbox", name="抖音").check()
    expect(direct).to_be_disabled()
    box.fill("  blg  ")
    page.get_by_role("checkbox", name="本地资讯").check()
    expect(direct).to_have_count(0)
    page.get_by_role("checkbox", name="本地资讯").uncheck()
    direct.click()
    expect(again).to_be_visible()
    expect(direct).to_have_count(0)
    again.click()
    expect(page.locator("#topic-toggle-douyin")).to_contain_text("2 条")
    page.locator("#topic-search-range").select_option("all")
    expect(again).to_have_count(0)
    direct.click()
    expect(panel).to_contain_text("不限时间的结果")
    expect(page.locator("#topic-toggle-douyin")).to_contain_text("1 条")
    box.fill("其他关键词")
    expect(again).to_have_count(0)
    direct.click()
    expect(progress.locator("details")).to_contain_text("请完成抖音验证")
    box.fill("变更关键词")
    expect(direct).to_have_count(0)
    expect(read).to_have_count(0)
    expect(again).to_have_count(0)
    assert calls[12:] == [dict(query=query, timeRange=period, providers=["douyin"], douyinExistingPage=True)
                          for query, period in (("blg", "7d"), ("blg", "7d"), ("blg", "all"), ("其他关键词", "all"))]
    assert before == (len(other_calls), len(comments))
    assert len(page.context.pages) == 1 and not errors, errors

    # 读取视频评论不自动搜索，不自动采集，不把同名的不同视频串在一起。
    page.goto(origin + "/news-reader/?view=search")
    page.get_by_role("button", name="清空选择").click()
    page.get_by_role("checkbox", name="抖音").check()
    read_comments = page.get_by_role("button", name="读取已打开视频的评论")
    expect(read_comments).to_be_disabled()
    box.fill("blg")
    read_comments.click()
    separate = page.locator(".topic-video-samples")
    expect(separate).to_contain_text("不受搜索时间筛选")
    expect(separate.get_by_text("独立视频评论")).to_be_visible()
    expect(separate.get_by_role("checkbox")).not_to_be_checked()
    expect(page.locator(".topic-analysis")).to_have_count(0)
    expect(progress).to_have_count(0)
    for width in (375, 820, 1280):
        page.set_viewport_size(dict(width=width, height=800))
        assert separate.evaluate("el => el.scrollWidth <= el.clientWidth"), width
        assert page.locator(".topic-search-provider-list").evaluate("el => el.scrollWidth <= el.clientWidth"), width
    assert len(calls) == 16 and len(comments) == before[1] and not reports
    direct.click()
    expect(collect).to_be_visible()
    expect(separate.get_by_text("独立视频评论")).to_be_visible()
    for message in ("已读取一条", "已读取两条", "请展开评论区", "请在抖音完成验证"):
        read_comments.click()
        expect(page.locator(".topic-video-hint")).to_contain_text(message)
        expect(collect).to_have_count(0)
        expect(page.get_by_role("button", name="补采抖音评论")).to_have_count(0)
    entries = page.locator("#topic-list-douyin")
    expect(entries.get_by_text("第一条评论")).to_have_count(1)
    expect(entries.get_by_text("第二条评论")).to_be_visible()
    expect(entries.get_by_text("独立视频评论")).to_have_count(0)
    expect(progress).to_contain_text("评论 2 条")
    page.locator(".topic-analysis > summary").click()
    page.get_by_role("button", name="生成观点分析").click()
    page.locator(".topic-finding").wait_for()
    assert [s["text"] for s in reports[0]["samples"] if s["kind"] == "评论"] == ["第一条评论", "第二条评论"]
    separate.get_by_role("checkbox").check()
    page.get_by_role("button", name="重新分析").click()
    expect(page.get_by_role("button", name="重新分析")).to_be_enabled()
    assert any(s["text"] == "独立视频评论" for s in reports[1]["samples"])

    box.fill("新话题")
    page.get_by_role("checkbox", name="本地资讯").check()
    box.press("Enter")
    expect(page.locator("#topic-toggle-local")).to_be_visible()
    read_comments.click()
    expect(entries.get_by_text("新话题评论")).to_be_visible()
    expect(entries.get_by_text("第一条评论")).to_have_count(0)
    expect(separate).to_have_count(0)
    expect(page.locator("#topic-toggle-local")).to_be_visible()
    assert page_reads == [{"query": "blg"}] * 5 + [{"query": "新话题"}]
    assert len(calls) == 18 and len(comments) == before[1] and len(reports) == 2
    assert len(page.context.pages) == 1 and not errors, errors
    browser.close()
    print("PASS douyin existing page")
