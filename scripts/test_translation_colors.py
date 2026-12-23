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
        text.startsWith('Review')?'重读之前，先回顾一下要点。':
        ({'Reading tips':'阅读技巧','First column':'第一列','Second column':'第二列'})[text] || '继续阅读'}))})}
      const exports={}
    """ + script + "\n exports.injectTKtranslator() }")
    nodes = page.locator("[data-tktranslator-translation]")
    nodes.nth(2).wait_for()
    ratios = nodes.evaluate_all(r"""els=>els.map(el=>{
      const l=c=>c.match(/\d+/g).map(x=>x/255).map(x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4)
        .reduce((a,x,i)=>a+x*[.2126,.7152,.0722][i],0)+.05
      const s=getComputedStyle(el)
      let parent=el
      while (getComputedStyle(parent).backgroundColor==='rgba(0, 0, 0, 0)') parent=parent.parentElement
      const r=l(s.color)/l(getComputedStyle(parent).backgroundColor)
      return Math.max(r,1/r)
    })""")
    assert min(ratios) >= 4.5 and ratios[0] != ratios[1], ratios
    assert nodes.evaluate_all("els=>els.every(el=>getComputedStyle(el).backgroundColor==='rgba(0, 0, 0, 0)')")
    page.evaluate("""() => document.body.insertAdjacentHTML('beforeend',
      '<h2 style="font-size:30px">Reading tips</h2><table><tr><td>First column</td><td>Second column</td></tr></table>')""")
    page.locator("td > [data-tktranslator-translation]").nth(1).wait_for()
    assert page.locator("tr > *").count() == 2
    assert page.locator("h2 + div").evaluate("el=>parseFloat(getComputedStyle(el).fontSize)") > 17
    cell_size = page.locator("td").first.evaluate("el=>getComputedStyle(el).fontSize")
    page.evaluate("window.__tabKeepTKtranslator.setDisplayMode('translated')")
    assert page.locator("h2 + div").evaluate("el=>getComputedStyle(el).fontSize") == "30px"
    assert page.locator("p + div").first.evaluate("el=>getComputedStyle(el).borderInlineStartWidth") == "0px"
    assert page.locator("td > div").first.evaluate("el=>getComputedStyle(el).fontSize") == cell_size
    page.evaluate("window.__tabKeepTKtranslator.setDisplayMode('bilingual')")
    if output := os.getenv("TABKEEP_UI_SCREENSHOTS"):
        page.screenshot(path=str(Path(output)/"translation.png"), full_page=True)
    page.evaluate("document.body.classList.add('dark')")
    page.wait_for_function("""() => getComputedStyle(document.querySelector('p + div')).color
      === getComputedStyle(document.querySelector('section p + div')).color""")
    page.evaluate("window.__tabKeepTKtranslator.stop()")
    assert nodes.count() == 0
    print("PASS", ratios)
    for url in ("https://gallery.test/list", "https://news.example.org/feed"):
        page.route(url, lambda route: route.fulfill(content_type="text/html", body="""
          <meta charset="utf-8"><style>
          body{font:16px/1.5 Arial;margin:32px}section{display:flex;align-items:center;gap:20px}
          button{width:106px;border:none;background:#008dec;color:white;border-radius:20px;padding:10px}
          li{width:180px;list-style:none}a{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
          </style><nav>主页</nav><section><p>いつも作品を見てくださってありがとうございます。</p>
          <button>加关注</button></section><div>117,884</div>
          <li><span>12</span><a href="/item">海辺の午後</a><a rel="author" href="/profile">Artist</a></li>
          <h3>Example</h3>"""))
        page.goto(url)
        page.evaluate("""() => {
          window.chrome ??= {}
          window.sent=[]
          window.chrome.runtime={onMessage:{addListener(){},removeListener(){}},
            sendMessage:async m=>m.type==='TKTRANSLATOR_LOOKUP_PAGE'?[]:({ok:true,results:m.items?.map(({id,text})=>{
              sent.push(text)
              return {id,translatedText:text.startsWith('いつも')?'谢谢大家一直以来的关注。':
                text==='海辺の午後'?'海边的午后':text}
            })})}
          const exports={}
        """ + script + "\n exports.injectTKtranslator() }")
        nodes.nth(1).wait_for(timeout=5000)
        assert nodes.all_text_contents() == ["谢谢大家一直以来的关注。", "海边的午后"]
        assert sorted(page.evaluate("sent")) == sorted(["いつも作品を見てくださってありがとうございます。", "海辺の午後", "Example"])
        assert page.locator("section > *").count() == 2
        assert page.locator("li a:first-of-type > span").evaluate("el=>getComputedStyle(el).display") == "block"
        page.evaluate("window.__tabKeepTKtranslator.stop()")
        assert nodes.count() == 0
        print("PASS compact card layout")
    browser.close()
