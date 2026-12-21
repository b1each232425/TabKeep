"""离线操作浏览会话页。先构建 desktop/dist，可设置 TABKEEP_UI_SCREENSHOTS 保存合成样例截图。"""
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient
from playwright.sync_api import Page, Route, expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "desktop" / "dist"
sys.path[:0] = [str(ROOT / "backend"), str(ROOT / "backend" / "tests")]

from helpers import IsolatedBackendState
from routers import history, history_recall
from services import history_archive, storage, tab_groups
from services.history_recall import indexing
from services.news import db

# 同一仓库、穿插访问、重复页面、不同浏览器、跨天和半小时边界。
SAMPLES = [
    (-1, "09:00", "edge", "docs.test/thread", "Java 线程池原理"),
    (-1, "09:16", "edge", "docs.test/queue", "Java 阻塞队列"),
    (-1, "23:55", "chrome", "notes.test/start", "桌面便签设计"),
    (0, "00:03", "chrome", "notes.test/tiles", "桌面便签磁贴布局"),
    (0, "09:00", "edge", "learn.test/sql", "SQL 查询优化"),
    (0, "09:30", "edge", "learn.test/index", "SQL 索引原理"),
    (0, "10:01", "edge", "learn.test/plan", "SQL 执行计划"),
    (0, "12:00", "edge", "www.google.com/search?q=Orbit+Translator", "Orbit Translator 搜索"),
    (0, "12:02", "edge", "github.com/demo/orbit", "Orbit Translator 浏览器翻译扩展"),
    (0, "12:03", "edge", "video.test/film", "周末电影推荐"),
    (0, "12:04", "chrome", "github.com/demo/orbit", "Orbit Translator 浏览器翻译扩展"),
    (0, "12:07", "edge", "github.com/demo/orbit/issues", "划词翻译问题列表"),
    (0, "12:08", "edge", "github.com/demo/orbit?utm_source=feed", "Orbit Translator 浏览器翻译扩展"),
]


def seed() -> None:
    db.init_db()
    local = datetime.now(timezone(timedelta(hours=8)))
    with db.connect() as conn:
        for i, (delta, hour, browser, path, title) in enumerate(SAMPLES):
            date = (local + timedelta(days=delta)).date()
            event = dict(raw_url="https://"+path, title=title, browser=browser,
                         raw_time=f"{date}T{hour}:00+08:00", dedupe_key=f"example-{i}")
            if not history_archive.record(conn, event, (None, set())):
                raise AssertionError(f"样例 {i} 写入失败")
    indexing.refresh()
    tab_groups.set_instance_state("fixture", "edge", "example", True)


# 仅替代原生窗口和扩展通道。历史请求交由独立的 FastAPI 测试应用处理。
BRIDGE = """
window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener:()=>{}};
window.__TAURI_INTERNALS__ = {
  metadata:{currentWindow:{label:"main"},currentWebview:{label:"main"}},
  transformCallback:()=>1,
  invoke:async(cmd,args)=>{
    if(cmd==="get_desktop_status") return {ok:true}
    if(cmd==="get_sticky_note_shortcut_config") return {newNoteHotkey:"Ctrl+Alt+N",toggleWindowHotkey:"Ctrl+Alt+M"}
    if(["sticky_notes_list","list_sticky_note_tiles","sticky_notes_list_categories"].includes(cmd))return []
    if(cmd.includes("listen"))return 1
    if(cmd!=="backend_request")return null
    const p=args.path
    if(p.startsWith("/history/") || p==="/tab-groups/tools/fixture"){
      const r=await fetch(p,{method:args.method,headers:{"Content-Type":"application/json"},
        body:args.method==="POST"?JSON.stringify(args.body):undefined})
      return {ok:r.ok,status:r.status,data:await r.json()}
    }
    const defaults={"/":{},"/config":{},"/notes/config":{},"/tabs":[],"/read-later":[],
      "/tab-groups":{items:[],browsers:[]},"/tab-groups/clients":[{id:"fixture",browser:"edge"}]}
    return p in defaults?{ok:true,status:200,data:defaults[p]}:{ok:false,status:404,data:{detail:"未提供样例"}}
  }
}
"""


