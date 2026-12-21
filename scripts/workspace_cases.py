"""通过桌面端和扩展在独立浏览器中切换，检查保存边界与保护路径。"""
from typing import Callable

from fastapi.testclient import TestClient
from playwright.sync_api import Page, Worker, expect


def exercise(page: Page, worker: Worker, api: TestClient, click: Callable[[str], None], endpoint: str) -> None:
    def action(name: str, **options: object) -> dict:
        return worker.evaluate("cmd => runTabTool(cmd)", {"action": "workspace-" + name, **options})

    def active() -> dict:
        return action("status").get("active", {})

    def versions(key: str) -> list[dict]:
        return [v for v in api.get("/workspaces").json() if v["id"] == key]

    click("保存当前窗口")
    page.get_by_label("工作空间名称").fill("开发项目")
    expect(page.get_by_role("switch", name="自动保存这些窗口")).to_be_checked()
    for i in (2, 3, 4):
        page.get_by_label(f"选择窗口 {i}").uncheck()
    click("保存快照")
    expect(page.get_by_text("正在使用 · 开发项目")).to_be_visible()
    original = active()
    assert len(original["windowIds"]) == 1
    source = original["windowIds"][0]
    key = original["id"]
    others = set(worker.evaluate("ws.captureWindows()")["windowIds"]) - {source}
    worker.evaluate("id => chrome.tabs.create({windowId:id,url:endpoint+'/sample/new',active:true})", source)
    for _ in range(24):
        page.wait_for_timeout(250)
        if versions(key)[0]["automatic"]:
            break
    history = versions(key)
    assert history[0]["automatic"] and history[0]["tabs"] == history[-1]["tabs"] + 1, (history, active(), worker.evaluate("ws.captureWindows()"))
    assert history[0]["windows"] == 1
    action("sync")
    assert versions(key) == history
    click("保存进度")
    expect(page.get_by_text("已保存手动快照。")).to_be_visible()
    assert not versions(key)[0]["automatic"]
    print("PASS 限定窗口、事件自动保存、相同数据去重与手动快照")

    target = {"name": "阅读项目", "browser": "chrome", "windows": [{
        "focused": True, "groups": [], "tabs": [
            dict(url=f"{endpoint}/sample/study{i}", title="Reading", active=i == 0, pinned=False, group=-1)
            for i in range(4)]}]}
    second = api.post("/workspaces", json=target).json()["id"]
    click("刷新")
    page.get_by_text("阅读项目", exact=True).first.click()
    click("切换到此空间")
    click("确认切换")
    expect(page.get_by_text("正在使用 · 阅读项目")).to_be_visible()
    current = active()
    assert current["id"] == second
    captured = worker.evaluate("ws.captureWindows()")
    assert set(captured["windowIds"]) == others | set(current["windowIds"]), (captured["windowIds"], source, others)
    assert source not in captured["windowIds"]
    managed = current["windowIds"][0]
    extra = next(iter(others))
    action("window", previous=second, windowId=extra)
    assert extra in active()["windowIds"]
    action("window", previous=second, windowId=extra)
    assert active()["windowIds"] == [managed]
    print("PASS 切换收纳、独立窗口保护、加入和排除窗口")

    worker.evaluate("() => { globalThis.endpoint='http://127.0.0.1:1' }")
    failed = action("switch", previous=second, workspaceId=key)
    assert failed.get("error") and active()["id"] == second
    assert worker.evaluate("ws.captureWindows()")["windowIds"] == captured["windowIds"]
    worker.evaluate("url=>{globalThis.endpoint=url}", endpoint)
    worker.evaluate("""async id => {
      const [t]=await chrome.tabs.query({windowId:id,active:true})
      await chrome.scripting.executeScript({target:{tabId:t.id},func:()=>{
        const input=document.createElement("textarea")
        document.body.append(input)
        input.value="unsaved"
      }})
    }""", managed)
    switched = action("switch", previous=second, workspaceId=key)
    assert "未全部收纳" in switched["message"], switched
    assert managed in worker.evaluate("ws.captureWindows()")["windowIds"]
    assert active()["id"] == key
    assert action("switch", previous=second, workspaceId=key).get("error")
    print("PASS 服务断开、未提交表单保护与过期切换拦截")
    assert action("switch", previous=key, workspaceId=second, expectedRevision=999).get("error")
    assert active()["id"] == key
    first_count = versions(key)[-1]["tabs"]
    rollback = action("switch", previous=key, workspaceId=key, revision=1)
    assert not rollback.get("error"), rollback
    assert versions(key)[0]["tabs"] == first_count and versions(key)[0]["automatic"]
    assert any(v["tabs"] == first_count + 1 for v in versions(key))
    print("PASS 旧版本回退、保留回退前进度与目标版本冲突")
    action("stop", previous=key)
    assert not active()
