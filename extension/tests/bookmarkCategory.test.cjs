const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const { test } = require("node:test")
const ts = require("typescript")

const source = fs.readFileSync(path.join(__dirname, "../src/services/bookmarkCategory.ts"), "utf8")
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText
const service = {}
new Function("exports", code)(service)
const { suggestBookmarkCategory: suggest } = service

test("收藏按站点归类，兼容子域、大小写和端口，域名优先于标题", () => {
  for (const [hostname, category] of [
    ["docs.GitHub.com.:443", "开发"], ["huggingface.co", "AI"],
    ["store.steampowered.com", "游戏"], ["www.figma.com", "设计"],
    ["www.icourse163.org", "学习"], ["v.qq.com", "影视"],
    ["item.jd.com", "购物"], ["translate.google.com", "工具"], ["pan.quark.cn", "网盘"]
  ]) {
    assert.equal(suggest("", "https://" + hostname + "/index"), category, hostname)
  }
  assert.equal(suggest("ComfyUI", "http://github.com/example/project"), "开发")
})

test("不把相似域名、URL 其他位置或非网页链接当作已知站点", () => {
  for (const url of [
    "https://notgithub.com", "https://github.com.example.org", "https://github.com@example.org",
    "https://example.org/open?site=github.com", "https://example.org/ai", "https://qq.com"
  ]) assert.equal(suggest("", url), null, url)
  for (const url of [
    "javascript:void(0)", "file:///tmp/x", "edge://favorites/", "ftp://github.com", "bad-url"
  ]) assert.equal(suggest("ComfyUI", url), null, url)
})

test("未知站点仅按明确的单一主题归类，歧义标题保留原位", () => {
  const url = "https://example.org/"
  assert.equal(suggest("comfyui 节点合集", url), "AI")
  assert.equal(suggest("TypeScript Handbook", url), "开发")
  assert.equal(suggest("游戏攻略大全", url), "游戏")
  assert.equal(suggest("网页设计素材库", url), "设计")
  assert.equal(suggest("Python 与机器学习", url), null)
  assert.equal(suggest("Training materials", url), null)
  assert.equal(suggest("我的收藏", url), null)
  assert.equal(suggest("", url), null)
})
