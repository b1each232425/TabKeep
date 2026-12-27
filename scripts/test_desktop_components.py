"""在运行中的桌面 Vite 服务上验证组件。仅请求开发预览和拦截后的示例数据。"""
import os
import re
from pathlib import Path

from playwright.sync_api import Locator, Page, Route, expect, sync_playwright


def preview(page: Page, root: str) -> None:
    page.goto(root + "/?view=components")
    page.wait_for_load_state("networkidle")
    expect(page.get_by_role("heading", name="组件预览")).to_be_visible()
    for width in (375, 768, 1120):
        page.set_viewport_size({"width": width, "height": 850})
        assert page.evaluate("document.querySelector('main').scrollWidth<=innerWidth")
        if width==375:
            page.get_by_role("button",name="时间范围，全部时间").click()
            assert page.get_by_role("dialog").evaluate("e=>e.scrollWidth<=e.clientWidth")
            page.keyboard.press("Escape")
    def button(name: str) -> Locator:
        return page.get_by_role("button", name=name, exact=True)

    if out := os.getenv("TABKEEP_UI_SCREENSHOTS"):
        page.screenshot(path=Path(out) / "components.png")
    expect(button("不可用")).to_be_disabled()
    expect(button("保存中")).to_be_disabled()
    page.get_by_role("searchbox").fill("设计")
    page.get_by_role("switch").click()
    expect(page.get_by_role("checkbox")).not_to_be_checked()
    button("精简").click()
    expect(button("精简")).to_have_attribute("aria-pressed", "true")
    page.get_by_text("展开查看").click()
    expect(page.get_by_text("当前分类为 编程开发")).to_be_visible()
    button("选择分类，编程开发").click()
    page.get_by_role("combobox").fill("新闻")
    page.keyboard.press("Enter")
    expect(button("选择分类，新闻资讯")).to_be_visible()
    button("分类 · 2").click()
    page.get_by_role("combobox").fill("协作")
    page.keyboard.press("Enter")
    expect(page.get_by_role("option", name="协作")).to_have_attribute("aria-selected","true")
    button("完成").click()
    button("移除筛选 协作").click()
    expect(button("分类 · 2")).to_be_visible()
    button("时间范围，全部时间").click()
    page.get_by_label("开始日期").fill("2026-02-01")
    page.get_by_label("结束日期").fill("2026-01-01")
    expect(button("应用")).to_be_disabled()
    button("2026-01-31").click()
    page.keyboard.press("ArrowRight")
    expect(button("2026-02-01")).to_be_focused()
    button("2026-02-03").click()
    if out:
        page.wait_for_timeout(210)
        page.screenshot(path=Path(out) / "calendar.png")
    button("应用").click()
    button("时间范围，2026-01-31 至 2026-02-03").click()
    button("清空").click()
    button("应用").click()
    expect(button("时间范围，全部时间")).to_be_visible()
    button("操作").click()
    expect(page.get_by_role("menuitem", name="复制")).to_be_disabled()
    page.keyboard.press("ArrowDown")
    page.keyboard.press("Enter")
    expect(page.get_by_role("alertdialog")).to_be_visible()
    expect(page.get_by_role("alertdialog").get_by_role("button",name="取消")).to_be_focused()
    page.keyboard.press("Escape")
    expect(button("操作")).to_be_focused()
    page.get_by_role("tab",name="基础控件").focus()
    page.keyboard.press("ArrowRight")
    expect(page.get_by_role("tab",name="数据展示")).to_have_attribute("aria-selected","true")
    expect(page.get_by_role("status",name="正在加载")).to_be_visible()
    expect(page.get_by_text("没有匹配项")).to_be_visible()
    table = page.get_by_role("table")
    expect(table.get_by_role("row")).to_have_count(5)
    button("访问次数").click()
    expect(table.get_by_role("row").nth(1)).to_contain_text("测试用例")
    button("下一页").click()
    expect(button("第 2 页")).to_have_attribute("aria-current","page")
    button("第 4 页").click()
    expect(button("下一页")).to_be_disabled()
    button("试用命令面板").click()
    page.get_by_role("combobox").fill("反馈")
    page.keyboard.press("Enter")
    button("编辑名称").click()
    expect(page.get_by_label("清单名称")).to_be_focused()
    page.get_by_label("清单名称").fill("浏览资料")
    button("保存").click()
    expect(page.get_by_text("名称已更新")).to_be_visible()
    button("关闭提示").click()
    button("查看详情").click()
    page.get_by_role("button",name=re.compile("^详情分类")).click()
    page.get_by_role("option", name="协作").click()
    expect(button("详情分类，协作")).to_be_visible()
    page.keyboard.press("Escape")
    expect(button("查看详情")).to_be_focused()
    button("移除示例").click()
    button("确认").click()
    expect(page.get_by_text("示例已移除")).to_be_visible()
    expect(page.get_by_text("示例已移除")).not_to_be_visible(timeout=6500)


