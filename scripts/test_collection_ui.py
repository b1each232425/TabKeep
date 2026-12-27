"""用临时笔记库验证桌面端智能归档设置。"""
import os
from unittest.mock import patch
from urllib.parse import urlsplit
from uuid import uuid4

from test_history_sessions_ui import BRIDGE, DIST, FastAPI, IsolatedBackendState, Route, TestClient, expect, storage, sync_playwright
from routers import notes


def check() -> None:
    state = IsolatedBackendState("collection-ui-" + uuid4().hex)
    vault = state.setup() / "vault"
    try:
        (vault / "求职/面试").mkdir(parents=True)
        token = uuid4().hex
        storage._state.update(apiToken=token, noteAdapter=dict(provider="obsidian", vault=str(vault)))
        app = FastAPI()
        app.include_router(notes.router)
        with TestClient(app, headers={"X-TabKeep-Token": token}) as api, sync_playwright() as pw:
            def intercept(route: Route) -> None:
                req = route.request
                url = urlsplit(req.url)
                asset = (DIST / (url.path.lstrip("/") or "index.html")).resolve()
                if url.netloc != "fixture.test":
                    route.abort()
                elif url.path == "/notes/discover":
                    alias = str(vault).replace("\\", "\\\\").upper() + "/" if os.name == "nt" else str(vault)
                    route.fulfill(json={"vaults": [alias, str(vault/"second")], "siyuan": None, "requires_auth": False})
                elif url.path.startswith("/notes/"):
                    target = url.path + ("?" + url.query if url.query else "")
                    res = api.request(req.method, target, content=req.post_data, headers={"Content-Type": "application/json"})
                    route.fulfill(status=res.status_code, json=res.json())
                elif asset.is_relative_to(DIST) and asset.is_file():
                    route.fulfill(path=asset)
                else:
                    route.abort()

            browser = pw.chromium.launch(headless=True, executable_path=os.getenv("CHROMIUM_PATH"))
            page = browser.new_page(viewport={"width": 1160, "height": 800})
            page.set_default_timeout(3500)
            page.route("**/*", intercept)
            page.add_init_script(BRIDGE.replace("/history/", "/notes/").replace(
                'const defaults={', 'const defaults={"/knowledge/background":{enabled:true,scope:"test",approved:false,documents:218,semantic:true,pending:0,errors:0},'))
            page.goto("http://fixture.test")
            page.get_by_role("button", name="设置", exact=True).click()
            page.get_by_role("tab", name="笔记集成", exact=True).click()
            page.get_by_text("整理新收藏", exact=True).click()
            panel = page.locator("section.tk-panel").filter(has=page.get_by_role("heading", name="智能归档", exact=True))
            expect(panel.get_by_role("switch")).to_have_count(1)
            expect(panel.get_by_role("checkbox")).to_have_count(0)
            if output := os.getenv("TABKEEP_UI_SCREENSHOTS"):
                page.screenshot(path=os.path.join(output, "collection.png"), full_page=True)
            panel.get_by_text("自动保存", exact=True).click()
            expect(panel.get_by_role("radio", name="自动保存")).to_be_checked()
            more = panel.get_by_text("保存选项", exact=True)
            more.click()
            expect(panel.get_by_role("checkbox")).to_have_count(5)
            learn = panel.get_by_role("checkbox", name="记住手动选择的目录")
            original = learn.is_checked()
            learn.click()
            more.click()
            panel.get_by_role("button", name="取消修改").click()
            page.get_by_text("整理新收藏", exact=True).click()
            more.click()
            assert learn.is_checked() == original
            learn.click()
            more.click()
            panel.get_by_text("确认后保存", exact=True).click()
            prefs = panel.get_by_role("textbox", name="整理偏好")
            prefs.fill("面试相关内容放到 求职/面试")
            panel.get_by_text("预览整理效果", exact=True).click()
            page.get_by_label("网页地址", exact=True).fill("https://github.com/org/demo")
            page.get_by_label("网页标题", exact=True).fill("Java 面试")
            page.get_by_role("button", name="预览", exact=True).click()
            expect(page.get_by_text("符合整理偏好", exact=False)).to_be_visible()
            expect(panel.get_by_text("保存目录　求职/面试")).to_be_visible()
            assert not storage.get_collection().enabled
            page.get_by_label("网页标题", exact=True).fill("新的主题")
            expect(panel.get_by_text("符合整理偏好", exact=False)).to_have_count(0)
            panel.get_by_role("button", name="保存归档设置", exact=True).click()
            expect(page.get_by_text("取消修改", exact=True)).to_have_count(0)
            assert storage.get_collection().preferences.endswith("求职/面试")
            assert storage.get_collection().learn != original
            assert storage.get_collection().confirm
            assert not list(vault.rglob("*.md"))
            page.get_by_role("button", name="设置", exact=True).click()
            page.get_by_role("tab", name="笔记集成", exact=True).click()
            second = page.get_by_role("button", name="Obsidian · second")
            expect(second).to_be_visible()
            locations = page.get_by_role("group", name="收藏位置", exact=True)
            expect(locations.get_by_role("button")).to_have_count(3)
            current = locations.get_by_role("button", name="Obsidian · vault")
            expect(current).to_have_attribute("aria-pressed", "true")
            expect(current).to_contain_text("当前使用")
            sync = page.get_by_role("button", name="立即同步", exact=True)
            expect(sync).to_be_visible()
            assert sync.bounding_box()["width"] < locations.bounding_box()["width"] / 2
            assert abs(page.get_by_text("已收录 218 篇笔记").bounding_box()["x"] - locations.bounding_box()["x"]) < 2
            if output := os.getenv("TABKEEP_UI_SCREENSHOTS"):
                page.screenshot(path=os.path.join(output, "notes.png"), full_page=True)
            expect(page.get_by_label("笔记库或 Markdown 文件夹路径")).to_be_hidden()
            second.click()
            expect(second).to_have_attribute("aria-pressed", "true")
            expect(current).to_have_attribute("aria-pressed", "false")
            expect(current).to_contain_text("当前使用")
            page.get_by_role("button", name="取消修改", exact=True).click()
            expect(second).to_have_attribute("aria-pressed", "false")
            second.click()
            page.get_by_text("高级设置", exact=True).click()
            expect(page.get_by_role("textbox", name="笔记库或 Markdown 文件夹路径")).to_have_value(str(vault/"second"))
            page.get_by_text("高级设置", exact=True).click()
            page.get_by_role("button", name="测试连接", exact=True).click()
            expect(page.get_by_text("连接成功。点击「保存设置」后生效。")).to_be_visible()
            assert storage.get_note_adapter().vault == str(vault)
            page.get_by_role("button", name="取消修改", exact=True).click()
            expect(current).to_have_attribute("aria-pressed", "true")
            # 另一窗口先修改了归档设置。拒绝旧保存且允许复制草稿后显式重新载入。
            prefs.fill("并发中的输入放到 求职/面试")
            storage.set_collection(storage.get_collection().model_copy(update={"confirm": False}))
            panel.get_by_role("button", name="保存归档设置").click()
            reload = panel.get_by_role("button", name="放弃本次修改并重新加载")
            expect(reload).to_be_visible()
            expect(prefs).to_have_value("并发中的输入放到 求职/面试")
            assert not storage.get_collection().confirm
            reload.click()
            expect(panel.get_by_role("radio", name="自动保存")).to_be_checked()
            expect(prefs).to_have_value("面试相关内容放到 求职/面试")
            assert not list(vault.rglob("*.md"))
            storage._state.update(noteAdapter=dict(provider="siyuan", defaultNotebook="test"))

            async def siyuan(path: str, payload: dict) -> dict:
                if path.endswith("lsNotebooks"):
                    return dict(code=0, data=dict(notebooks=[dict(id="test", name="技术学习")]))
                assert path.endswith("/query/sql")
                rows = [dict(id="001", hpath="/人工智能/RAG")] if "d.id>''" in payload["stmt"] else []
                return dict(code=0, data=rows)

            with patch("services.note.siyuan.SiYuanAdapter._post", side_effect=siyuan):
                page.goto("http://fixture.test")
                page.get_by_role("button", name="设置", exact=True).click()
                page.get_by_role("tab", name="笔记集成", exact=True).click()
                page.get_by_text("整理新收藏", exact=True).click()
                panel.get_by_text("预览整理效果", exact=True).click()
                page.get_by_label("网页地址", exact=True).fill("https://github.com/org/project")
                page.get_by_label("网页标题", exact=True).fill("RAG 实践")
                page.get_by_role("button", name="预览", exact=True).click()
                expect(page.get_by_text("保存目录　技术学习/人工智能/RAG", exact=False)).to_be_visible()
                panel.get_by_role("button", name="保存归档设置", exact=True).click()
                expect(page.get_by_text("取消修改", exact=True)).to_have_count(0)
                assert storage.get_collection().enabled
                assert not storage.get_collection().preferences
            page.get_by_role("tab", name="网页摘要", exact=True).click()
            page.locator("summary").filter(has_text="自定义摘要").click()
            page.get_by_text("自定义 Markdown 排版", exact=True).click()
            editor = page.get_by_label("Markdown 输出模板")
            expect(editor).to_be_enabled()
            expect(page.get_by_role("button", name="复习问题", exact=True)).to_be_disabled()
            page.get_by_role("button", name="预览示例笔记").click()
            sample = page.get_by_role("article", name="示例笔记")
            expect(sample).to_contain_text("读完一本书")
            expect(sample).not_to_contain_text("复习问题")
            page.get_by_role("button", name="继续编辑").click()
            if output := os.getenv("TABKEEP_UI_SCREENSHOTS"):
                editor.evaluate("el => el.scrollIntoView({block:'center'})")
                page.screenshot(path=os.path.join(output, "summary-editor.png"))
            saved = storage.get_summary_template()
            editor.fill("# 我的笔记")
            editor.press("Control+a")
            page.get_by_role("button", name="网页标题", exact=True).click()
            expect(editor).to_have_value("{{title}}")
            page.get_by_role("button", name="原文摘录", exact=True).click()
            draft = editor.input_value()
            assert draft.startswith("{{title}}\n\n{% if key_excerpts %}") and draft.endswith("{% endif %}")
            page.get_by_role("button", name="预览示例笔记").click()
            expect(page.get_by_role("article", name="示例笔记")).to_contain_text("先回忆，再重读")
            page.get_by_role("button", name="继续编辑").click()
            expect(editor).to_have_value(draft)
            editor.fill("{{unknown}}")
            page.get_by_role("button", name="预览示例笔记").click()
            expect(page.get_by_text("未知模板变量", exact=False)).to_be_visible()
            assert storage.get_summary_template() == saved
            browser.close()
            print("PASS 智能归档设置、预览与保存，摘要模板插入、预览与语法检查")
    finally:
        state.teardown()


if __name__ == "__main__":
    check()
