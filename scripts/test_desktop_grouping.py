"""从桌面分组预览到确认，全程使用虚构窗口，不接入浏览器配置。"""
import os

from playwright.sync_api import Browser, Locator, expect, sync_playwright

from benchmark_desktop_startup import ORIGIN, serve_build
from test_overview import BRIDGE


SCENARIO = """
const original = window.__TAURI_INTERNALS__.invoke
const ok = data => ({status:200,ok:true,data})
window.requests = []
window.applied = []
window.testMode = "domain"
window.__TAURI_INTERNALS__.invoke = async (cmd,args) => {
  if (cmd !== "backend_request") return original(cmd,args)
  if (args.path === "/tab-groups/clients") return ok([{id:"edge-one", browser:"edge"}])
  if (args.path === "/tab-groups/tools/edge-one") {
    if (args.body.action === "group-preview") return ok({
      windowId:103,
      domainGroups: testMode === "legacy" ? undefined : testMode === "single"
        ? {} : {"1":"example.org", "2":"example.org"},
      tabs:["同站标签一","同站标签二","独立站点"].map((title,index) => ({
        id:index+1, groupId:index+20, title, url:index === 2 ? "https://other.test" : "https://example.org/"+index
      }))
    })
    window.applied.push(args.body)
    return ok({createdGroups:1, skipped:0, failedGroups:0})
  }
  if (args.path === "/classify") {
    window.requests.push(args.body)
    if (testMode === "offline") return ok({error:"模型连接超时"})
    if (testMode === "topic") return ok({mode:"topic",result:{"1":"项目","2":"项目","3":"其他"}})
    return ok({mode:"domain",result:{}})
  }
  return original(cmd,args)
}
"""


def exercise(browser: Browser) -> None:
    errors: list[str] = []
    page = browser.new_page(viewport={"width": 1000, "height": 760})
    page.set_default_timeout(4000)
    page.on("pageerror", lambda error: errors.append(str(error)))
    serve_build(page, set())
    page.add_init_script("(" + BRIDGE + ")();\n" + SCENARIO)
    page.goto(ORIGIN)

    def button(name: str) -> Locator:
        return page.get_by_role("button", name=name, exact=True)

    button("标签管理").click()
    page.get_by_role("tab", name="标签分组").click()
    button("分组预览").click()
    expect(page.get_by_text("按域名整理下列标签页", exact=False)).to_be_visible()
    expect(page.get_by_text("同站标签一")).to_be_visible()
    expect(page.get_by_text("独立站点")).to_have_count(0)
    assert page.evaluate("requests.length === 1 && requests[0].domainFallback && !applied.length")
    button("应用分组").click()
    expect(page.get_by_text("已创建 1 个分组。")).to_be_visible()
    applied, = page.evaluate("applied")
    assert applied["windowId"] == 103 and applied["mode"] == "domain"
    assert [(tab["id"], tab["groupId"]) for tab in applied["tabs"]] == [(1, 20), (2, 21)]
    assert applied["result"] == {"1": "example.org", "2": "example.org"}
    button("完成").click()

    for mode, message in (("legacy", "请更新 TabKeep 浏览器扩展"), ("single", "当前窗口没有同一网站"),
                          ("offline", "模型连接超时")):
        page.evaluate("mode => window.testMode=mode", mode)
        button("分组预览").click()
        expect(page.get_by_text(message)).to_be_visible()
        expect(button("应用分组")).to_have_count(0)
        button("取消").click()

    page.evaluate("window.testMode='topic'")
    page.get_by_placeholder("学习", exact=True).fill("项目")
    button("添加").click()
    button("分组预览").click()
    expect(page.get_by_text("应用后会重新整理下列标签页", exact=False)).to_be_visible()
    assert page.evaluate("requests.at(-1).categories[0].name") == "项目"
    button("应用分组").click()
    button("完成").click()
    assert page.evaluate("applied.length===2 && applied[1].mode==='topic' && applied[1].tabs.length===3")
    assert not errors, errors
    page.close()
    print("PASS 域名分组与主题预览共用快照，取消、模型故障、没有同站页面和旧版扩展不触发应用")


if __name__ == "__main__":
    with sync_playwright() as pw:
        chrome = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        exercise(chrome)
        chrome.close()
