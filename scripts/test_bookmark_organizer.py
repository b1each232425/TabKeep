"""构建扩展后，在临时 Chromium 配置中验证原生收藏夹预览、移动和撤销。"""
import json
import os
import re
import shutil
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.sync_api import BrowserContext, Page, expect, sync_playwright

DIST = Path(__file__).resolve().parents[1] / "extension/build/chrome-mv3-prod"


def exercise(ctx: BrowserContext, granted: bool) -> None:
    worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker", timeout=8000)
    url = worker.url.replace("/fixture.js", "/tabs/bookmarks.html")
    errors: list[str] = []

    def open_tab() -> Page:
        page = ctx.new_page()
        page.on("pageerror", lambda exc: errors.append(str(exc)))
        page.set_default_timeout(5000)
        page.goto(url)
        return page

    if not granted:
        popup = ctx.new_page()
        popup.goto(worker.url.replace("/fixture.js", "/popup.html"))
        with ctx.expect_page(timeout=5000) as tab:
            popup.get_by_role("link", name="整理收藏夹").click(timeout=5000)
        page = tab.value
        expect(page).to_have_url(url)
        expect(page.get_by_role("button", name="允许访问收藏夹")).to_be_enabled()
        expect(page.get_by_label("整理范围")).to_have_count(0)
        assert not page.evaluate("chrome.permissions.contains({permissions:['bookmarks']})")
        # 拒绝授权后不读书签，可再次发起授权。
        page.evaluate("""() => {
            chrome.permissions.request = async ({permissions}) => {
                if (permissions.join() !== 'bookmarks') throw Error()
                return false
            }
        }""")
        page.get_by_role("button", name="允许访问收藏夹").click()
        expect(page.get_by_role("status")).to_contain_text("未获得权限")
        expect(page.get_by_role("button", name="允许访问收藏夹")).to_be_enabled()
        assert not errors, errors
        print("PASS 扩展弹窗进入整理页，未授权时只展示授权入口")
        return

    scope = worker.evaluate("""async () => {
        const root = (await chrome.bookmarks.getTree())[0].children[0]
        const create = (parentId, title, url) => chrome.bookmarks.create({parentId, title, url})
        const folder = await create(root.id, "资源收藏夹")
        await create(folder.id, "项目甲", "https://github.com/example/a")
        const dev = await create(folder.id, "开发")
        await create(dev.id, "原有项目", "https://github.com/example/old")
        await create(folder.id, "游戏甲", "https://store.steampowered.com/app/100/")
        await create(folder.id, "待核对", "https://unknown.test/item")
        await create(folder.id, "项目乙", "https://github.com/example/b")
        await create(folder.id, "游戏乙", "https://store.steampowered.com/app/200/")
        return folder.id
    }""")

    def snapshot() -> list[dict]:
        # 比较编号、地址和原始顺序，忽略浏览器自动更新的文件夹修改时间。
        return worker.evaluate("""async id => {
            const read = ({id, title, url, children}) => ({id, title, url, children: children?.map(read)})
            return (await chrome.bookmarks.getSubTree(id))[0].children.map(read)
        }""", scope)

    original = snapshot()
    page = open_tab()
    expect(page.get_by_label("整理范围", exact=True)).to_have_value(scope)
    apply = page.get_by_role("button", name="移动 4 条书签", exact=True)
    expect(apply).to_be_enabled()
    page.set_viewport_size({"width": 390, "height": 790})
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    page.set_viewport_size({"width": 1200, "height": 800})
    item = page.get_by_role("checkbox", name="选择 项目甲", exact=True)
    item.uncheck()
    expect(page.get_by_role("button", name="移动 3 条书签", exact=True)).to_be_enabled()
    item.check()
    group = page.get_by_role("checkbox", name="选择整个分类 游戏", exact=True)
    group.uncheck()
    expect(page.get_by_role("button", name="移动 2 条书签", exact=True)).to_be_enabled()
    group.check()
    assert snapshot() == original
    apply.click()
    expect(page.get_by_role("button", name="撤销上次整理")).to_be_enabled()
    moved = snapshot()
    assert len(moved) == 3, moved
    by_title = {node["title"]: node for node in moved}
    assert by_title["开发"]["id"] == original[1]["id"]
    assert by_title["开发"]["children"] == original[1]["children"] + [original[0], original[4]]
    assert by_title["游戏"]["children"] == [original[2], original[5]]
    assert by_title["待核对"] == original[3]
    page.close()

    reopened = open_tab()
    reopened.get_by_role("button", name="撤销上次整理").click()
    expect(reopened.get_by_role("button", name="移动 4 条书签", exact=True)).to_be_enabled()
    assert snapshot() == original
    assert not errors, errors
    print("PASS 窄屏、预览无写入、单条勾选、复用和新建目录、重开页面后撤销并恢复原顺序")


def check() -> None:
    assert (DIST / "tabs/bookmarks.html").is_file(), "请先在 extension 目录运行 pnpm build"
    manifest = json.loads((DIST / "manifest.json").read_text(encoding="utf8"))
    assert "bookmarks" in manifest["optional_permissions"] and "bookmarks" not in manifest["permissions"]
    chromium = os.getenv("CHROMIUM_PATH") or next(
        (Path.home() / "AppData/Local/ms-playwright").glob("chromium-*/chrome-win64/chrome.exe"), None
    )
    with TemporaryDirectory() as folder, sync_playwright() as pw:
        ext = shutil.copytree(DIST, Path(folder) / "extension")
        # 只运行打包后的整理页面，替换后台以隔离桌面服务、同步和用户配置。
        (ext / "fixture.js").write_text("chrome.runtime.onInstalled.addListener(() => {})", encoding="utf8")
        for granted in (False, True):
            (ext / "manifest.json").write_text(json.dumps({
                "manifest_version": 3, "name": "Bookmark fixture", "version": "1",
                "permissions": ["storage", "bookmarks"] if granted else ["storage"],
                "optional_permissions": [] if granted else ["bookmarks"],
                "background": {"service_worker": "fixture.js"}
            }), encoding="utf8")
            ctx = pw.chromium.launch_persistent_context(
                Path(folder) / f"profile-{granted}", channel="chromium", headless=True,
                executable_path=chromium, args=[f"--disable-extensions-except={ext}", f"--load-extension={ext}"]
            )
            try:
                ctx.route(re.compile(r"^https?://"), lambda route: route.abort())
                exercise(ctx, granted)
            finally:
                ctx.close()


if __name__ == "__main__":
    check()
