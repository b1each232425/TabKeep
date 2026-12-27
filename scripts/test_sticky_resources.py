"""用合成磁贴验证按需加载、附件去重与切换后释放，所有请求限制为本地构建。"""
import os
from pathlib import Path

from playwright.sync_api import Browser, expect, sync_playwright

from benchmark_desktop_startup import ORIGIN, serve_build


BRIDGE = r"""
const callbacks = new Map(), listeners = new Map()
let next = 0
const state = window.fixture = {
  imageReads: {}, fail: false, hold: false, waiting: [], saves: [],
  note: {id: "id1", title: "预览", revision: 1, category: "", pinned: false, color: "#eaf4ff",
         updatedAt: "2026-01-01T00:00:00Z", viewMode: "edit",
         content: "![图一](sticky-asset://first.png)\n\n![图二](sticky-asset://first.png)"},
  change(content) {
    this.note.content = content
    this.note.revision++
    const handler = listeners.get("sticky-notes-changed")
    callbacks.get(handler)({payload:{action:"save",noteId:"id1"}})
  }
}
window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {unregisterListener: () => {}}
window.__TAURI_INTERNALS__ = {
  metadata: {currentWindow: {label: "sticky-note-id1"}, currentWebview: {label: "sticky-note-id1"}},
  transformCallback(fn) { callbacks.set(++next, fn); return next },
  invoke: async (cmd,args) => {
    if (cmd === "plugin:event|listen") {
      listeners.set(args.event, args.handler)
      return args.handler
    }
    if (cmd === "sticky_notes_list_categories") return []
    if (cmd === "sticky_notes_get") return structuredClone(state.note)
    if (cmd === "plugin:window|destroy") state.closed = true
    if (cmd === "sticky_notes_load_image") {
      const name = args.fileName
      state.imageReads[name] = (state.imageReads[name] || 0) + 1
      if (state.hold) await new Promise(resolve => state.waiting.push(resolve))
      if (state.fail) throw Error("附件不可用")
      return "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==#" + name
    }
    if (cmd === "sticky_notes_save") {
      state.saves.push(args.draft)
      state.note = {...state.note, ...args.draft, revision: state.note.revision+1}
      return structuredClone(state.note)
    }
    return null
  }
}
"""