def exercise(page: Page, api: TestClient) -> None:
    commands: list[dict] = []
    errors: list[str] = []

    def intercept(route: Route) -> None:
        request = route.request
        url = urlsplit(request.url)
        if url.netloc != "fixture.test":
            route.abort()
        elif url.path.startswith("/history/"):
            response = api.request(request.method, url.path, content=request.post_data,
                                   headers={"Content-Type": "application/json"})
            route.fulfill(status=response.status_code, json=response.json())
        elif url.path == "/tab-groups/tools/fixture":
            commands.append(request.post_data_json)
            route.fulfill(json={"message": "已核对打开请求"})
        else:
            asset = (DIST / (url.path.lstrip("/") or "index.html")).resolve()
            if asset.is_relative_to(DIST) and asset.is_file():
                route.fulfill(path=asset)
            else:
                route.abort()

    def click(name: str) -> None:
        page.get_by_role("button", name=name, exact=True).click()

    def confirm(name: str) -> None:
        page.get_by_role("dialog").get_by_role("button", name=name, exact=True).click()

    def screenshot(name: str) -> None:
        if out := os.getenv("TABKEEP_UI_SCREENSHOTS"):
            page.screenshot(path=Path(out) / f"session-{name}.png", animations="disabled")

    page.set_default_timeout(5000)
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.context.route("**/*", intercept)
    page.add_init_script(BRIDGE)
    page.goto("http://fixture.test/", wait_until="networkidle")
    click("标签管理")
    page.get_by_role("tab", name="浏览记录").click()
    click("浏览会话")
    cards = page.locator(".tk-session-list .tk-detail-choice")
    rows = page.locator(".tk-session-row")
    title = page.locator(".tk-session-detail h3")
    expect(cards).to_have_count(4)
    expect(title).to_have_text("Orbit Translator")
    expect(rows).to_have_count(3)
    expect(rows.last).to_contain_text("划词翻译")
    expect(rows.nth(1)).to_contain_text("访问 2 次")
    screenshot("overview")
    click("完整时间轴 5")
    expect(rows).to_have_count(5)
    expect(rows.nth(2)).to_contain_text("穿插访问")
    expect(rows.nth(2).get_by_role("checkbox")).not_to_be_checked()
    screenshot("timeline")
    rows.last.get_by_role("checkbox").uncheck()
    expect(rows.nth(1).get_by_role("checkbox")).not_to_be_checked()
    expect(page.get_by_text("已选 2 页", exact=True)).to_be_visible()
    rows.nth(1).get_by_role("checkbox").check()
    expect(rows.last.get_by_role("checkbox")).to_be_checked()
    print("PASS 01 时间边界、跨午夜、浏览器隔离、重复与穿插访问")

    click("全选")
    expect(page.get_by_text("已选 4 页", exact=True)).to_be_visible()
    click("将所选归为一个会话")
    confirm("将所选归为一个会话")
    expect(rows).to_have_count(4)
    click("完整时间轴 5")
    click("恢复自动归类")
    confirm("恢复自动归类")
    expect(rows).to_have_count(3)
    click("仅显示此时段，返回全部会话")
    expect(cards).to_have_count(4)
    click("重命名会话")
    page.get_by_role("textbox", name="重命名会话").fill("翻译扩展调研")
    click("保存名称")
    expect(title).to_have_text("翻译扩展调研")
    click("重新整理")
    page.get_by_role("alertdialog").get_by_role("button", name="重新整理").click()
    expect(page.get_by_text("会话已重新整理")).to_be_visible()
    expect(title).to_have_text("翻译扩展调研")
    print("PASS 02 手动归类、恢复、重命名、重建")

    click("批量打开")
    confirm("取消")
    assert not commands
    click("批量打开")
    confirm("打开选中网页")
    expect(page.get_by_text("已核对打开请求")).to_be_visible()
    click("打开并分组")
    confirm("打开并分组")
    expect(page.get_by_role("dialog")).to_have_count(0)
    expected = ["https://"+SAMPLES[i][3] for i in (7, 8, 11)]
    assert [c["group"] for c in commands] == [False, True]
    assert commands[1]["groupName"] == "翻译扩展调研"
    assert all(c["urls"] == expected and c["action"] == "history-open" for c in commands)
    click("保存为标签组")
    screenshot("archive")
    confirm("保存到标签归档")
    expect(page.get_by_text("已保存到标签归档", exact=False)).to_be_visible()
    click("保存为标签组")
    confirm("保存到标签归档")
    expect(page.get_by_text("此浏览器已有同名标签组", exact=False)).to_be_visible()
    confirm("取消")
    groups = tab_groups.list_archives()
    assert len(groups) == 1 and [t.url for t in groups[0].tabs] == expected
    print("PASS 03 取消、批量打开与分组请求、保存归档、同名保护")

    page.get_by_role("switch", name="含单页会话").click()
    expect(cards).to_have_count(7)
    page.get_by_role("button", name="来源浏览器").click()
    page.get_by_role("option", name="Chrome").click()
    expect(cards).to_have_count(1)
    expect(title).to_have_text("桌面便签")
    page.get_by_role("button", name="来源浏览器").click()
    page.get_by_role("option", name="全部浏览器").click()
    expect(cards).to_have_count(4)
    click("时间范围，全部时间")
    click("今天")
    click("应用")
    expect(cards).to_have_count(3)
    click("重置")
    search = page.get_by_role("searchbox", name="搜索会话")
    search.fill("没有这样的主题")
    search.press("Enter")
    expect(page.get_by_text("没有匹配的浏览会话")).to_be_visible()
    search.fill("翻译扩展调研")
    search.press("Enter")
    expect(cards).to_have_count(1)
    for width in (800, 960, 1160, 1440):
        page.set_viewport_size({"width": width, "height": 820})
        for selector in ("main", ".tk-session-detail", ".tk-session-grid", ".tk-session-list"):
            assert page.locator(selector).evaluate("e=>e.scrollWidth<=e.clientWidth+1"), (width, selector)
    print("PASS 04 单页、浏览器、日期、空结果、按名称搜索、四档布局")

    click("智能回溯")
    query = page.get_by_role("searchbox", name="描述想找回的网页")
    query.fill("GitHub 划词翻译")
    query.press("Enter")
    page.get_by_role("button", name="查看浏览会话", exact=True).first.click()
    expect(page.get_by_text("回溯命中", exact=True)).to_be_visible()
    expect(title).to_have_text("翻译扩展调研")
    screenshot("recall")
    assert not errors, errors
    print("PASS 05 从智能回溯定位会话与命中网页")


def main() -> None:
    if not (DIST / "index.html").exists():
        raise SystemExit("请先在 desktop 下运行 pnpm build")
    state = IsolatedBackendState("session-ui-"+uuid4().hex)
    state.setup()
    try:
        seed()
        app = FastAPI()
        app.include_router(history.router)
        app.include_router(history_recall.router)
        token = uuid4().hex
        storage._state["apiToken"] = token
        with TestClient(app, headers={"X-TabKeep-Token": token}) as api, sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True, executable_path=os.getenv("CHROMIUM_PATH"))
            try:
                page = browser.new_page(viewport={"width": 1280, "height": 840}, timezone_id="Asia/Shanghai",
                                        locale="zh-CN", service_workers="block")
                exercise(page, api)
            finally:
                browser.close()
    finally:
        state.teardown()


if __name__ == "__main__":
    main()
