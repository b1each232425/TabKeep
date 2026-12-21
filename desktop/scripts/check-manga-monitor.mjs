import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createMangaMonitor, regionNotice } from "../src/lib/mangaMonitor.ts"

const dir = process.argv[2]
const keys = dir ? readFileSync(dir + "/keys.txt", "utf8").trim().split(/\s+/) : null
const pages = ["000a", "001a", "002b", "page1"].map((name, i) => {
  const rows = dir ? JSON.parse(readFileSync(dir + "/" + name + ".proof", "utf8")).rows : [{translatedText:name}]
  const key = keys?.[3*i] ?? name
  if (keys) {
    assert.equal(key, keys[3*i+1])
    assert.notEqual(key, keys[3*i+2])
  }
  return {key, ok:true, translatedText:rows.map(r => r.translatedText).join("\n"), translatedRegions:rows}
})
let page = pages[0], active = true, retryable = false, calls = 0
let action = () => page
const outputs = []
const monitor = createMangaMonitor({
  current: () => active,
  read: async () => page.key,
  translate: async () => { calls++; return action() },
  publish: async p => outputs.push(p),
  notice: () => {},
  retryable: v => { retryable = v },
  error: String
})
const { scan, retry } = monitor
for (page of pages) {
  await scan()
  assert.ok(!outputs.at(-1))
  await scan()
  assert.equal(outputs.at(-1), page)
  for (let i=0;i<100;i++) await scan()
}
page = pages[0]
await scan()
await scan()
assert.equal(calls,4)
assert.equal(outputs.at(-1),page)
page = null
assert.equal(await scan(),1500)
assert.equal(outputs.at(-1),null)
page = pages[0]
await scan()
await scan()
assert.equal(outputs.at(-1),page)
retry()
action = () => { throw Error("翻译失败") }
await scan()
await scan()
assert.equal(calls,5)
assert.ok(retryable)
retry()
action = () => { page = pages[2]; return pages[0] }
await scan()
assert.equal(outputs.at(-1),null)
await scan()
assert.equal(outputs.at(-1),pages[2])
retry()
action = () => { throw Error("画面已变化") }
assert.equal(await scan(),700)
await scan()
assert.equal(await scan(),1400)
for (const fields of [{ocrEngine:"MangaOCR（视觉校对不可用）"}, {translatedRegions:[{translatedText:""}]}]) {
  action = () => ({...page,...fields})
  await scan()
  await scan()
  if (fields.ocrEngine) assert.match(regionNotice(outputs.at(-1)),/未进行视觉校对/)
  page = pages[1]
  await scan()
  await scan()
  page = pages[2]
  const before = calls
  await scan()
  await scan()
  assert.equal(calls,before+1)
}
retry()
action = () => { active = false; return page }
await scan()
assert.equal(outputs.at(-1),null)
console.log("Passed: 4 pages, 400 idle scans, cache, read failure, retry, stale translation, backoff, fallback, partial, stop")

for (const flip of [false, true]) {
  let key = "first", late
  const shown = []
  const turn = () => new Promise(resolve => setTimeout(resolve, 0))
  const viewer = createMangaMonitor({
    current: () => true, read: async () => key,
    notice: () => {}, retryable: () => {}, error: String,
    publish: async page => { shown.push(page?.translatedText ?? null) },
    translate: async (_, preview) => {
      late = preview
      preview({ translatedText: "first batch" })
      await turn()
      if (flip) key = "second"
      preview({ translatedText: "second batch" })
      await turn()
      return { ok: true, translatedText: "complete" }
    },
  })
  await viewer.scan()
  await viewer.scan()
  late({ translatedText: "obsolete" })
  await turn()
  assert.deepEqual(shown, flip ? ["first batch", null] : ["first batch", "second batch", "complete"])
}
console.log("Passed: incremental translation, mid-batch page change and late callback")

{
  let frame
  const calls = []
  const start = () => createMangaMonitor({
    current: () => true, read: async () => frame, notice() {}, retryable() {},
    error: String, publish: async () => {},
    translate: async (key, preview, ...extra) => {
      assert.deepEqual(extra, [])
      calls.push(key)
      return { ok: true, translatedText: key }
    },
  })
  let reader = start()
  const visit = async key => { frame = key; await reader.scan(); await reader.scan() }
  await visit("ja:a")
  await visit("ja:b")
  await visit("ja:a")
  await visit("en:a")
  reader = start()
  await visit("en:a")
  assert.deepEqual(calls, ["ja:a", "ja:b", "en:a", "en:a"])
}
console.log("Passed: no dialogue history sent, cache reuse, settings isolation and new session")
