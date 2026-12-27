"""验证切换窗口和慢请求时的定时刷新，不与真实扩展、桌面服务通信。"""
import os

from playwright.sync_api import Browser, expect, sync_playwright

from benchmark_desktop_startup import ORIGIN, serve_build
from test_overview import BRIDGE


WATCH = """
const counts = window.counts = {}, blocked = window.blocked = {}, tasks = window.tasks = []
const old = window.__TAURI_INTERNALS__.invoke
window.__TAURI_INTERNALS__.invoke = async (command, args) => {
  if (command === "get_desktop_status" && window.serviceStatus) {
    window.statusChecks = (window.statusChecks || 0) + 1
    return {ok:true,...window.serviceStatus}
  }
  if (command !== "backend_request") return old(command, args)
  const path = args.path
  const ok = data => ({ok: true, status: 200, data})
  counts[path] = (counts[path] || 0) + 1
  if (path === "/" && window.offline) return { ok:false, status:503, data:{} }
  if (path === "/news/daily/edition" && !window.published) return ok({generating:true, brief:null})
  if (blocked[path]) return new Promise(resolve => tasks.push(() => resolve(ok(blocked[path]))))
  if (path === "/tab-groups/clients") return ok([{id: "client", browser: "edge"}])
  if (path === "/tab-groups/tools/client") return ok({active: {name: "新状态", id: "one", windowIds: [1]}})
  if (path === "/tab-groups") return ok({items: [], browsers: []})
  if (path === "/knowledge/background") return ok({enabled: true, documents: 12, errors: 0, pending: 0})
  return old(command, args)
}
window.visibility = hidden => {
  Object.defineProperty(document, "hidden", {configurable: true, value: hidden})
  document.dispatchEvent(new Event("visibilitychange"))
}
"""


