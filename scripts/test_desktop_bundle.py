"""使用已构建的桌面资源验证按需加载和独立便签窗口，所有请求均隔离。"""
import os
from pathlib import Path

from playwright.sync_api import Browser, expect, sync_playwright

from benchmark_desktop_startup import ORIGIN, serve_build
from test_desktop_components import sticky_exports
from test_overview import BRIDGE


def exercise(browser: Browser) -> None:
    files: set[Path] = set()
    errors: list[str] = []
    page = browser.new_page(viewport={"width": 1160, "height": 760})
    page.set_default_timeout(6000)
    page.on("pageerror", lambda error: errors.append(str(error)))
    serve_build(page, files)
    page.add_init_script("(" + BRIDGE + ")()")
    page.goto(ORIGIN)
    expect(page.get_by_text("项目开发与调研", exact=True)).to_be_visible()
    starting = set(files)
    assert not any(path.name.startswith(("StickyNote", "TabManagement", "SettingsSections")) for path in starting)
    expect(page.get_by_text("开发调试", exact=True)).to_have_count(0)
    page.get_by_role("button", name="查看工作空间").click()
    expect(page.get_by_role("tab", name="工作空间")).to_have_attribute("aria-selected", "true")
    page.get_by_role("tab", name="标签分组").click()
    expect(page.get_by_role("button", name="保存分组")).to_be_visible()
    page.get_by_role("button", name="设置", exact=True).click()
    expect(page.get_by_role("tab", name="通用")).to_be_visible()
    page.get_by_role("button", name="翻译", exact=True).click()
    expect(page.get_by_role("textbox", name="原文", exact=True)).to_be_visible()
    assert not any(path.name.startswith("StickyNote") for path in files)
    assert not errors, errors
    page.close()

    notes = browser.new_page(viewport={"width": 1120, "height": 850})
    notes.set_default_timeout(6000)
    notes.on("pageerror", lambda error: errors.append(str(error)))
    serve_build(notes, files)
    sticky_exports(notes, ORIGIN)
    assert any(path.name.startswith("StickyNoteEditor-") and path.suffix == ".js" for path in files - starting)
    assert not errors, errors
    notes.close()
    print("PASS desktop lazy routes, release menu, sticky editor and independent window")


if __name__ == "__main__":
    with sync_playwright() as pw:
        chromium = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        exercise(chromium)
        chromium.close()
