"""在隔离浏览器中检查悬浮球 RSS 面板。"""
import os
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright

build = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[1] / "extension/build/chrome-mv3-prod"
article = """<title>News</title>
<link rel="alternate" type="application/rss+xml" href="/rss.xml">
<link rel="alternate" type="application/rss+xml" href="/rss.xml#x">
<link rel="alternate" type="application/atom+xml" href="/atom">
<link rel="alternate" type="application/rss+xml" href="https://other.test/private">
"""
def load(page, url):
    page.goto(url)
    page.evaluate("""() => {
      window.added=[]
      window.chrome ??= {}
      chrome.runtime = {
        getURL: () => 'data:,', id:'test', onMessage:{addListener(){}},
        sendMessage: async msg => {
          if(['SUBSCRIBE_SITE','SUBSCRIBE_RSS'].includes(msg.type)) {
            window.added.push(msg.url)
            if (location.hostname === "retry.test" && window.added.length === 1) throw Error("暂时断线")
            return {ok:true,message:"已添加"}
          }
          return {}
        }
      }
      chrome.extension = {inIncognitoContext:false}
      chrome.storage = {local:{get:async()=>({})},onChanged:{addListener(){}}}
    }""")
    page.add_script_tag(path=str(next(build.glob("extract.*.js"))))
    page.locator("#toggle").last.click()
    page.locator("#rss").last.click()

def test():
    with sync_playwright() as pw:
        b=pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        p=b.new_page()
        p.set_default_timeout(4000)
        seen=[]
        def serve(route):
            url=route.request.url
            seen.append(url)
            body={
                "https://example.org/article":article,
                "https://example.org/rss.xml":'<rss version="2.0"><channel><title>News</title></channel></rss>',
                "https://example.org/atom":'<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom</title></feed>',
                "https://retry.test/article":'<link rel="alternate" type="application/rss+xml" href="/feed">',
                "https://retry.test/feed":'<rss version="2.0"><channel><title>Retry</title></channel></rss>',
            }.get(url, "<title>No feeds</title>")
            route.fulfill(body=body,content_type="text/html")
        p.route("**/*",serve)
        load(p,"https://example.org/article")
        rows=p.locator(".rss-feed")
        rows.nth(1).wait_for()
        assert rows.count()==2 and not p.evaluate("window.added")
        assert not any("other.test" in url for url in seen)
        rows.first.click()
        p.get_by_text("已订阅",exact=True).wait_for()
        assert p.evaluate("window.added")==["https://example.org/rss.xml"]
        p.locator("#rss-back").click()
        assert p.locator("#watch").is_visible()
        load(p,"https://empty.test/article")
        p.get_by_text("未找到可用的公开订阅源",exact=False).wait_for()
        assert not p.evaluate("window.added")
        assert p.locator("#rss-list button").inner_text()=="监控网页变化"
        load(p, "https://retry.test/article")
        p.get_by_text("重试",exact=True).wait_for()
        assert p.evaluate("window.added")==["https://retry.test/feed"]
        rows.first.click()
        p.get_by_text("已订阅",exact=True).wait_for()
        assert p.evaluate("window.added")==["https://retry.test/feed"] * 2
        assert rows.first.is_disabled()
        for page,expected in [
            ("https://tieba.baidu.com/f?kw=测试&pn=50","https://tieba.baidu.com/f?kw=%E6%B5%8B%E8%AF%95"),
            ("https://nga.178.com/thread.php?fid=-7&page=3","https://bbs.nga.cn/thread.php?fid=-7"),
            ("https://ngabbs.com/thread.php?stid=12345","https://bbs.nga.cn/thread.php?stid=12345"),
            ("https://steamcommunity.com/app/570/discussions/?l=schinese","https://steamcommunity.com/app/570/discussions/0/"),
            ("https://steamcommunity.com/app/440/discussions/12345678901234567890/?fp=3","https://steamcommunity.com/app/440/discussions/12345678901234567890/"),
            ("https://github.com/org/project/issues/4","https://github.com/org/project"),
            ("https://civitai.com/models/4201/test?modelVersionId=8","https://civitai.com/models/4201"),
            ("https://store.steampowered.com/news/app/570/view/123","https://store.steampowered.com/app/570"),
            ("https://huggingface.co/Qwen","https://huggingface.co/Qwen"),
            ("https://huggingface.co/org/model/tree/main","https://huggingface.co/org/model"),
            ("https://huggingface.co/datasets/org/data/blob/main/file","https://huggingface.co/datasets/org/data"),
        ]:
            seen.clear()
            load(p,page)
            p.get_by_text("已订阅",exact=True).wait_for()
            assert len(seen)==1 and rows.count()==1 and rows.first.is_disabled(), (page,seen)
            assert p.evaluate("window.added")==[expected], page
        for page in ["https://github.com/settings/profile","https://huggingface.co/spaces/test/app",
                     "https://bbs.nga.cn/read.php?tid=1","https://bbs.nga.cn/thread.php?fid=abc",
                     "https://steamcommunity.com/app/570/discussions/0/12345/",
                     "https://steamcommunity.com/app/0/discussions/",
                     "https://tieba.baidu.com/p/123","https://civitai.com/models"]:
            load(p,page)
            assert rows.count()==0 and p.locator("#rss-list button").is_visible()
            assert not p.evaluate("window.added"), page
        b.close()
        print("RSS panel tests passed")

if __name__=="__main__":
    test()
