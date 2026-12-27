"""离线模拟截图、划词和字幕窗口的延迟响应，不接触系统剪贴板与屏幕。"""
import os

from playwright.sync_api import Browser, Page, expect, sync_playwright

from benchmark_desktop_startup import ORIGIN, serve_build


BRIDGE = """
const callbacks = new Map(), events = new Map()
let serial = 0
const test = window.ocrTest = {
  caption: "甲", requests: [], frames: 0, cancel: 0, installed: true, regionRuns: 0,
  positions: 0, savedConfigs: [],
  hold(name) { return new Promise(resolve => { test[name] = value => {
    delete test[name]
    resolve(value)
  } }) },
  send(name, value) { callbacks.get(events.get(name))?.({payload: value}) },
  selection(text) {
    test.send("selection-result-updated", {ok: true, translatedText: text, message: text + "完成"})
  },
  screenshot(text) {
    test.send("ocr-result-updated", {ok: true, phase: "done", text, message: text + "完成"})
  },
}
Object.defineProperty(navigator, "clipboard", {value: {writeText: () => test.hold("copied")}})
window.fetch = async url => {
  if (String(url).endsWith("/region/config")) {
    if (location.search.includes("slow")) await test.hold("readConfig")
    return Response.json({ok:true, config:{passThrough:false}})
  }
  if (String(url).endsWith("/input_translate")) return Response.json(await test.hold("translated"))
  throw new Error("模拟窗口收到未知请求")
}
window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {unregisterListener() {}}
window.__TAURI_INTERNALS__ = {
  metadata: {currentWindow: {label: "mock"}, currentWebview: {label: "mock"}},
  transformCallback(fn) { callbacks.set(++serial, fn); return serial },
  async invoke(cmd, args) {
    if (cmd === "plugin:event|listen") {
      events.set(args.event, args.handler)
      return args.handler
    }
    if (cmd === "plugin:event|emit") return test.send(args.event, args.payload)
    if (cmd === "plugin:window|outer_position") { test.positions++; return {x:18,y:20} }
    if (cmd === "plugin:window|inner_size") return {width:620,height:420}
    if (cmd === "set_region_box_config") {
      test.savedConfigs.push(args.config)
      return args.config
    }
    if (cmd === "get_latest_selection_translate_result") return test.hold("snapshot")
    if (cmd === "get_latest_ocr_result") return {ok:true, phase:"done", text:"原文"}
    if (cmd === "cancel_screen_selection" && ++test.cancel === 1) throw Error("模拟取消失败")
    if (cmd === "backend_request" && args.path === "/ocr/components")
      return {ok:true, data:[{id:"paddle", installed:test.installed, size:1024}]}
    if (cmd === "set_region_box_passthrough") {
      if (!args.passThrough && test.holdStop) await test.hold("stopped")
      return {passThrough:args.passThrough}
    }
    if (cmd === "run_region_translate") {
      test.regionRuns++
      return {ok:true, text:"模拟", translatedText:"完成"}
    }
    if (cmd === "region_frame_key") { test.frames++; return test.caption }
    if (cmd === "run_region_monitor_ocr") return {ok:true, text:test.caption}
    if (cmd === "translate_region_live_text") {
      test.requests.push(args.text)
      const answer = await test.hold("reply" + test.requests.length)
      if (!answer) throw Error("模拟翻译失败")
      return {ok:true, text:args.text, translatedText:answer, phase:"done"}
    }
  },
}
"""


def settle(page: Page) -> None:
    page.evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))")


def selected_text(page: Page) -> None:
    page.wait_for_function("!!ocrTest.snapshot")
    page.evaluate("ocrTest.selection('新译文')")
    expect(page.locator("pre")).to_have_text("新译文")
    page.evaluate("ocrTest.snapshot({ok:true, phase:'translate', message:'旧翻译中'})")
    settle(page)
    assert page.locator("pre").inner_text() == "新译文", "划词初始化覆盖了新事件"
    page.get_by_title("复制译文").click()
    page.evaluate("ocrTest.selection('第二条')")
    expect(page.locator("pre")).to_have_text("第二条")
    page.evaluate("ocrTest.copied()")
    settle(page)
    assert page.locator(".tk-region-notice").inner_text() == "第二条完成"


def screenshot(page: Page) -> None:
    translate = page.get_by_role("button", name="翻译为简体中文")
    translate.click()
    page.wait_for_function("!!ocrTest.translated")
    expect(translate).to_be_disabled()
    page.evaluate("ocrTest.translated({ok:false, detail:'模拟翻译失败'})")
    expect(page.locator("pre").last).to_contain_text("模拟翻译失败")
    assert page.locator(".tk-badge").inner_text() == "需处理", "翻译失败时仍显示完成"
    expect(page.get_by_title("复制译文")).to_be_disabled()
    translate.click()
    page.wait_for_function("!!ocrTest.translated")
    page.evaluate("ocrTest.translated({ok:true, translatedText:'重试成功'})")
    expect(page.locator("pre").last).to_have_text("重试成功")
    expect(page.locator(".tk-badge")).to_have_text("完成")
    page.evaluate("ocrTest.screenshot('第二次')")
    expect(page.locator("pre")).to_have_text(["第二次"])
    translate.click()
    page.wait_for_function("!!ocrTest.translated")
    page.evaluate("ocrTest.screenshot('第三次')")
    # 切换前有原文和翻译两个区域，等第三次重绘结束并确认只剩一个原文区域。
    expect(page.locator("pre")).to_have_text(["第三次"])
    page.evaluate("ocrTest.translated({ok:true, translatedText:'已过期'})")
    settle(page)
    expect(page.locator("pre")).to_have_text(["第三次"])
    page.get_by_title("复制识别文本").click()
    page.evaluate("ocrTest.screenshot('第四次')")
    expect(page.locator("pre")).to_have_text("第四次")
    page.evaluate("ocrTest.copied()")
    settle(page)
    expect(page.get_by_text("第四次完成")).to_be_visible()