def mock(route: Route) -> None:
    path = route.request.url.split("/")[-1]
    data = {
        "tab-groups": {"items":[dict(id="a", title="交互设计参考", browser="edge", color="blue",
            browserOnline=True, browserReady=True, isOpen=False, updatedAt="2026-01-01T00:00:00Z",
            tabs=[dict(title="控件指南",url="https://example.test/ui")])],"browsers":[]},
        "config": {"markdownPaths": [], "enabled": True},
        "stats": {"documents": 12, "paragraphs": 120, "chunks": 150},
        "health": {"issues": [], "repairableIssues": [], "checkedAt": "2026-01-01T00:00:00Z"},
        "logs": {"items": []},
        "search": {"ok":True, "items":[
            dict(documentId=str(i%2), chunkId=str(i), sourceType="markdown" if i%2==0 else "siyuan",
                 title="界面设计指南" if i%2==0 else "笔记"+"长标题"*60,
                 path="docs/design.md", content=content)
            for i,content in enumerate(["控件之间保持一致的间距，方便扫读。","来源测试","优先展示当前任务的常用操作。"])]},
        "clients":[{"id":"one","browser":"chrome"}],
        "read-later":[dict(title="网页 "+str(i), url="https://example.test/"+str(i), id=str(i),
                           pinned=0,source="manual",saved="2026-01-01T00:00:00Z") for i in range(20)],
        "one":{"rows":[dict(id=i,title=kind,kind=kind,url="https://example.test/",idleHours=1)
                       for i,kind in enumerate(["blank","duplicate"])]},
        "query":{"total":21793,"rows":[dict(title="网页",id=11,url="https://example.test/",
                 domain="example.test",at="2026-01-01T00:00:00Z",browser="chrome",transition="typed")],
                 "snapshot":11,"domains":[],"more":False},
    }.get(path,[])
    route.fulfill(json=data,headers={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"*",
                                   "Access-Control-Allow-Methods":"GET,POST,PUT,OPTIONS"})


