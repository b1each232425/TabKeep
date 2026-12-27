"""Test desktop overview navigation with isolated browser fixtures and no real tab actions."""
import os
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

BRIDGE = """() => {
  const now = new Date().toISOString()
  const url = "https://example.test/guide"
  const work = {id:"one", name:"项目开发与调研", browser:"edge", windows:2, groups:4, tabs:26, saved:now,revision:1}
  const list = (title) => window.empty ? [] : Array.from({length:5}, (_,i) => ({
    id:String(i), documentId:String(i), title: i===1 ? "长标题".repeat(80) : title+(i+1), at:now, saved:now,
    domain:"example.test", source:"技术社区", url:url+i
  }))
  window.opened=[]
  window.newsWindows=[]
  window.overviewRequests=[]
  window.__TAURI_INTERNALS__={
    metadata:{currentWindow:{label:"main"},currentWebview:{label:"main"}},transformCallback:()=>1,
    invoke:async(cmd,args)=>{
      if(cmd==="get_desktop_status")return {ok:true}
      if(cmd==="get_sticky_note_shortcut_config")return {newNoteHotkey:"Ctrl+Alt+N",toggleWindowHotkey:"Ctrl+Alt+J"}
      if(cmd==="open_news_window")return window.newsWindows.push(args)
      if(cmd==="open_external_target")return window.opened.push(args.target)
      if(cmd.includes("listen"))return 1
      if(cmd!=="backend_request")return null
      window.overviewRequests.push(args.path)
      const path=args.path.split("?")[0]
      const data={
        "/":{}, "/config":{}, "/notes/config":{},
        "/connections":{browsers:[{id:"c",browser:"edge",online:true}],pending:[]},
        "/tabs":list("开发文档"),"/tab-groups/clients":[],
        "/tabs/summary":window.empty ? {total:0,hosts:{}} : {total:10,hosts:{
          "docs.example.test":2,"shop.example.test":1,"one.com.cn":1,"two.com.cn":1,
          "127.0.0.1":1,"192.168.0.1":1,"three.test":2}},
        "/workspaces":window.empty ? [] : [work],"/workspaces/one/1":{windows:[]},
        "/read-later":list("阅读清单"),"/history/query":{rows:list("浏览记录")},
        "/read-later/preview":{items:list("阅读清单").slice(0,3),total:window.empty ? 0 : 108},
        "/history/recent":list("浏览记录").slice(0,3),
        "/knowledge/documents":{items:list("收藏文章")},
        "/news/daily/edition":{brief:{stories:list("日报文章")}},
        "/news/browser-session":{ticket:"test"}, "/news/sources":{items:[], totalItemCount:0},
      }
      if(path in data && window.failed!==path)return {status:200,ok:true,data:data[path]}
      return {status:404,ok:false,data:{detail:"测试来源不可用"}}
    }
  }
  window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener:()=>{}}
}"""


