"""Run with an optional previous TKtranslator.ts path to compare medians."""
import os
import subprocess
import sys
from pathlib import Path
from statistics import median
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1]
extension = root / "extension"
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
    for path in [*map(Path, sys.argv[1:]), extension / "src/translator/TKtranslator.ts"]:
        script = subprocess.check_output(["node", "-e", """
        const ts=require("typescript"),src=require("fs").readFileSync(process.argv[1],"utf8")
        console.log(ts.transpile(src,{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}))
        """, str(path.resolve())], cwd=extension, encoding="utf8")
        cases = [(160, False), (80, False)]
        if "TKTRANSLATOR_LOOKUP_PAGE" in script:
            cases.append((159, True))
        for unique, warm in cases:
            samples = []
            for _ in range(3):
                page = browser.new_page()
                page.set_content("<style>p{height:44px;margin:0}</style>" + "".join(
                    f"<p>Example paragraph for reading number {i % unique}</p>" for i in range(160)))
                result = page.evaluate("""async warm=>{
                  const exports={};window.chrome??={}; let batches=0,progress=0,items=0;
                  window.chrome.runtime={onMessage:{addListener(){},removeListener(){}},sendMessage:async m=>{
                    if(!m.items){progress++;return}
                    if(m.type==='TKTRANSLATOR_LOOKUP_PAGE'){
                      return m.items.map(t=>warm && Number(t.text.split(' ').pop())%2===0?'译文'+t.text:null)
                    }
                    batches++;items+=m.items.length;
                    await new Promise(r=>setTimeout(r,25));
                    return {ok:true,results:m.items.map(t=>({id:t.id,translatedText:'译文'+t.text}))}
                  }};
                """ + script + """
                  const target=document.querySelectorAll('p')[104]; target.scrollIntoView();
                  const start=performance.now(); exports.injectTKtranslator();let first=0;
                  while(true){
                    await new Promise(r=>setTimeout(r,4));
                    if(!first&&target.nextElementSibling?.dataset.tktranslatorTranslation)first=performance.now()-start;
                    if(window.__tabKeepTKtranslator.getStatus().status==='completed')break;
                    if(performance.now()-start>12000)throw Error('timeout')
                  }
                  return [Math.round(first),Math.round(performance.now()-start),batches,items,progress,
                    [...document.querySelectorAll('p')].filter(p=>p.nextElementSibling?.textContent==='译文'+p.textContent).length]
                }""", warm)
                assert result[-1] == 160 and result[0], result
                if warm:
                    assert result[2:4] == [10, 79], result
                samples.append(result)
                page.close()
            print(path.name, unique, "visible_ms total_ms batches items messages correct", *map(median, zip(*samples)))
    browser.close()