def sticky_exports(page: Page, root: str) -> None:
    """隔离桌面命令，验证导出时的版本、目标和保存顺序。"""
    page.add_init_script("""const test = window.notesTest = {
      dialogs: [], exports: [], saves: [], notes: ["甲", "乙"].map((title, i) => ({
        id: String(i), title, content: i ? "正文 乙" : "", category: "", color: "#eaf4ff",
        revision: 1, pinned: false, viewMode: "edit", updatedAt: "2026-01-01T00:00:00Z",
      }))
    }
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {unregisterListener: () => {}}
    window.__TAURI_INTERNALS__ = {
      metadata: {currentWindow: {label: "main"}, currentWebview: {label: "main"}},
      transformCallback: () => 1, invoke: async (cmd, args) => {
        if (cmd === "get_desktop_status") return {ok:true}
        if (cmd === "backend_request") {
          const data = {"/tabs":[], "/tabs/summary":{total:0, hosts:{}}, "/history/recent":[],
            "/read-later/preview":{total:0,items:[]}, "/connections":{pending:[], browsers:[]}}
          return {ok:true, status:200, data:data[args.path] ?? {}}
        }
        if (cmd === "sticky_notes_list") return structuredClone(test.notes)
        if (cmd === "sticky_notes_list_categories" || cmd === "list_sticky_note_tiles") return []
        if (cmd === "sticky_notes_get") return structuredClone(test.notes[args.id])
        if (cmd === "sticky_notes_save_image") {
          await new Promise(done => { test.releaseImage = done })
          return {fileName:"figure.png", markdownUrl:"sticky-asset://figure.png"}
        }
        if (cmd === "sticky_notes_load_image") return "data:image/png;base64,"
        if (cmd === "plugin:window|destroy") test.destroyed = true
        if (cmd === "sticky_notes_save") {
          const draft = args.draft
          test.saves.push(draft)
          if (test.hold) await new Promise(done => { test.release = () => { test.hold = false; done() } })
          if (test.failure) throw new Error(test.failure)
          const old = test.notes[draft.id]
          if (old.revision !== draft.revision) throw new Error("STICKY_NOTE_CONFLICT:便签已更新")
          test.notes[draft.id] = {...old, ...draft, revision: old.revision + 1}
          return structuredClone(test.notes[draft.id])
        }
        if (cmd === "plugin:dialog|save") {
          test.dialogs.push(args.options.defaultPath)
          if (test.changeDuringDialog) test.notes[0].revision++
          return test.cancel ? null : args.options.defaultPath
        }
        if (cmd === "sticky_notes_export_markdown") {
          const note = test.notes[args.id]
          if (args.revision !== note.revision) throw new Error("便签版本不一致")
          test.exports.push({...args, content:note.content})
        }
        if (cmd.includes("listen")) return 1
        return null
      }
    }""")
    page.goto(root + "/?reminders=1")

    def button(name: str) -> Locator:
        return page.get_by_role("button", name=name, exact=True)

    def export_from_list(name: str) -> None:
        button(name).click(button="right")
        page.get_by_role("menuitem", name="导出 Markdown").click()

    button("全部").click()
    title = page.get_by_role("textbox", name="便签标题")
    body = page.get_by_role("textbox", name="便签正文")
    expect(title).to_have_value("甲")
    page.evaluate("notesTest.hold = true")
    title.fill("中间稿")
    button("导出").click()
    page.wait_for_function("() => !!notesTest.release")
    button("导出").click()
    assert page.evaluate("notesTest.dialogs") == []
    title.fill("最后一稿")
    body.fill("最后的内容")
    page.evaluate("notesTest.release()")
    page.wait_for_function("() => notesTest.exports.length === 1")
    assert page.evaluate("notesTest.exports[0]") == {
        "id": "0", "path": "最后一稿.md", "revision": 3, "content": "最后的内容",
    }

    # 保存失败后只阻止对应便签的导出。手工撤销后不能恢复出已放弃的旧稿。
    page.evaluate("notesTest.failure = '存储空间不足'")
    title.fill("放弃的修改")
    export_from_list("最后一稿")
    expect(page.get_by_text("存储空间不足", exact=True)).to_be_visible()
    expect(page.get_by_text(re.compile("未能导出|未导出"))).to_be_visible()
    assert page.evaluate("notesTest.dialogs.length") == 1
    export_from_list("乙")
    page.wait_for_function("() => notesTest.exports.length === 2")
    assert page.evaluate("notesTest.exports[1]") == {
        "id": "1", "path": "乙.md", "revision": 1, "content": "正文 乙",
    }
    expect(title).to_have_value("放弃的修改")
    title.fill("最后一稿")
    page.evaluate("notesTest.failure = ''")
    button("乙").click()
    button("最后一稿").click()
    expect(title).to_have_value("最后一稿")
    expect(page.get_by_text("已找回未保存的修改")).to_have_count(0)

    page.evaluate("notesTest.cancel = true")
    button("导出").click()
    page.wait_for_function("() => notesTest.dialogs.length === 3")
    assert page.evaluate("notesTest.exports.length") == 2

    # 点击另一条便签时，原编辑器会卸载。此时右键原条目也应等待之前的保存。
    page.evaluate("notesTest.cancel = false; notesTest.hold = true; notesTest.release = null")
    title.fill("切换前改名")
    button("乙").click()
    page.wait_for_function("() => !!notesTest.release")
    export_from_list("最后一稿")
    assert page.evaluate("notesTest.dialogs.length") == 3
    page.evaluate("notesTest.release()")
    page.wait_for_function("() => notesTest.exports.length === 3")
    assert page.evaluate("notesTest.exports[2]") == {
        "id": "0", "path": "切换前改名.md", "revision": 4, "content": "最后的内容",
    }
    expect(title).to_have_value("乙")

    # 图片尚未写入时不能导出没有这张图的版本。
    page.locator('.tk-sticky-editor input[type="file"]').evaluate("""input => {
      const files = new DataTransfer()
      files.items.add(new File(["sample"], "figure.png", {type:"image/png"}))
      input.files = files.files
      input.dispatchEvent(new Event("change", {bubbles:true}))
    }""")
    page.wait_for_function("() => !!notesTest.releaseImage")
    button("导出").click()
    assert page.evaluate("notesTest.dialogs.length") == 4
    page.evaluate("notesTest.releaseImage()")
    page.wait_for_function("() => notesTest.exports.length === 4")
    assert "sticky-asset://figure.png" in page.evaluate("notesTest.exports[3].content")

    button("切换前改名").click()
    page.evaluate("notesTest.hold = true; notesTest.release = null")
    title.fill("快速切回")
    button("乙").click()
    page.wait_for_function("() => !!notesTest.release")
    button("切换前改名").click()
    button("导出").click()
    assert page.evaluate("notesTest.dialogs.length") == 5
    page.evaluate("notesTest.release()")
    page.wait_for_function("() => notesTest.exports.length === 5")
    assert page.evaluate("notesTest.exports[4].path") == "快速切回.md"
    expect(title).to_have_value("快速切回")

    # 选择保存路径期间若其他窗口更新内容，旧版本请求必须被拒绝。
    page.evaluate("notesTest.changeDuringDialog = true")
    button("导出").click()
    expect(page.get_by_text("便签版本不一致", exact=True)).to_be_visible()
    assert page.evaluate("notesTest.exports.length") == 5
    title.fill("冲突时保留")
    button("导出").click()
    expect(button("载入最新内容")).to_be_visible()
    expect(page.get_by_text(re.compile("未能导出|未导出"))).to_be_visible()
    expect(title).to_have_value("冲突时保留")
    assert page.evaluate("notesTest.dialogs.length") == 7

    # 小窗关闭失败后仍允许明确重试保存，不会丢掉草稿。
    page.goto(root + "/?view=sticky-note&noteId=0")
    page.evaluate("notesTest.failure = '存储空间不足'")
    title.fill("保留在小窗")
    button("关闭便签窗口").click()
    expect(button("重试保存")).to_be_visible()
    assert not page.evaluate("!!notesTest.destroyed")
    expect(title).to_have_value("保留在小窗")
    page.evaluate("notesTest.failure = ''")
    button("重试保存").click()
    page.wait_for_function("() => notesTest.notes[0].title === '保留在小窗'")
    button("关闭便签窗口").click()
    page.wait_for_function("() => notesTest.destroyed === true")


