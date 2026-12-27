"""验证稍后再看与全局搜索的乱序响应和断线恢复，只使用本地构建和虚构数据。"""
import os

from playwright.sync_api import Browser, expect, sync_playwright

from benchmark_desktop_startup import ORIGIN, serve_build
from test_overview import BRIDGE

SCENARIO = """
const original = window.__TAURI_INTERNALS__.invoke
const paths = ["/tab-groups/open-tabs", "/workspaces", "/read-later"]
const calls = window.attempts = [0, 0, 0]
window.pendingLists = []
const ok = data => ({ok:true, status:200, data})
const row = (id, title) => ({
  id, title, url:"https://example.test/" + id, saved:"2026-01-01T00:00:00Z", pinned:0, source:"manual"
})
window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
  if (cmd !== "backend_request") return original(cmd, args)
  const i = paths.indexOf(args.path)
  if (window.searchTest && i >= 0) {
    if (++calls[i] === 1) return {ok:false, status:503, data:{detail:"暂时断开"}}
    if (i === 0) return ok([{...row(2,"恢复标签"), client:"one", browser:"edge"}])
    if (i === 1) return ok([{id:"workspace",name:"恢复工作空间",revision:2,browser:"edge",tabs:1}])
    return ok([row("queued","恢复稍后再看")])
  }
  if (i === 2) {
    if (window.hold) return new Promise(resolve => pendingLists.push(
      id => resolve(ok([row("keep","保留"), row(id, id)]))))
    return ok([row("keep","保留"), row("removed","已打开")])
  }
  if (args.path === "/tab-groups/clients") return ok([{id:"one",browser:"edge"}])
  return original(cmd,args)
}
"""


def exercise(browser: Browser) -> None:
    errors: list[str] = []
    page = browser.new_page(viewport={"width": 1120, "height": 860})
    page.set_default_timeout(4500)
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    serve_build(page, set())
    page.add_init_script("(" + BRIDGE + ")();\n" + SCENARIO)
    page.goto(ORIGIN)
    page.get_by_role("button", name="查看全部", exact=True).click()
    keep = page.get_by_role("checkbox", name="选择 保留")
    keep.check()
    page.get_by_role("checkbox", name="选择 已打开").check()
    page.evaluate("window.hold=true; dispatchEvent(new Event('focus')); dispatchEvent(new Event('focus'))")
    page.wait_for_function("pendingLists.length === 2")
    page.evaluate("pendingLists.pop()('新增')")
    fresh = page.get_by_role("checkbox", name="选择 新增")
    fresh.check()
    expect(keep).to_be_checked()
    expect(page.get_by_role("checkbox", name="选择 已打开")).to_have_count(0)
    page.evaluate("pendingLists.pop()('旧快照')")
    page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
    expect(fresh).to_be_checked(timeout=1000)
    expect(keep).to_be_checked()
    expect(page.get_by_role("checkbox", name="选择 旧快照")).to_have_count(0)
    print("PASS 迟到的旧结果不覆盖稍后再看和当前勾选")

    page.get_by_role("button", name="概览", exact=True).click()
    expect(page.get_by_text("项目开发与调研", exact=True)).to_be_visible()
    page.evaluate("window.searchTest=true")
    page.keyboard.press("Control+k")
    field = page.get_by_role("combobox", name="全局搜索")
    expect(page.get_by_text("工作空间、稍后再看暂时无法读取")).to_be_visible()
    field.fill("@标签 文档")
    expect(page.get_by_text("标签暂时无法读取")).to_be_visible()
    for source in ("标签", "工作空间", "稍后再看"):
        field.fill(f"@{source} 恢复")
        option = page.get_by_role("option").filter(has_text="恢复" + source)
        expect(option).to_be_visible()
        field.fill(f"@{source} 恢复{source}")
        expect(option).to_be_visible()
    assert page.evaluate("window.attempts") == [2, 2, 2]
    assert not errors, errors
    print("PASS 全局搜索在同一窗口重试已失败来源，成功后继续复用")
    page.close()


if __name__ == "__main__":
    with sync_playwright() as pw:
        chrome = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        try:
            exercise(chrome)
        finally:
            chrome.close()
