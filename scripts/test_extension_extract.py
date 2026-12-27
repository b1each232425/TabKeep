"""在隔离页面验证正式扩展产物的正文提取和 Markdown 转换。"""
import os
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

build = Path(sys.argv[1]) if len(sys.argv) > 1 else (
    Path(__file__).resolve().parents[1] / "extension/build/chrome-mv3-prod"
)
article = "<title>TabKeep demo</title><article><h1>TabKeep demo</h1>" + (
    "<p>Reading documentation with TabKeep is a practical way to keep track of a project "
    "and organise technical notes for the whole team.</p>" * 6
) + '<p><a href="https://example.org/docs">Documentation</a></p></article>'
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
    page = browser.new_page()
    page.route("**/*", lambda route: route.fulfill(content_type="text/html", body=article))
    page.goto("https://example.org/")
    page.evaluate("""() => {
      window.listeners = []
      window.chrome ??= {}
      chrome.runtime = {
        getURL: () => 'data:,', id: 'test', onMessage: {addListener: f => listeners.push(f)},
        sendMessage: async () => ({})
      }
      chrome.extension = {inIncognitoContext: false}
      chrome.storage = {local: {get: async () => ({})}, onChanged: {addListener(){}}}
    }""")
    page.add_script_tag(path=str(next(build.glob("extract.*.js"))))
    result = page.evaluate("""() => {
      let result
      for (const f of listeners) f({type:'EXTRACT_CONTENT'}, {}, v => result = v)
      return result
    }""")
    assert result and result["ok"], result
    markdown = result["data"]["contentMarkdown"]
    assert "Reading documentation" in markdown and "https://example.org/docs" in markdown
    print("MV3 extraction and Markdown link OK")
    browser.close()