def desktop(page:Page,root:str)->None:
    page.add_init_script("""window.__TAURI_INTERNALS__={metadata:{currentWindow:{label:"main"},currentWebview:{label:"main"}},
      transformCallback:()=>1,invoke:async(cmd,args)=>{
        if(cmd==="get_sticky_note_shortcut_config")return {newNoteHotkey:"Ctrl+Alt+N", toggleWindowHotkey:"Ctrl+Alt+M"}
        if(cmd==="get_desktop_status")return {ok:true}
        if(cmd==="backend_request" && ["/","/config","/notes/config"].includes(args.path))return {ok:true,status:200,data:{}}
        if(cmd==="backend_request" && args.path==="/tabs/summary")return {ok:true,status:200,data:{total:12,hosts:{"example.test":12}}}
        if(cmd==="backend_request" && args.path==="/tabs")return {ok:true,status:200,data:Array.from({length:12},(_,i)=>({id:i,title:"示例",url:"https://docs"+i%4+".example.test/guide",domain:"docs"+i%4+".example.test"}))}
        if(cmd==="sticky_notes_list")return Array.from({length:24},(_,i)=>({
          id:String(i),title:"项目记录 "+i,content:"便签内容 "+i,category:"工作",color:"#eaf4ff",
          revision:1,pinned:i===0,viewMode:"edit",updatedAt:"2026-01-01T00:00:00Z"
        }))
        if(cmd==="sticky_notes_list_categories")return ["工作","学习"]
        if(cmd==="list_sticky_note_tiles")return []
        if(cmd==="sticky_notes_save")return {...args.draft,revision:2,updatedAt:"2026-01-01T00:00:00Z"}
        if(cmd==="backend_request" && args.path.startsWith("/knowledge/graph?")){
          const nodes=["图谱指南","关联笔记"].map((label,i)=>({id:"doc"+i,label,kind:"document",degree:1}))
          for(let i=2;i<45;i++)nodes.push({id:"doc"+i,label:"文档"+i,kind:"document",degree:1})
          nodes[0].degree=44
          const edges=nodes.slice(1).map(n=>({id:"edge"+n.id,source:"doc0",target:n.id,kind:"links_to_document",weight:1}))
          return {ok:true,status:200,data:{ok:true,nodes,edges,stats:{nodes:45,edges:44,totalNodes:45,totalEdges:44}}}
        }
        if(cmd==="backend_request" && args.path.startsWith("/knowledge/topics")){
          const topic={id:"test",title:"图谱主题",summary:"测试主题",keywords:["知识库"],sourceTypes:["markdown"],documentCount:1,confidence:0.8}
          return {ok:true,status:200,data:{ok:true,topics:[topic],stats:{topics:1,documents:1,totalTopics:1,relations:0},topic,documents:[],relations:[],evidence:[]}}
        }
        if(cmd==="backend_request" && args.path.startsWith("/history/recall/sessions")){
          const summary={id:1,title:"浏览器翻译插件调研",pages:2,domains:2,count:3,browser:"edge",start:"2026-01-01T10:00:00Z",end:"2026-01-01T10:12:00Z",activeMs:120000}
          const visits=[1,2,3,4].map(id=>({id,at:summary.start,browser:"edge",title:"文档 "+id,url:"https://example.test/"+(id===4?1:id),domain:"example.test",related:id!==2}))
          const data=args.path.endsWith("/1")?{summary,visits}:args.path.endsWith("/selection")?visits.filter(v=>args.body.visits.includes(v.id)):{items:[summary],total:1}
          return {status:200,ok:true,data}
        }
        if(cmd==="backend_request"){
          if (!["/tab-groups","/tab-groups/clients","/tabs","/tab-groups/tools/one","/read-later","/history/query","/knowledge/config","/knowledge/stats","/knowledge/index/health","/knowledge/sync/logs","/knowledge/search"].includes(args.path))return {status:404,ok:false,data:{detail:"示例数据未提供"}}
          const r=await fetch("http://127.0.0.1:38471"+args.path)
          return {status:200,ok:true,data:await r.json()}
        }
        if(cmd.includes("listen"))return 1
        return null
      }}
      window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener:()=>{}}""")
    page.goto(root)
    page.wait_for_load_state("networkidle")
    show_graph = os.getenv("VITE_SHOW_KNOWLEDGE_GRAPH") == "true"
    if not show_graph:
        expect(page.get_by_role("button", name="知识图谱", exact=True)).to_have_count(0)
    page.keyboard.press("Control+k")
    expect(page.get_by_role("combobox", name="全局搜索")).to_be_focused()
    expect(page.get_by_role("group", name="搜索范围")).to_be_visible()
    page.keyboard.press("Escape")
    page.get_by_role("button", name="标签管理", exact=True).click()
    def check_layout(name: str) -> None:
        for width in (800, 960, 1152):
            page.set_viewport_size({"width": width, "height": 800})
            for area in ("main", "aside.tk-sidebar"):
                assert page.locator(area).evaluate("el => el.scrollWidth <= el.clientWidth + 1"), (name, width, area)
        if out := os.getenv("TABKEEP_UI_SCREENSHOTS"):
            page.screenshot(path=Path(out) / (name + ".png"))

    page.get_by_role("searchbox", name="搜索归档").fill("控件")
    page.get_by_text("查看网页", exact=True).click()
    expect(page.get_by_text("控件指南")).to_be_visible()
    check_layout("archives")
    page.get_by_role("searchbox", name="搜索归档").fill("不存在")
    expect(page.get_by_text("没有匹配的标签组")).to_be_visible()
    page.get_by_role("tab",name="稍后再看").click()
    page.get_by_role("checkbox").first.check()
    expect(page.get_by_role("group", name="批量操作")).to_be_visible()
    page.get_by_role("button", name="取消选择").click()
    expect(page.get_by_role("group", name="批量操作")).to_have_count(0)
    expect(page.get_by_role("table",name="稍后再看")).to_be_visible()
    page.get_by_role("button",name="下一页").click()
    expect(page.get_by_role("row")).to_have_count(6)
    page.get_by_role("searchbox").fill("没有结果")
    expect(page.get_by_text("没有匹配的网页")).to_be_visible()
    page.get_by_role("tab",name="智能清理标签页").click()
    page.get_by_role("button",name="全部类型").click()
    page.get_by_role("option",name="空白标签").click()
    page.keyboard.press("Escape")
    expect(page.get_by_text("完全重复",exact=False)).to_have_count(0)
    page.get_by_role("button",name="重新扫描").click()
    expect(page.get_by_role("button",name="清理所选 (1)")).to_be_enabled()
    expect(page.get_by_text("完全重复",exact=False)).to_have_count(0)
    page.get_by_role("tab",name="浏览记录").click()
    toolbar = page.locator("header").filter(has=page.get_by_role("searchbox"))
    more = page.get_by_role("button", name="更多操作")
    expect(more).to_be_visible()
    for width in (900, 1140):
        page.set_viewport_size({"width": width, "height": 800})
        assert toolbar.evaluate("el => el.scrollWidth <= el.clientWidth")
    assert toolbar.bounding_box()["height"] <= 80
    if out := os.getenv("TABKEEP_UI_SCREENSHOTS"):
        page.screenshot(path=Path(out) / "history-toolbar.png", clip={"x": 0, "y": 0, "width": 1140, "height": 320})
    more.click()
    expect(page.get_by_role("menuitem",name="导出 CSV")).to_be_visible()
    page.keyboard.press("Escape")
    page.get_by_role("button",name="时间范围，全部时间").click()
    page.get_by_role("button",name="最近 7 天").click()
    page.get_by_role("button",name="应用").click()
    expect(page.get_by_role("button",name="时间范围，全部时间")).to_have_count(0)
    assert toolbar.bounding_box()["height"] <= 80
    page.get_by_role("button", name="浏览会话", exact=True).click()
    expect(page.locator(".tk-session-row")).to_have_count(2)
    check_layout("sessions")
    page.get_by_role("button",name="完整时间轴 4").click()
    expect(page.locator(".tk-session-row")).to_have_count(4)
    expect(page.get_by_text("穿插访问")).to_be_visible()
    page.get_by_role("button",name="全选",exact=True).click()
    expect(page.get_by_text("已选 3 页")).to_be_visible()
    page.get_by_role("button",name="保存为标签组").click()
    page.get_by_role("dialog").get_by_role("button",name="取消").click()
    page.get_by_role("button",name="打开并分组").click()
    page.get_by_role("dialog").get_by_role("button",name="打开并分组").click()
    expect(page.get_by_role("dialog")).to_have_count(0)
    page.get_by_role("button", name="设置", exact=True).click()
    model = page.get_by_role("textbox", name="模型名")
    model.fill("sample-model")
    expect(page.get_by_role("switch", name="启用语义检索")).to_be_visible()
    check_layout("settings")
    page.get_by_role("tab", name="笔记集成").click()
    page.get_by_text("高级设置", exact=True).click()
    page.get_by_role("button", name=re.compile("^保存到")).click()
    page.get_by_role("option", name=re.compile("Obsidian")).click()
    expect(page.get_by_role("button", name=re.compile("^写入模式"))).to_be_visible()
    page.get_by_role("tab", name="模型与服务").click()
    expect(model).to_have_value("sample-model")
    page.get_by_role("button", name="概览", exact=True).click()
    page.get_by_role("button", name="搜索笔记", exact=True).click()
    search = page.get_by_role("searchbox", name="搜索知识库")
    search.fill("设计")
    search.press("Enter")
    expect(page.get_by_text("2 篇文档", exact=True)).to_be_visible()
    expect(page.locator(".tk-citation-card")).to_have_count(2)
    expect(page.get_by_role("button", name="打开来源")).to_have_count(1)
    check_layout("knowledge")
    page.get_by_role("button", name=re.compile("^文档来源")).click()
    page.get_by_role("option", name="SiYuan").click()
    expect(page.get_by_text("来源测试")).to_be_visible()
    check_layout("long-title")
    page.get_by_role("tab", name="知识问答").click()
    page.get_by_role("textbox", name="向知识库提问").fill("待提问")
    page.get_by_role("tab", name="同步与索引").click()
    expect(page.get_by_text("12 篇", exact=True)).to_be_visible()
    check_layout("index-status")
    page.get_by_role("tab", name="知识问答").click()
    expect(page.get_by_role("textbox", name="向知识库提问")).to_have_value("待提问")
    page.get_by_role("tab", name="文档搜索").click()
    page.route("**/knowledge/search", lambda r: r.fulfill(json={"ok":True,"items":[]}, headers={"Access-Control-Allow-Origin":"*"}))
    search.press("Enter")
    expect(page.get_by_text("没有匹配的文档")).to_be_visible()
    page.route("**/knowledge/search", lambda r: r.fulfill(json={"ok":False,"items":[],"error":"查询失败，请稍后重试"}, headers={"Access-Control-Allow-Origin":"*"}))
    search.press("Enter")
    expect(page.get_by_text("查询失败，请稍后重试")).to_be_visible()
    expect(page.get_by_text("没有匹配的文档")).to_have_count(0)
    if show_graph:
        page.get_by_role("button", name="知识图谱", exact=True).click()
        cards = page.locator(".react-flow__node")
        expect(cards).to_have_count(45)
        page.wait_for_function("""()=>document.querySelectorAll('.react-flow__node').length===45 &&
            [...document.querySelectorAll('.react-flow__node')].every(n=>n.getBoundingClientRect().width>0)""")
        assert cards.evaluate_all("""nodes=>{
            const boxes=nodes.map(n=>n.getBoundingClientRect())
            return boxes.every((r,i)=>boxes.slice(i+1).every(s=>
                r.right<=s.left||s.right<=r.left||r.bottom<=s.top||s.bottom<=r.top))
        }""")
        check_layout("graph")
        page.get_by_role("button", name="中心节点").click()
        page.get_by_label("查找中心节点").fill("关联笔记")
        page.get_by_role("option", name="关联笔记").click()
        page.get_by_role("button", name="收起详情").click()
        expect(page.locator(".tk-graph-info")).to_be_hidden()
        page.get_by_role("button", name="展开详情").click()
        page.get_by_role("button", name="重建", exact=True).click()
        page.keyboard.press("Escape")
        page.get_by_role("tab", name="主题目录").click()
        expect(page.locator(".tk-topic-details h3").first).to_have_text("图谱主题")
        check_layout("topics")

    page.get_by_text("开发调试").click()
    page.get_by_role("button",name="组件预览").click()
    expect(page.get_by_role("heading",name="组件预览")).to_be_visible()
    page.get_by_role("tab", name="页面布局").click()
    expect(page.get_by_text("清单偏好")).to_be_visible()
    check_layout("layouts")
    page.get_by_role("tab", name="桌面交互").click()
    tags = page.get_by_role("textbox", name="清单标签")
    tags.fill("设计")
    tags.press("Enter")
    page.get_by_role("button", name="移除 设计").click()
    page.get_by_role("button", name="重命名清单").click()
    edit = page.get_by_role("textbox", name="重命名清单")
    edit.fill("新清单")
    edit.press("Enter")
    expect(page.get_by_role("button", name="新清单")).to_be_visible()
    hotkey = page.get_by_role("textbox", name="录入快捷键")
    hotkey.press("Control+k")
    expect(page.get_by_text("组合键已被占用，请重新录入")).to_be_visible()
    hotkey.press("Control+Alt+j")
    expect(hotkey).to_have_value("Ctrl+Alt+J")
    page.get_by_role("button", name="概览", exact=True).click()
    page.get_by_role("button", name="连接详情").click()
    page.keyboard.press("Escape")
    check_layout("overview")
    page.get_by_role("button", name="查看浏览记录").click()
    expect(page.get_by_role("tab", name="浏览记录")).to_have_attribute("aria-selected", "true")
    page.get_by_role("button", name="概览", exact=True).click()
    page.get_by_role("button", name="打开便签", exact=True).click()
    note = page.get_by_role("button", name="项目记录 0", exact=True)
    page.get_by_role("button", name="仅看置顶").click()
    expect(page.locator(".tk-sticky-list-item")).to_have_count(1)
    page.get_by_role("button", name="仅看置顶").click()
    note.click(button="right")
    expect(page.get_by_role("menuitem", name="钉为磁贴")).to_be_visible()
    page.keyboard.press("Escape")
    expect(note).to_be_focused()
    page.get_by_role("button", name="便签颜色").click()
    page.get_by_role("button", name="薄荷").click()
    expect(page.get_by_role("button", name="便签颜色")).to_contain_text("薄荷")
    page.get_by_role("searchbox").fill("内容 12")
    expect(page.locator(".tk-sticky-list-item")).to_have_count(1)
    page.get_by_role("searchbox").fill("")
    divider = page.get_by_role("separator", name="便签列表宽度")
    divider.press("ArrowRight")
    expect(divider).to_have_attribute("aria-valuenow","34")
    check_layout("notes")
    page.route("**/input_translate", lambda r:r.fulfill(json={"ok":True,"model":"示例","translatedText":"你好"},
               headers={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"*","Access-Control-Allow-Methods":"POST,OPTIONS"}))
    page.get_by_role("button", name="翻译", exact=True).click()
    original = page.get_by_role("textbox", name="原文")
    original.fill("Hello")
    original.press("Control+Enter")
    expect(page.get_by_role("textbox", name="译文")).to_have_value("你好")
    page.get_by_role("button", name="交换语言和文本").click()
    expect(original).to_have_value("你好")
    page.get_by_role("button", name="翻译历史").click()
    page.locator(".tk-translation-entry").first.click()
    expect(original).to_have_value("Hello")
    height = page.get_by_role("separator", name="翻译区域高度")
    height.press("ArrowDown")
    expect(height).to_have_attribute("aria-valuenow","376")
    check_layout("translate")
    page.get_by_role("button", name="翻译历史").click()
    page.get_by_role("dialog").get_by_role("button", name="清空").click()
    page.get_by_role("button", name="清空历史").click()
    expect(original).to_have_value("Hello")
    page.get_by_role("button", name="翻译历史").click()
    expect(page.get_by_text("暂无翻译记录")).to_be_visible()
    page.keyboard.press("Escape")
    page.get_by_role("tab", name="划词翻译").click()
    check_layout("selection")
    page.get_by_role("tab", name="截图与区域").click()
    check_layout("ocr")
    page.get_by_role("tab", name="翻译服务").click()
    expect(page.get_by_role("button", name=re.compile("^服务，"))).to_be_visible()


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, executable_path=os.getenv("CHROMIUM_PATH"))
        try:
            root = os.getenv("TABKEEP_UI_URL", "http://localhost:38474")
            page = browser.new_page(viewport={"width": 1120, "height": 850})
            page.set_default_timeout(4500)
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.route("http://127.0.0.1:38471/**", mock)
            page.route("http://127.0.0.1:38472/**", lambda route: route.abort())
            sticky_exports(page, root)
            assert not errors, errors
            page.close()
            print("sticky exports OK", flush=True)
            for scale in (1, 1.25, 1.5):
                page = browser.new_page(viewport={"width":1120,"height":850}, device_scale_factor=scale)
                page.set_default_timeout(4500)
                errors = []
                page.on("pageerror", lambda error: errors.append(str(error)))
                page.route("http://127.0.0.1:38471/**", mock)
                page.route("http://127.0.0.1:38472/**", lambda route: route.abort())
                if scale == 1:
                    preview(page, root)
                    print("preview OK", flush=True)
                desktop(page, root)
                assert not errors, errors
                page.close()
                print(f"desktop OK ({scale}x)", flush=True)
        except Exception:
            print(errors,page.locator("body").inner_text()[:450],flush=True)
            raise
        finally:
            browser.close()
