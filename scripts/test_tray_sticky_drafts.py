"""用隔离的生产构建和模拟桌面事件验证托盘休眠，不操作系统托盘。"""
import os
from pathlib import Path

from playwright.sync_api import Browser, expect, sync_playwright

from benchmark_desktop_startup import ORIGIN, serve_build
from test_overview import BRIDGE


STICKY_BRIDGE = """
const handlers = new Map()
let serial = 0
const api = window.__TAURI_INTERNALS__, original = api.invoke
const test = window.trayTest = {
  note: {id: "test", title: "初稿", content: "", category: "", pinned: false,
         color: "#eaf4ff", viewMode: "edit", updatedAt: "2026-01-01T00:00:00Z", revision: 1},
  sleeps: [], failure: "", hold: false, replies: [], rejectReply: false, writes: 0,
  quit(attempt) { handlers.get(test.quitListener)({payload: attempt}) },
  cancel(attempt) { handlers.get(test.cancelListener)({payload: attempt}) },
  sleep(generation) { handlers.get(test.listener)({payload: generation}) }
}
api.transformCallback = fn => { handlers.set(++serial, fn); return serial }
api.invoke = async (cmd, args) => {
  if (cmd === "plugin:event|listen") {
    if (args.event === "tray-sleep-request") test.listener = args.handler
    if (args.event === "tray-quit-request") test.quitListener = args.handler
    if (args.event === "tray-quit-cancelled") test.cancelListener = args.handler
    return args.handler
  }
  if (cmd === "finish_sticky_quit") {
    test.replies.push(args)
    if (test.rejectReply) throw new Error("已取消")
    return true
  }
  if (cmd === "plugin:event|unlisten" && test.listener === args.eventId) test.listener = null
  if (cmd === "sleep_main") return test.sleeps.push(args.generation)
  if (cmd === "sticky_notes_list") return [structuredClone(test.note)]
  if (cmd === "sticky_notes_get") return structuredClone(test.note)
  if (cmd === "sticky_notes_list_categories" || cmd === "list_sticky_note_tiles") return []
  if (cmd === "sticky_notes_save") {
    test.writes++
    if (test.hold) await new Promise(resolve => {
      test.release = () => { test.hold = false; test.release = null; resolve() }
    })
    if (test.failure) throw new Error(test.failure)
    test.note = {...test.note, ...args.draft, revision: test.note.revision + 1}
    return structuredClone(test.note)
  }
  return original(cmd, args)
}
"""