def exercise(browser: Browser) -> None:
    errors: list[str] = []
    page = browser.new_page(viewport={"width": 1150, "height": 820})
    page.set_default_timeout(6000)
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.clock.install()
    serve_build(page, set())
    page.add_init_script("(" + BRIDGE + ")();\n" + WATCH)
    page.goto(ORIGIN)

    def count(path: str) -> int:
        return page.evaluate("path => counts[path] || 0", path)

    def hide_and_return(path: str) -> None:
        before = count(path)
        assert before > 0
        page.evaluate("visibility(true)")
        page.clock.run_for(18000)
        print(path, "hidden calls in 18s", count(path) - before)
        assert count(path) == before
        page.evaluate("visibility(false)")
        page.wait_for_function("([path, n]) => counts[path] === n+1", arg=[path, before])
        assert count(path) == before + 1

    expect(page.get_by_text("日报正在生成…")).to_be_visible()
    page.evaluate("visibility(true)")
    connections, daily = count("/connections"), count("/news/daily/edition")
    page.clock.run_for(18000)
    print("后台 18 秒内授权和日报额外请求", count("/connections") - connections, count("/news/daily/edition") - daily)
    assert count("/connections") == connections and count("/news/daily/edition") == daily
    page.evaluate("window.published=true; visibility(false)")
    expect(page.get_by_text("日报文章1", exact=True)).to_be_visible()
    assert count("/connections") == connections + 1 and count("/news/daily/edition") == daily + 1
    page.clock.run_for(4500)
    assert count("/news/daily/edition") == daily + 1
    page.get_by_role("button", name="查看工作空间").click()
    expect(page.get_by_text("正在使用 · 新状态")).to_be_visible()
    status = "/tab-groups/tools/client"
    print("工作空间预览和完整列表请求次数", count("/workspaces?limit=1"), count("/workspaces"))
    assert count("/workspaces?limit=1") == 1
    hide_and_return(status)
    assert count("/workspaces") == 2  # 打开工作空间、窗口恢复
    page.evaluate("p => blocked[p] = {active: {name:'旧状态', id:'one', windowIds:[1]}}", status)
    page.clock.run_for(6500)
    page.wait_for_function("tasks.length === 1")
    before = count(status)
    page.clock.run_for(18000)
    assert count(status) == before
    page.evaluate("visibility(true); visibility(false)")
    assert count(status) == before
    page.evaluate("p => {tasks.shift()(); delete blocked[p]}", status)
    page.wait_for_function("n => counts['/tab-groups/tools/client'] === n+1", arg=before)
    expect(page.get_by_text("正在使用 · 新状态")).to_be_visible()
    expect(page.get_by_text("正在使用 · 旧状态")).to_have_count(0)

    page.get_by_role("tab", name="标签归档").click()
    page.wait_for_function("counts['/tab-groups'] > 0")
    hide_and_return("/tab-groups")
    workspace_count = count(status)
    archive_count = count("/tab-groups")
    page.get_by_role("button", name="设置", exact=True).click()
    page.get_by_role("tab", name="笔记集成").click()
    page.wait_for_function("counts['/knowledge/background'] > 0")
    hide_and_return("/knowledge/background")
    assert count(status) == workspace_count and count("/tab-groups") == archive_count
    assert not errors, errors
    print("PASS 工作空间、标签归档、笔记集成在隐藏时暂停，显示后立即更新，慢请求不重叠")
    page.close()

    page = browser.new_page()
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.set_default_timeout(5000)
    page.clock.install()
    serve_build(page, set())
    page.add_init_script("(" + BRIDGE + ")();\n" + WATCH + "\nwindow.offline=true")
    page.goto(ORIGIN)
    expect(page.get_by_text("本机服务未连接", exact=False)).to_be_visible()
    page.clock.run_for(32000)
    expect(page.get_by_text("本机服务未连接", exact=False)).to_be_visible()
    expect(page.get_by_text("服务启动中", exact=True)).to_have_count(0)
    expect(page.get_by_text("凭据管理器", exact=False)).to_have_count(0)
    probes = count("/")
    page.clock.run_for(18000)
    print("服务离线超过 30 秒后，18 秒内探测次数", count("/") - probes)
    assert 1 <= count("/") - probes <= 2
    probes = count("/")
    page.evaluate("visibility(true)")
    page.clock.run_for(18000)
    assert count("/") == probes
    page.evaluate("window.offline=false; visibility(false)")
    expect(page.get_by_text("项目开发与调研", exact=True)).to_be_visible()
    assert count("/") == probes + 1
    assert not errors, errors
    page.close()
    print("PASS 断开后降低重试频率、最小化时暂停探测、恢复后仅检查一次")

    page = browser.new_page()
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.set_default_timeout(5000)
    page.clock.install()
    serve_build(page, set())
    page.add_init_script("(" + BRIDGE + ")();\n" + WATCH + """
        window.serviceStatus = {backend_starting:true, data_upgrading:true}
        window.offline = true
    """)
    page.goto(ORIGIN)
    expect(page.get_by_text("数据升级中", exact=True)).to_be_visible()
    page.clock.run_for(70000)
    expect(page.locator(".tk-feedback-log-info")).to_contain_text("正在升级本地数据")
    expect(page.locator(".tk-feedback-log-warning")).to_have_count(0)
    expect(page.get_by_text("请先连接本机服务", exact=False)).to_have_count(0)
    expect(page.get_by_role("button", name="管理工作空间")).to_be_enabled()
    assert page.evaluate("Object.keys(counts)") == []
    page.evaluate("window.serviceStatus.data_upgrading = false")
    page.clock.run_for(2200)
    expect(page.get_by_text("服务启动中", exact=True)).to_be_visible()
    expect(page.locator(".tk-feedback-log-info")).to_contain_text("正在启动本机服务")
    assert page.evaluate("Object.keys(counts)") == ["/"]
    page.evaluate("window.offline = false; window.serviceStatus.backend_starting = false")
    page.clock.run_for(2200)
    expect(page.get_by_text("项目开发与调研", exact=True)).to_be_visible()
    expect(page.get_by_text("服务已连接", exact=True)).to_be_visible()
    expect(page.get_by_text("正在升级本地数据", exact=False)).to_have_count(0)
    probes = count("/")
    page.clock.run_for(15000)
    assert count("/") == probes
    print("PASS 升级超过 70 秒仅显示进度，启动后自动连接，连接成功后停止探测")

    page.evaluate("window.serviceStatus = {data_upgrading:true, backend_starting:true, startup_issue:'数据检查失败'}")
    page.get_by_role("button", name="刷新连接").click()
    expect(page.locator(".tk-feedback-log-warning")).to_contain_text("数据检查失败")
    expect(page.get_by_text("数据升级中", exact=True)).to_have_count(0)
    expect(page.get_by_text("项目开发与调研", exact=True)).to_have_count(0)
    checks = page.evaluate("window.statusChecks")
    page.clock.run_for(16000)
    assert page.evaluate("window.statusChecks") == checks and count("/") == probes
    page.evaluate("window.serviceStatus = {}")
    page.get_by_role("button", name="刷新连接").click()
    expect(page.get_by_text("项目开发与调研", exact=True)).to_be_visible()
    assert not errors, errors
    page.close()
    print("PASS 明确的启动失败优先显示，停止自动探测，手动刷新后恢复")


if __name__ == "__main__":
    with sync_playwright() as pw:
        chromium = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        try:
            exercise(chromium)
        finally:
            chromium.close()
