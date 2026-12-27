"""Exercise the floating menu and injected translator without network requests."""
import os
import subprocess
from pathlib import Path

from playwright.sync_api import sync_playwright, expect


extension = Path(__file__).resolve().parents[1] / "extension"


def compile_script(path, marker=""):
    return subprocess.check_output(["node", "-e", """
        const ts = require('typescript')
        const text = require('fs').readFileSync(process.argv[1], 'utf8')
        const start = text.indexOf(process.argv[2])
        if (start < 0) throw Error('Missing script marker')
        console.log(ts.transpile(text.slice(start), {
          target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS
        }))
    """, path, marker], cwd=extension, encoding="utf8")


translator = compile_script("src/translator/TKtranslator.ts")
menu = compile_script("src/contents/extract.ts", "const FLOATING_HOST_ID")
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
    page = browser.new_page()
    page.set_default_timeout(4000)
    page.on("pageerror", lambda error: print(error))
    page.route("**/*", lambda route: route.fulfill(content_type="text/html", body="""
        <p>Successful paragraph for translation</p>
        <p>Failed paragraph for translation one</p>
        <p>Failed paragraph for translation two</p>
        <details><summary>+</summary><p>Hidden paragraph for translation</p></details>
        <div contenteditable>Never send this editable text</div>
    """))
    page.add_init_script("""
      window.calls = []
      window.chrome ??= {}
      chrome.extension = {inIncognitoContext:false}
      chrome.storage = {onChanged:{addListener(){}}, local:{
        async get(k){ return {[k]:localStorage.getItem(k)} },
        async set(obj){ Object.assign(localStorage,obj) },
        async remove(k){ localStorage.removeItem(k) }
      }}
      chrome.runtime = {
        getURL:()=> 'data:,', onMessage:{addListener(){},removeListener(){}},
        async sendMessage(m) {
          if(m.type==='START_TKTRANSLATOR') return exports.injectTKtranslator()
          if(m.type==='STOP_TKTRANSLATOR') return window.__tabKeepTKtranslator.stop()
          if(m.type==='TKTRANSLATOR_TRANSLATE_BATCH') return {
            ok:true, results:m.items.map(({id,text})=>{
              const fail = text.startsWith('Failed') && !calls.includes(text)
              calls.push(text)
              return fail ? {id,error:'offline'} : {id,translatedText:'OK '+text}
            })
          }
        }
      }
      const exports = {}
      const bindRss = () => () => {}
    """ + translator + menu)
    page.goto("https://example.test/")
    page.locator("#toggle").click()
    mode = page.locator("#site-mode select")
    mode.press("End")
    failed = page.locator("[data-failed]")
    expect(failed).to_have_count(2)
    translated = page.locator('#page-display [value="translated"]')
    original = page.locator('#page-display [value="original"]')
    bilingual = page.locator('#page-display [value="bilingual"]')
    translated.click()
    expect(page.locator("p").first).to_be_hidden()
    expect(page.locator("p").nth(1)).to_be_visible()
    original.click()
    expect(page.locator("p").first).to_be_visible()
    expect(failed.first).to_be_hidden()
    bilingual.click()
    expect(failed.first).to_be_visible()
    page.locator("#toggle").click()
    failed.first.locator("button").click()
    expect(failed).to_have_count(1)
    page.locator("#toggle").click()
    page.locator("#retry-page").click()
    expect(failed).to_have_count(0)
    page.evaluate("""() => {
      document.querySelector('details').open = true
      document.querySelector('p').firstChild.data = 'Changed paragraph for translation'
      document.body.insertAdjacentHTML('beforeend','<p>Another paragraph for translation</p>')
    }""")
    page.wait_for_function("calls.length >= 8")
    page.wait_for_timeout(500)
    calls = page.evaluate("calls")
    assert len(calls) == 8 and len(set(calls)) == 6, calls
    expect(page.locator("p + [data-tktranslator-translation]")).to_have_count(5)
    page.locator("#toggle").click()
    translated.click()
    page.evaluate("""() => {
      document.body.insertAdjacentHTML('beforeend','<button id="example">Click here</button>')
      document.querySelector('p').textContent = 'Updated while showing translations'
    }""")
    expect(page.locator("#example span")).to_have_text("OK Click here")
    expect(page.locator("#example span")).to_be_visible()
    expect(page.locator("p").first).to_be_hidden()
    expect(page.locator("p + div").first).to_have_text("OK Updated while showing translations")
    original.click()
    expect(page.locator("#example span")).to_be_hidden()
    bilingual.click()
    page.wait_for_timeout(500)
    assert len(page.evaluate("calls")) == 10
    page.reload()
    expect(failed).to_have_count(2)
    page.locator("#toggle").click()
    translated.click()
    mode.press("Home")
    expect(page.locator("p").first).to_be_visible()
    expect(page.locator("[data-tktranslator-translation]")).to_have_count(0)
    page.evaluate("document.body.insertAdjacentHTML('beforeend','<p>Do not translate after stopping</p>')")
    page.wait_for_timeout(500)
    assert len(page.evaluate("calls")) == 3
    page.reload()
    expect(mode).to_be_enabled()
    assert not page.evaluate("calls.length")
    page.evaluate("""() => {
      document.body.innerHTML = Array.from({length:80}, (_,i) =>
        '<p>Long article paragraph number '+i+'</p>').join('')
    }""")
    page.locator("#toggle").click()
    mode.press("End")
    expect(page.locator("p + div")).to_have_count(80)
    page.locator("p + div").nth(40).evaluate("el => el.scrollIntoView()")
    translated.click()
    assert abs(page.locator("p + div").nth(40).bounding_box()["y"]) < 3
    original.click()
    assert abs(page.locator("p").nth(40).bounding_box()["y"]) < 3
    # 模拟悬停时挂到 body 的浮层，正文请求仍未结束。
    page.evaluate("""() => {
      const send = chrome.runtime.sendMessage
      chrome.runtime.sendMessage = async m => {
        if (m.items?.[0]?.text === 'Slow paragraph for testing a pending request')
          await new Promise(resolve => window.releaseBody = resolve)
        return send(m)
      }
      document.body.insertAdjacentHTML('beforeend',
        '<p>Slow paragraph for testing a pending request</p><button id="trigger">?</button>')
      document.querySelector('#trigger').onmouseenter = () => {
        document.body.insertAdjacentHTML('beforeend',
          '<div role="tooltip" style="position:fixed;top:0;background:#333;color:white">Not loaded in the generator when last checked.</div>')
      }
    }""")
    bilingual.click()
    page.wait_for_function("!!window.releaseBody")
    page.locator("#trigger").hover()
    tip = page.locator('[role=tooltip]')
    result = tip.locator('[data-tktranslator-translation]')
    expect(result).to_have_text("OK Not loaded in the generator when last checked.")
    page.evaluate("releaseBody()")
    translated.click()
    expect(result).to_be_visible()
    original.click()
    expect(result).to_be_hidden()
    bilingual.click()
    tip.evaluate("el => el.textContent = 'Not recently loaded'")
    expect(result).to_have_text("OK Not recently loaded")
    tip.evaluate("el => el.remove()")
    expect(page.get_by_text("OK Not recently loaded")).to_have_count(0)
    page.evaluate("""() => {
      document.body.insertAdjacentHTML('beforeend',
        '<div class="mantine-Tooltip-tooltip" hidden>Load model</div>')
    }""")
    page.wait_for_timeout(350)
    assert "Load model" not in page.evaluate("calls")
    hidden_tip = page.locator(".mantine-Tooltip-tooltip")
    hidden_tip.evaluate("el => el.hidden = false")
    expect(hidden_tip.locator("[data-tktranslator-translation]")).to_have_text("OK Load model")
    page.evaluate("window.__tabKeepTKtranslator.stop()")
    expect(hidden_tip).to_have_text("Load model")
    browser.close()
    print("Dynamic translation, retry, site preferences and stop passed")
