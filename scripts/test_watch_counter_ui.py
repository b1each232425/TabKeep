"""离线检查悬浮球单计数监控，不加载真实扩展或访问外部网页。"""
import os
from pathlib import Path
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from services.news import monitors

from playwright.sync_api import expect, sync_playwright


def run() -> None:
    extension = Path(__file__).resolve().parents[1] / "extension"
    bundle = subprocess.check_output([
        str(extension / "node_modules/.bin" / ("esbuild.cmd" if os.name == "nt" else "esbuild")),
        "src/services/watchPicker.ts", "--bundle", "--format=iife", "--global-name=picker",
    ], cwd=extension).decode("utf-8")
    capture = subprocess.check_output([
        str(extension / "node_modules/.bin" / ("esbuild.cmd" if os.name == "nt" else "esbuild")),
        "src/services/watchCapture.ts", "--bundle", "--format=iife", "--global-name=capture",
    ], cwd=extension).decode("utf-8")
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        page = browser.new_page()
        page.set_default_timeout(4000)
        page.expose_function("previewRule", lambda data: monitors.preview_selection(monitors.Setup(**data)))
        page.route("**/*", lambda route: route.fulfill(content_type="text/html", body="""
            <title>Model</title><main id="model"><h1>Example</h1><button style="position:absolute;top:1600px">99</button><button>16</button>
            <button id="count"><svg class="icon icon-download" width="15" height="15"></svg><span>116</span></button>
            <button>28</button><button>Download (91.87 MB)</button></main>"""))
        page.goto("https://example.test/model")
        page.evaluate("""() => {
            const attach = Element.prototype.attachShadow
            Element.prototype.attachShadow = function() {return attach.call(this,{mode:'open'})}
            window.calls = []
            window.chrome ??= {}
            const tab={id:1,windowId:1,active:true,url:location.href}
            window.chrome.tabs={
                get:async()=>tab,
                onActivated:{addListener(){},removeListener(){}},
                captureVisibleTab:async()=>{
                    const canvas=document.createElement("canvas")
                    canvas.width=innerWidth
                    canvas.height=innerHeight
                    const ctx=canvas.getContext("2d")
                    for(const button of document.querySelectorAll("button")){
                        const rect=button.getBoundingClientRect()
                        ctx.fillText(button.innerText,rect.left+2,rect.bottom-3)
                    }
                    return canvas.toDataURL()
                }
            }
            window.chrome.runtime = {
                onMessage:{addListener: callback => window.read=callback},
                sendMessage:async ({type,payload}) => {
                    calls.push(type)
                    if(type==="WATCH_BACKGROUND")return {mode:'off'}
                    if(type==="WATCH_LIST")return []
                    if(type==="WATCH_PREVIEW")return previewRule(payload)
                    if(type==="WATCH_CAPTURE"){
                        window.clips=payload.clips
                        return {image:await capture.captureMetrics({tab,url:tab.url,frameId:0},payload)}
                    }
                    if(type==="WATCH_IDENTIFY"){window.request=payload;return {index:1}}
                    if(type==="WATCH_CREATE"){window.saved=payload;return {id:'monitor'}}
                    throw Error('unexpected request')
                }
            }
        }""")
        page.add_script_tag(content=capture)
        page.add_script_tag(content=bundle)
        page.evaluate("picker.pickRegion()")
        panel = page.locator("[data-tk-watch]")
        page.locator("h1").click()
        panel.locator("summary").click()
        panel.locator("#body").click()
        panel.locator("#intent").fill("下载量每增加20就提醒一次")
        panel.locator("#analyze").click()
        expect(panel.locator("pre")).to_contain_text("下次达到 136")
        expect(panel.locator("#save")).to_be_visible()
        page.evaluate("document.querySelector('#count svg').removeAttribute('class')")
        panel.locator("#body").click()
        panel.locator("#analyze").click()
        expect(panel.locator("pre")).to_contain_text("直接点击")
        expect(panel.locator("#save")).to_be_hidden()
        panel.get_by_text("用图标识别下载量").click()
        expect(panel.get_by_text("发送上图并识别下载量")).to_be_visible()
        assert "WATCH_IDENTIFY" not in page.evaluate("calls")
        assert page.evaluate("clips.length===3 && clips.every(c=>c.focus && c.w>c.focus.width)")
        panel.get_by_text("发送上图并识别下载量").click()
        expect(panel.locator("pre")).to_contain_text("下次达到 136")
        assert page.evaluate("request.rows") == 1
        assert page.evaluate("request.values") == ["16", "116", "28"]
        panel.get_by_label("选择下载量").select_option("3")
        expect(panel.locator("pre")).to_contain_text("下次达到 48")
        assert panel.locator("aside").bounding_box()["x"] == page.get_by_text("28", exact=True).bounding_box()["x"]
        page.locator("#count span").click()
        panel.locator("#analyze").click()
        expect(panel.locator("pre")).to_contain_text("116")
        panel.locator("#save").click()
        expect(panel.locator("pre")).to_contain_text("已保存")
        saved = page.evaluate("saved")
        assert saved["config"]["counter"]["step"] == 20
        assert saved["config"]["mode"] == "counter"
        assert saved["rows"] == [{"text": "116"}]
        assert "WATCH_PLAN" not in page.evaluate("calls")

        def read(value: str) -> dict:
            return page.evaluate("""text => {
                document.querySelector('#count span').textContent=text
                return new Promise(done=>window.read({type:'WATCH_READ',config:saved.config},null,done))
            }""", value)

        assert read("1,136")["rows"] == [{"text": "1136"}]
        assert read("1.2K")["rows"] == [{"text": "1200"}]
        assert read("1.23万")["rows"] == [{"text": "12300"}]
        assert "error" in read("116%")
        assert "error" in read("116 28")
        expect(panel).to_have_count(0)
        page.evaluate("picker.pickRegion()")
        for text, intent, expected in [
            ("¥119.90", "Steam价格降到100元以下提醒我", "不高于¥100"),
            ("89.9%", "好评率每增加2个百分点提醒我", "下次达到 91.9%"),
            ("1.2K", "收藏量突破1.5万时提醒我", "超过15000"),
            ("$20.50", "价格每降低0.1美元就提醒一次", "下次达到 $20.4"),
        ]:
            page.locator("#count span").evaluate("(el,text)=>el.textContent=text", text)
            page.locator("#count span").click()
            panel.locator("#intent").fill(intent)
            panel.locator("#analyze").click()
            expect(panel.locator("pre")).to_contain_text(expected)
        assert "WATCH_PLAN" not in page.evaluate("calls")
        browser.close()
        print("Counter selection, preview, manual fallback and recheck passed")


if __name__ == "__main__":
    run()