def run() -> None:
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, executable_path=os.getenv("CHROMIUM_PATH"))
        page = browser.new_page()
        page.set_default_timeout(4500)
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.add_init_script("(" + BRIDGE + ")()")
        page.route("http://127.0.0.1:38471/**", lambda route: route.abort())
        page.route("http://127.0.0.1:38472/**", lambda route: route.abort())
        if target := os.getenv("TABKEEP_UI_URL"):
            page.goto(target)
        else:
            from benchmark_desktop_startup import ORIGIN, serve_build
            serve_build(page, set())
            page.goto(ORIGIN)

        def button(label: str):
            return page.get_by_role("button", name=label, exact=True)

        def tab(label: str):
            return page.get_by_role("tab", name=label, exact=True)

        expect(page.get_by_text("项目开发与调研", exact=True)).to_be_visible()
        expect(page.locator(".tk-home-counts dd")).to_have_text(["10", "6", "5"])
        page.get_by_text("域名分布", exact=True).click()
        expect(page.get_by_text("单页网站", exact=True).locator("..")).to_have_text("单页网站4")
        page.get_by_text("域名分布", exact=True).click()
        expect(page.get_by_text("稍后再看 · 108", exact=True)).to_be_visible()
        paths = page.evaluate("window.overviewRequests")
        assert {"/tabs/summary", "/history/recent", "/workspaces?limit=1", "/read-later/preview"} <= set(paths)
        assert not set(paths).intersection({"/tabs", "/history/query", "/workspaces", "/read-later",
                                            "/config", "/notes/config"}), paths
        expect(tab("网页摘要")).to_have_count(0)
        for width in (1250, 980, 720, 375):
            page.set_viewport_size({"width": width, "height": 790})
            page.wait_for_timeout(150)
            assert page.evaluate("document.querySelector('main').scrollWidth<=innerWidth"), width
            if out := os.getenv("TABKEEP_UI_SCREENSHOTS"):
                page.screenshot(path=Path(out) / f"overview-{width}.png")
        page.set_viewport_size({"width": 1100, "height": 790})
        page.get_by_text("收藏文章1").click()
        assert page.evaluate("window.opened") == ["https://example.test/guide0"]
        button("阅读日报").click()
        page.wait_for_function("window.newsWindows.length===1")
        assert page.evaluate("window.newsWindows[0]") == {"ticket": "test", "daily": True}
        button("资讯").click()
        page.wait_for_function("window.newsWindows.length===2")
        assert page.evaluate("window.newsWindows[1]") == {"ticket": "test", "daily": False}
        button("在浏览器中打开资讯").click()
        reader = "/news-reader/" if target else "http://127.0.0.1:38471/reader/"
        page.wait_for_function("path => window.opened.some(url => url.endsWith(path + '#ticket=test'))", arg=reader)
        page.evaluate("localStorage.setItem('news.openMode','last')")
        button("概览").click()
        button("阅读日报").click()
        page.wait_for_function("window.opened.some(url => url.includes('?view=daily#ticket=test'))")
        for label, target in [("查看工作空间", "工作空间"), ("查看全部", "稍后再看"),
                              ("查看浏览记录", "浏览记录"), ("智能清理", "智能清理标签页")]:
            button(label).click()
            expect(tab(target)).to_have_attribute("aria-selected", "true")
            button("概览").click()
        page.evaluate("window.failed='/read-later/preview'")
        button("刷新").click()
        expect(page.get_by_text("暂时无法读取，请刷新重试")).to_be_visible()
        expect(page.get_by_text("收藏文章1")).to_be_visible()
        page.evaluate("window.failed='';window.empty=true")
        button("刷新").click()
        expect(page.get_by_text("暂无待阅读的网页")).to_be_visible()
        expect(page.locator(".tk-home-counts dd")).to_have_text(["0", "0", "0"])
        expect(button("管理工作空间")).to_be_visible()
        page.evaluate("window.failed='/config'; window.overviewRequests=[]")
        button("设置").click()
        retry = button("重新读取")
        expect(retry).to_be_visible()
        model = page.get_by_placeholder("Qwen/Qwen3.5-4B", exact=True)
        expect(model).to_have_count(0)
        page.evaluate("window.failed=''")
        retry.click()
        expect(model).to_be_visible()
        model.fill("未保存的模型设置")
        assert "/notes/config" not in page.evaluate("window.overviewRequests")
        tab("通用").click()
        expect(model).not_to_be_visible()
        button("资讯打开方式，记住上次选择").click()
        page.get_by_role("option", name="独立窗口").click()
        assert page.evaluate("localStorage.getItem('news.openMode')") == "window"
        for title in ["网页摘要", "笔记集成"]:
            tab(title).click()
            expect(tab(title)).to_have_attribute("aria-selected", "true")
        page.wait_for_function("window.overviewRequests.includes('/notes/config')")
        tab("模型与服务").click()
        expect(model).to_have_value("未保存的模型设置")
        requests = page.evaluate("window.overviewRequests")
        assert requests.count("/config") == 2 and requests.count("/notes/config") == 1, requests
        expect(tab("标签分组")).to_have_count(0)
        button("标签管理").click()
        tab("标签分组").click()
        expect(page.get_by_text("标签分组样式", exact=True)).to_be_visible()
        expect(button("分组预览")).to_be_visible()
        expect(button("保存分组")).to_be_visible()
        page.get_by_placeholder("学习", exact=True).fill("未保存的分组")
        tab("工作空间").click()
        tab("标签分组").click()
        expect(page.get_by_placeholder("学习", exact=True)).to_have_value("未保存的分组")
        assert not errors, errors
        browser.close()
        print("Overview navigation, links, settings, layouts and fallback states passed")


if __name__ == "__main__":
    run()
