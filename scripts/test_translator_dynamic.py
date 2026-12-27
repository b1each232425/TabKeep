"""用离线页面和固定译文验证动态正文、列表重排与增量扫描。"""

import os
import subprocess
from pathlib import Path

from playwright.sync_api import Page, sync_playwright


ROOT = Path(__file__).resolve().parents[1]


def exercise(page: Page) -> None:
    errors: list[str] = []
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    page.route("**/*", lambda route: route.abort())
    page.set_default_timeout(5000)
    page.set_content("""
        <div id="headline">Current topic: <span>First item</span></div>
        <div id="label"><span>Initial label</span></div>
        <section id="order"><p id="first">First paragraph of the original article</p>
          <p id="second">Second paragraph of the original article</p></section>
        <main id="feed"></main>
    """)
    script = subprocess.check_output(["node", "-e", """
        const ts = require("typescript")
        const src = require("fs").readFileSync("src/translator/TKtranslator.ts", "utf8")
        console.log(ts.transpile(src, {target:ts.ScriptTarget.ES2022, module:ts.ModuleKind.CommonJS}))
    """], cwd=ROOT / "extension", encoding="utf8")
    page.evaluate("""() => {
      document.querySelector('#feed').innerHTML = Array.from({length:160}, (_,i) =>
        '<p>Existing paragraph number '+i+' for testing</p>').join('')
      window.sent = []
      window.chrome ??= {}
      chrome.runtime = {onMessage:{addListener(){},removeListener(){}}, async sendMessage(message) {
        if (message.type === 'TKTRANSLATOR_LOOKUP_PAGE') return []
        if (message.type !== 'TKTRANSLATOR_TRANSLATE_BATCH') return
        return {ok:true, results:message.items.map(({id,text}) => {
          sent.push(text)
          return {id, translatedText:'译稿 ' + text}
        })}
      }}
      const exports = {}
    """ + script + "\n exports.injectTKtranslator() }")
    page.wait_for_function("window.__tabKeepTKtranslator.getStatus().status === 'completed'")
    page.evaluate("""() => {
      window.oldVisits = 0
      // 只统计旧段落的候选检查次数，避免依赖机器速度。
      for (const el of document.querySelectorAll('#feed p')) {
        const query = el.querySelector
        el.querySelector = function(selector) { oldVisits++; return query.call(this, selector) }
      }
      sent.length = 0
      document.querySelector('#feed').insertAdjacentHTML('beforeend',
        '<p>New paragraph appended to the article</p>')
      document.querySelector('#headline span').firstChild.data = 'Updated item'
      document.querySelector('#label').prepend('Prefix: ')
      document.querySelector('#order').append(document.querySelector('#first'))
    }""")
    page.wait_for_function("sent.includes('New paragraph appended to the article')")
    page.wait_for_timeout(450)
    sent = page.evaluate("sent")
    visits = page.evaluate("oldVisits")
    order = page.locator("#order > *").all_text_contents()
    print("Dynamic requests", sent, "old paragraph visits", visits, "reordered text", order)
    assert sorted(sent) == sorted(["New paragraph appended to the article",
                                   "Current topic: Updated item", "Prefix: Initial label"]), sent
    assert visits == 0, visits
    assert order == ["Second paragraph of the original article", "译稿 Second paragraph of the original article",
                     "First paragraph of the original article", "译稿 First paragraph of the original article"], order
    page.evaluate("""() => {
      sent.length = 0
      document.querySelector('#headline span').classList.add('highlight')
      window.__tabKeepTKtranslator.setDisplayMode('translated')
      window.__tabKeepTKtranslator.setDisplayMode('bilingual')
    }""")
    page.wait_for_timeout(500)
    assert page.evaluate("sent") == []
    # 在仅译文模式下把子标签合并为带前缀的整段，且同时更新一个独立的交互控件。
    page.evaluate("""() => {
      document.body.insertAdjacentHTML('beforeend', '<section style="display:flex">' +
        '<div id="card"><span style="font-size:17px!important">Compact label</span></div>' +
        '<button id="action">Details</button></section>')
      window.__tabKeepTKtranslator.setDisplayMode('translated')
    }""")
    page.wait_for_function("sent.includes('Details') && sent.includes('Compact label')")
    page.evaluate("""() => {
      sent.length = 0
      document.querySelector('#card').prepend('Updated: ')
      document.querySelector('#action').textContent = 'More details'
    }""")
    page.wait_for_function("sent.includes('Updated: Compact label')")
    page.wait_for_timeout(500)
    assert sorted(page.evaluate("sent")) == ["More details", "Updated: Compact label"], page.evaluate("sent")
    assert page.locator("#card [data-tktranslator-translation]").all_text_contents() == ["译稿 Updated: Compact label"]
    assert page.locator("#action [data-tktranslator-translation]").all_text_contents() == ["译稿 More details"]
    page.evaluate("window.__tabKeepTKtranslator.stop()")
    assert page.locator("[data-tktranslator-translation]").count() == 0
    assert page.locator("#headline").inner_text() == "Current topic: Updated item"
    assert page.locator("#label").inner_text() == "Prefix: Initial label"
    assert page.locator("#card span").evaluate("el=>el.style.fontSize") == "17px"
    assert page.locator("#action").inner_text() == "More details"
    assert not errors, errors
    print("PASS dynamic translation, reordering, incremental scanning and restoration")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        exercise(browser.new_page())
        browser.close()