def exercise(browser: Browser) -> None:
    files: set[Path] = set()
    errors: list[str] = []
    page = browser.new_page(viewport={"width": 1160, "height": 760})
    page.set_default_timeout(5000)
    page.on("pageerror", lambda error: errors.append(str(error)))
    serve_build(page, files)
    page.add_init_script("(" + BRIDGE + ")();\n" + STICKY_BRIDGE)
    page.goto(ORIGIN)
    title = page.get_by_role("textbox", name="便签标题")
    notes = page.get_by_role("button", name="便签", exact=True)

    def overview() -> None:
        page.get_by_role("button", name="概览", exact=True).click()
        page.wait_for_function("!!trayTest.listener")

    expect(page.get_by_text("项目开发与调研", exact=True)).to_be_visible()
    expect(page.get_by_text("开发调试", exact=True)).to_have_count(0)
    assert not any(path.name.startswith(("StickyNote", "RichNote")) for path in files)
    page.wait_for_function("!!trayTest.listener")
    page.evaluate("trayTest.sleep(1)")
    page.wait_for_function("trayTest.sleeps.length === 1")

    # 保存失败的草稿在离开编辑区后仍留在该窗口内存中。
    notes.click()
    page.evaluate("trayTest.failure = '测试写入失败'")
    title.fill("保留我的修改")
    expect(page.get_by_text("测试写入失败", exact=True)).to_be_visible()
    overview()
    page.evaluate("trayTest.sleep(2)")
    assert page.evaluate("trayTest.sleeps") == [1], "尚有草稿时请求销毁窗口"
    notes.click()
    expect(title).to_have_value("保留我的修改")
    expect(page.get_by_text("测试写入失败", exact=True)).to_be_visible()
    page.evaluate("trayTest.failure = ''")
    page.get_by_role("button", name="重试保存").click()
    page.wait_for_function("trayTest.note.title === '保留我的修改'")
    overview()
    page.evaluate("trayTest.sleep(3)")
    page.wait_for_function("trayTest.sleeps.length === 2")
    assert page.evaluate("trayTest.sleeps") == [1, 3]

    # 离开编辑区触发的慢保存完成前不休眠，成功后允许本次休眠继续。
    notes.click()
    page.evaluate("trayTest.hold = true")
    title.fill("写入中")
    overview()
    page.wait_for_function("!!trayTest.release")
    page.evaluate("trayTest.sleep(4)")
    assert page.evaluate("trayTest.sleeps") == [1, 3]
    page.evaluate("trayTest.release()")
    page.wait_for_function("trayTest.sleeps.length === 3")
    assert page.evaluate("trayTest.sleeps") == [1, 3, 4]
    assert page.evaluate("trayTest.note.title") == "写入中"

    # 等待收尾期间已切回编辑器，旧的休眠请求不应再生效。
    notes.click()
    page.evaluate("trayTest.hold = true")
    title.fill("切回继续编辑")
    overview()
    page.wait_for_function("!!trayTest.release")
    page.evaluate("trayTest.sleep(5)")
    notes.click()
    page.wait_for_function("!trayTest.listener")
    page.evaluate("trayTest.release()")
    expect(title).to_have_value("切回继续编辑")
    assert page.evaluate("trayTest.sleeps") == [1, 3, 4]

    # 收尾失败后仍能找回冲突草稿，主动放弃并载入已保存内容后才可休眠。
    page.evaluate("trayTest.hold = true; trayTest.failure = 'STICKY_NOTE_CONFLICT:版本冲突'")
    title.fill("冲突草稿")
    overview()
    page.wait_for_function("!!trayTest.release")
    page.evaluate("trayTest.sleep(6); trayTest.release()")
    page.evaluate("trayTest.sleep(7)")
    assert page.evaluate("trayTest.sleeps") == [1, 3, 4]
    notes.click()
    expect(title).to_have_value("冲突草稿")
    page.once("dialog", lambda dialog: dialog.accept())
    page.get_by_role("button", name="载入最新内容").click()
    expect(title).to_have_value("切回继续编辑")
    overview()
    page.evaluate("trayTest.sleep(8)")
    page.wait_for_function("trayTest.sleeps.length === 4")
    assert page.evaluate("trayTest.sleeps") == [1, 3, 4, 8]
    page.wait_for_function("!!trayTest.quitListener && !!trayTest.cancelListener")
    # 主窗口离开编辑区且没有草稿，可以直接确认本轮退出。
    page.evaluate("trayTest.quit('clean')")
    page.wait_for_function("trayTest.replies.length === 1")
    assert page.evaluate("trayTest.replies[0]") == {"attempt": "clean", "ready": True}
    page.evaluate("trayTest.cancel('clean')")
    notes.click()
    expect(title).to_be_visible()
    # 不等自动保存，直接按托盘退出。重复请求不能造成两次写入，旧取消不能解锁新一轮。
    writes = page.evaluate("trayTest.failure = ''; trayTest.hold = true; trayTest.writes")
    title.fill("托盘退出前的最后输入")
    page.evaluate("trayTest.quit('save'); trayTest.quit('save'); trayTest.cancel('clean')")
    page.wait_for_function("!!trayTest.release")
    assert page.evaluate("document.getElementById('root').inert")
    assert page.evaluate("trayTest.replies.length") == 1
    page.evaluate("trayTest.release()")
    page.wait_for_function("trayTest.replies.length === 2")
    assert page.evaluate("trayTest.note.title") == "托盘退出前的最后输入"
    assert page.evaluate("trayTest.replies.at(-1)") == {"attempt": "save", "ready": True}
    assert page.evaluate("trayTest.writes") == writes + 1
    page.evaluate("trayTest.cancel('save')")
    # 正在保存时取消本轮，晚到的完成信号不得进入下一轮。
    page.evaluate("trayTest.hold = true")
    title.fill("慢保存")
    page.evaluate("trayTest.quit('slow')")
    page.wait_for_function("!!trayTest.release")
    page.evaluate("trayTest.cancel('slow'); trayTest.release()")
    page.wait_for_function("trayTest.note.title === '慢保存'")
    assert page.evaluate("trayTest.replies.length") == 2
    page.evaluate("trayTest.failure = 'STICKY_NOTE_CONFLICT:版本冲突'")
    title.fill("未确认的修改")
    page.evaluate("trayTest.quit('conflict')")
    page.wait_for_function("trayTest.replies.length === 3")
    assert page.evaluate("trayTest.replies.at(-1)") == {"attempt": "conflict", "ready": False}
    page.evaluate("trayTest.cancel('conflict')")
    expect(title).to_have_value("未确认的修改")
    overview()
    page.evaluate("trayTest.rejectReply = true; trayTest.quit('detached')")
    page.wait_for_function("trayTest.replies.length === 4 && !document.getElementById('root').inert")
    assert page.evaluate("trayTest.replies.at(-1)") == {"attempt": "detached", "ready": False}
    notes.click()
    expect(title).to_have_value("未确认的修改")
    assert not errors, errors
    page.close()

    # 独立窗口也参与同一流程，IPC 卡住时界面最终必须能恢复。
    editor = browser.new_page(viewport={"width": 850, "height": 650})
    editor.set_default_timeout(6500)
    editor.on("pageerror", lambda error: errors.append(str(error)))
    serve_build(editor, set())
    editor.add_init_script("(" + BRIDGE + ")();\n" + STICKY_BRIDGE + """
        api.metadata.currentWindow.label = "sticky-note-test"
        api.metadata.currentWebview.label = "sticky-note-test"
    """)
    editor.clock.install()
    editor.goto(ORIGIN + "/?view=sticky-note&noteId=test")
    title = editor.get_by_role("textbox", name="便签标题")
    expect(title).to_be_visible()
    editor.evaluate("trayTest.hold = true")
    title.fill("独立便签")
    editor.evaluate("trayTest.quit('individual')")
    editor.wait_for_function("!!trayTest.release")
    assert editor.evaluate("trayTest.replies.length") == 0
    editor.evaluate("trayTest.release()")
    editor.wait_for_function("trayTest.replies.length === 1")
    assert editor.evaluate("trayTest.replies[0]") == {"attempt": "individual", "ready": True}
    assert editor.evaluate("trayTest.note.title") == "独立便签"
    editor.evaluate("trayTest.cancel('individual'); trayTest.hold = true")
    title.fill("超时后继续")
    editor.evaluate("trayTest.quit('timeout')")
    editor.wait_for_function("!!trayTest.release")
    editor.clock.fast_forward(12500)
    assert not editor.evaluate("document.getElementById('root').inert")
    editor.evaluate("trayTest.release()")
    editor.wait_for_function("trayTest.note.title === '超时后继续'")
    assert editor.evaluate("trayTest.replies.length") == 1
    assert not errors, errors
    editor.close()


if __name__ == "__main__":
    with sync_playwright() as playwright:
        chromium = playwright.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        exercise(chromium)
        chromium.close()
    print("PASS 托盘休眠、退出前保存、取消、迟到回执、冲突草稿与通信失败")
