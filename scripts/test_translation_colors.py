"""Run the injected translator in an isolated Chromium page with fixed translations."""
import os
import subprocess
from pathlib import Path
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1]
script = subprocess.check_output(["node", "-e", """
const ts = require("typescript")
const src = require("fs").readFileSync("src/translator/TKtranslator.ts","utf8")
console.log(ts.transpile(src,{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}))
"""], cwd=root / "extension", encoding="utf8")

with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
    page = browser.new_page(viewport={"width": 700, "height": 350})
    page.set_content("""
      <style>
      body { margin:0; padding:24px; font:17px/1.6 Arial; background:white; color:#222 }
      .dark {background:#181a20;color:#eee}
      section {padding:12px 20px;border-radius:12px;margin-top:16px}
      button {background:transparent;color:inherit;border:0;font:inherit}
      [data-tktranslator-translation] {color:black!important;background:none!important}
      </style>
      <p>Good notes help you remember what you read.</p>
      <section class="dark"><p>Review the key ideas before reading again.</p>
      <button>Read more</button></section>
    """)
    page.evaluate("""() => {
      window.chrome ??= {}
      window.chrome.runtime={onMessage:{addListener(){},removeListener(){}},
        sendMessage:async m=>({ok:true,results:m.items?.map(({id,text})=>({id,
        translatedText:text.startsWith('Good')?'好的笔记能帮你记住所读的内容。':
        text.startsWith('Review')?'重读之前，先回顾一下要点。':'继续阅读'}))})}
      const exports={}
    """ + script + "\n exports.injectTKtranslator() }")
    nodes = page.locator("[data-tktranslator-translation]")
    nodes.nth(2).wait_for()
    ratios = nodes.evaluate_all(r"""els=>els.map(el=>{
      const l=c=>c.match(/\d+/g).map(x=>x/255).map(x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4)
        .reduce((a,x,i)=>a+x*[.2126,.7152,.0722][i],0)+.05
      const s=getComputedStyle(el),r=l(s.color)/l(s.backgroundColor)
      return Math.max(r,1/r)
    })""")
    assert min(ratios) >= 4.5 and ratios[0] != ratios[1] == ratios[2], ratios
    if output := os.getenv("TABKEEP_UI_SCREENSHOTS"):
        page.screenshot(path=str(Path(output)/"translation.png"))
    page.evaluate("document.body.classList.add('dark')")
    page.wait_for_function("""() => getComputedStyle(document.querySelector('p + div')).color
      === getComputedStyle(document.querySelector('section p + div')).color""")
    page.evaluate("window.__tabKeepTKtranslator.stop()")
    assert nodes.count() == 0
    print("PASS", ratios)
    browser.close()