def caption(page: Page) -> None:
    page.get_by_title("翻译模式").select_option("subtitle")
    start = page.get_by_role("button", name="实时字幕")
    stop = page.get_by_role("button", name="停止监测")
    start.click()
    page.wait_for_function("!!ocrTest.reply1")
    stop.click()
    expect(page.get_by_text("已停止自动翻译")).to_be_visible()
    page.evaluate("ocrTest.caption='乙'; ocrTest.frames=0")
    start.click()
    page.wait_for_function("ocrTest.frames >= 2")
    assert page.evaluate("ocrTest.requests") == ["甲", "乙"], "上次慢请求卡住了新一轮字幕"
    page.evaluate("ocrTest.reply1('已过期')")
    page.evaluate("ocrTest.reply2(null)")
    expect(page.get_by_text("模拟翻译失败", exact=False)).to_be_visible()
    page.get_by_role("button", name="重试翻译").click()
    page.wait_for_function("!!ocrTest.reply3")
    page.evaluate("ocrTest.reply3('新译文')")
    expect(page.locator("pre")).to_have_text("新译文")
    assert page.evaluate("ocrTest.requests") == ["甲", "乙", "乙"]
    # 本次监测中仍需限制并发，跳过请求期间已经消失的字幕。
    page.evaluate("ocrTest.caption='丙'")
    page.wait_for_function("!!ocrTest.reply4")
    page.evaluate("ocrTest.caption='丁'; ocrTest.frames=0")
    page.wait_for_function("ocrTest.frames >= 2")
    page.evaluate("ocrTest.caption='戊'; ocrTest.frames=0")
    page.wait_for_function("ocrTest.frames >= 2")
    assert page.evaluate("ocrTest.requests.slice(3)") == ["丙"]
    page.evaluate("ocrTest.reply4('旧译文')")
    page.wait_for_function("!!ocrTest.reply5")
    assert page.evaluate("ocrTest.requests.slice(3)") == ["丙", "戊"]
    page.evaluate("ocrTest.reply5('最新译文')")
    expect(page.locator("pre")).to_have_text("最新译文")
    page.evaluate("ocrTest.holdStop=true")
    stop.click()
    page.wait_for_function("!!ocrTest.stopped")
    assert not start.is_enabled(), "停止尚未恢复穿透设置时就能再次启动"
    page.evaluate("ocrTest.stopped()")
    expect(start).to_be_enabled()


def shortcuts(page: Page) -> None:
    page.get_by_title("翻译模式").select_option("subtitle")
    page.evaluate("ocrTest.installed = false")
    for key in ("Alt+t", "Alt+m"):
        page.keyboard.press(key)
        expect(page.get_by_role("dialog", name="文字识别")).to_be_visible()
        page.keyboard.press(key)
        page.get_by_role("button", name="关闭", exact=True).click()
    assert page.evaluate("ocrTest.regionRuns === 0 && ocrTest.frames === 0")
    page.evaluate("ocrTest.installed = true")
    page.keyboard.press("Alt+t")
    page.wait_for_function("ocrTest.regionRuns === 1")
    expect(page.locator("pre")).to_have_text("完成")


def cancel(page: Page) -> None:
    expect(page.locator(".tk-capture-hint")).to_be_visible()
    page.keyboard.press("Escape")
    page.wait_for_function("ocrTest.cancel === 1")
    page.keyboard.press("Escape")
    assert page.evaluate("ocrTest.cancel") == 2, "取消失败后选区窗口无法再次退出"


def region_config(page: Page) -> None:
    page.wait_for_function("!!ocrTest.readConfig")
    page.evaluate("ocrTest.send('tauri://move', {x:18,y:20})")
    page.evaluate("""ocrTest.send("region-config-updated", {
        sourceLang:"English", targetLang:"日本語", translationDisplayMode:"both", passThrough:true,
    })""")
    page.wait_for_function("ocrTest.savedConfigs.length === 1")
    page.evaluate("ocrTest.readConfig()")
    settle(page)
    if "region-panel" in page.url:
        assert page.get_by_title("目标语言").input_value() == "日本語", "旧配置覆盖了新目标语言"
    else:
        assert not page.locator(".tk-region-drag-surface").count(), "旧配置覆盖了穿透设置"
    page.evaluate("ocrTest.send('tauri://move', {x:18,y:20})")
    page.wait_for_function("ocrTest.positions >= 2")
    settle(page)
    assert page.evaluate("ocrTest.savedConfigs.map(item => item.targetLang)") == ["日本語"]


def exercise(browser: Browser) -> None:
    cases = [("selection-panel", selected_text), ("ocr-result", screenshot), ("region-panel", caption),
             ("region-panel", shortcuts), ("capture", cancel), ("region-panel&slow", region_config),
             ("region-box&slow", region_config)]
    for view, check in cases:
        errors: list[str] = []
        page = browser.new_page()
        page.set_default_timeout(4000)
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.add_init_script(BRIDGE)
        serve_build(page, set())
        page.goto(f"{ORIGIN}/?view={view}")
        check(page)
        page.close()
        assert not errors, errors


if __name__ == "__main__":
    with sync_playwright() as pw:
        chrome = pw.chromium.launch(headless=True, executable_path=os.getenv("CHROMIUM_PATH"))
        exercise(chrome)
        chrome.close()
    print("PASS desktop OCR results")