def exercise(browser: Browser) -> None:
    files: set[Path] = set()
    errors: list[str] = []
    page = browser.new_page(viewport={"width": 670, "height": 520})
    page.set_default_timeout(6000)
    page.on("pageerror", lambda err: errors.append(str(err)))
    serve_build(page, files)
    page.add_init_script(BRIDGE)
    page.goto(ORIGIN + "/?view=sticky-note-tile&noteId=id1")
    images = page.locator(".tk-sticky-tile-content img")
    expect(images).to_have_count(2)
    expect(images.first).to_have_attribute("alt", "图一")
    assert page.evaluate("fixture.imageReads") == {"first.png": 1}
    tile = set(files)
    print("Tile JS + CSS bytes", sum(path.stat().st_size for path in tile if path.suffix in {".js", ".css"}))
    print("Tile scripts", [path.stem.split("-")[0] for path in tile if path.suffix == ".js"])

    # 正文更新但附件仍在使用时，不应发起新读取。
    page.evaluate("fixture.change(fixture.note.content + '\\n\\n附注')")
    expect(page.get_by_text("附注", exact=True)).to_be_visible()
    expect(images).to_have_count(2)
    assert page.evaluate("fixture.imageReads['first.png']") == 1
    page.evaluate("fixture.change('移除旧图')")
    expect(images).to_have_count(0)
    page.evaluate("fixture.change('![第一张](sticky-asset://first.png)')")
    expect(images).to_have_count(1)
    assert page.evaluate("fixture.imageReads['first.png']") == 2, "移除图片后仍一直复用旧附件"
    # 慢请求不得覆盖新图片，读取失败不能永久留在缓存里。
    page.evaluate("fixture.hold=true; fixture.change('![慢](sticky-asset://slow.png)')")
    page.wait_for_function("fixture.waiting.length === 1")
    page.evaluate("fixture.hold=false; fixture.fail=true; fixture.change('![新](sticky-asset://new.png)')")
    expect(page.get_by_text("图片无法显示")).to_be_visible()
    page.evaluate("fixture.fail=false; fixture.change('重试')")
    expect(page.get_by_text("重试", exact=True)).to_be_visible()
    page.evaluate("fixture.change('![新](sticky-asset://new.png)')")
    expect(images).to_have_count(1)
    page.evaluate("fixture.waiting[0]()")
    expect(images).to_have_attribute("alt", "新")
    assert page.evaluate("fixture.imageReads['new.png']") == 2
    assert not any(path.name.startswith("RichNote-") for path in tile)
    page.evaluate("fixture.change('一段可编辑的正文')")
    expect(page.get_by_text("一段可编辑的正文", exact=True)).to_be_visible()
    page.get_by_role("button", name="打开便签编辑器").click()
    body = page.get_by_role("textbox", name="便签正文")
    expect(body).to_have_text("一段可编辑的正文")
    expect(body).to_be_focused()
    assert any(path.name.startswith("RichNote-") and path.suffix == ".js" for path in files - tile)
    body.fill("修改内容")
    expect(body).to_have_text("修改内容")
    page.get_by_role("button", name="关闭便签窗口").click()
    page.wait_for_function("fixture.closed")
    assert page.evaluate("fixture.note.content") == "修改内容", page.evaluate("fixture.saves.map(d => d.content)")
    assert not errors, errors
    print("PASS 磁贴按需加载、图片去重与释放、迟到响应、失败重试、编辑后保存")
    page.close()

    # 同一张本地图片同时出现在富文本和分栏预览中，也只读取一次。
    editor = browser.new_page(viewport={"width": 1100, "height": 650})
    editor.set_default_timeout(6000)
    editor.on("pageerror", lambda err: errors.append(str(err)))
    serve_build(editor, set())
    # 模拟正文仍在加载时，用户已经将光标放在标题框。
    editor.add_init_script(BRIDGE + """
    const titleReady = new MutationObserver(() => {
      const title = document.querySelector('input[aria-label="便签标题"]')
      if (title) { titleReady.disconnect(); title.focus() }
    })
    titleReady.observe(document, {childList:true, subtree:true})
    """)
    editor.goto(ORIGIN + "/?view=sticky-note&noteId=id1")
    expect(editor.locator(".tk-rich img[src]")).to_have_count(2)
    editor.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
    expect(editor.get_by_role("textbox", name="便签标题")).to_be_focused(timeout=1200)
    editor.get_by_role("button", name="分栏阅读", exact=True).click()
    expect(editor.locator(".tk-sticky-split-preview img[src]")).to_have_count(2)
    assert editor.evaluate("fixture.imageReads['first.png']") == 1
    editor.get_by_role("button", name="关闭分栏阅读", exact=True).click()
    editor.get_by_role("button", name="Markdown 源码", exact=True).click()
    expect(editor.locator("textarea[aria-label='便签正文']")).to_be_visible()
    editor.get_by_role("button", name="富文本编辑", exact=True).click()
    expect(editor.locator(".tk-rich img[src]")).to_have_count(2)
    assert editor.evaluate("fixture.imageReads['first.png']") == 2
    assert not errors, errors
    editor.close()

    fallback = browser.new_page(viewport={"width": 670, "height": 520})
    fallback.set_default_timeout(6000)
    fallback.on("pageerror", lambda err: errors.append(str(err)))
    serve_build(fallback, set())
    fallback.add_init_script(BRIDGE)
    fallback.route("**/RichNote-*.js", lambda route: route.abort())
    fallback.goto(ORIGIN + "/?view=sticky-note&noteId=id1")
    source = fallback.locator("textarea[aria-label='便签正文']")
    expect(source).to_have_value(fallback.evaluate("fixture.note.content"))
    expect(fallback.get_by_text("富文本编辑器未能加载，已切换到 Markdown 源码。")).to_be_visible()
    source.fill("离线改稿")
    fallback.get_by_role("button", name="关闭便签窗口").click()
    fallback.wait_for_function("fixture.note.content === '离线改稿'")
    assert not errors, errors
    fallback.close()
    print("PASS 富文本与分栏共用图片，切换源码释放附件，编辑器加载失败可继续写作")


if __name__ == "__main__":
    with sync_playwright() as pw:
        chromium = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        try:
            exercise(chromium)
        finally:
            chromium.close()
