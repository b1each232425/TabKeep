// 使用合成页面与响应启动实际消息处理代码，记录测试控制台收到的所有参数。
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const { format } = require("node:util")
const ts = require("typescript")

const tab = { id: 8, title: "private-title", url: "https://private.test/page?token=private-token#part" }
const content = "private-content"
const detail = "private-response " + tab.url

function load(name, chrome, modules, extra = {}) {
  const src = fs.readFileSync(path.join(__dirname, "../src", name), "utf8")
  const { outputText } = ts.transpileModule(src, { fileName: name, compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX
  } })
  const logs = []
  const log = (...args) => logs.push(format(...args))
  const result = {}
  const scope = {
    chrome, console: { log, error: log, warn: log, info: log, debug: log },
    exports: result, require: id => modules[id] ?? {}, ...extra
  }
  new Function(...Object.keys(scope), outputText)(...Object.values(scope))
  return { result, logs: () => logs.join("\n") }
}

function messages() {
  let listener
  return {
    onMessage: { addListener(fn) { listener = fn } },
    send: (type, data = {}) => new Promise(resolve => listener({ type, ...data }, {}, resolve))
  }
}

test("内容脚本加载、提取和解析异常均不打印网址、标题或正文", async () => {
  const runtime = messages()
  let fail = false
  const { logs } = load("contents/extract.ts", { runtime }, {
    defuddle: { default: class {
      parse() {
        if (fail) throw Error(detail)
        return { title: tab.title, content, wordCount: 1 }
      }
    } },
    turndown: { default: class { use() {} turndown(text) { return text } } }
  }, { location: { href: tab.url }, document: { title: tab.title, addEventListener() {} } })
  assert.doesNotMatch(logs(), /private/)
  const extracted = await runtime.send("EXTRACT_CONTENT")
  assert.equal(extracted.data.title, tab.title)
  assert.equal(extracted.data.contentMarkdown, content)
  fail = true
  assert.match((await runtime.send("EXTRACT_CONTENT")).error, /private-response/)
  assert.doesNotMatch(logs(), /private/)
  assert.match(logs(), /elapsed=/)
})

test("收藏和摘要日志保留状态与长度，不回显页面、笔记路径或服务错误", async () => {
  const runtime = messages()
  const event = { addListener() {} }
  const chrome = {
    runtime: { ...runtime, onInstalled: event, onStartup: event, getURL: path => path },
    tabs: {
      onCreated: event, onActivated: event, onRemoved: event, onUpdated: event,
      onMoved: event, onAttached: event, onReplaced: event,
      get: async () => tab,
      sendMessage: async () => ({ ok: true, data: { content } })
    },
    alarms: { create() {}, onAlarm: event },
    notifications: { async create() { throw Error(detail) } }
  }
  let failure = ""
  const { logs } = load("background.ts", chrome, {
    "./services/tabSync": { createTabSync: () => () => {} },
    "./services/restore": { pendingPage: () => undefined },
    "./services/tabTools": { registerTabTools() {} },
    "./services/browserHistorySync": { restoreBrowserHistorySyncAlarm() {} },
    "./services/tabGroupArchive": { registerTabGroupArchiveBridge() {}, activateTabGroupArchiveBridge() {} },
    "./config/api": {
      ensureApiToken: async () => {},
      apiFetch: async path => {
        if (path === "/notes/summary-template") return { ok: true, json: async () => ({ configured: true }) }
        if (failure === "exception") throw Error(detail)
        if (failure) return { status: 429, json: async () => ({ error: detail }) }
        return { status: 200, json: async () => ({ ok: true, summary_markdown: "private-summary" }) }
      },
      saveNote: async () => {
        if (failure === "exception") throw Error(detail)
        return failure ? { ok: false, error: detail } : { ok: true, note_id: "private-id" }
      },
      saveMessage: () => "private-id"
    }
  })
  const summary = { tab, content, template: {} }
  assert.equal((await runtime.send("EXTRACT_CONTENT_FOR_PICKER", { tab })).content, content)
  assert.equal((await runtime.send("SAVE_TAB_TO_NOTE", { tab })).note_id, "private-id")
  assert.equal((await runtime.send("SUMMARIZE_CONTENT", summary)).summary_markdown, "private-summary")
  assert.equal((await runtime.send("SUMMARIZE_AND_SAVE", {
    ...summary, notebookId: "private-notebook", targetDoc: "private-document"
  })).ok, true)
  for (failure of ["response", "exception"]) {
    assert.match((await runtime.send("SUMMARIZE_CONTENT", summary)).error, /private-response/)
    assert.match((await runtime.send("SAVE_TAB_TO_NOTE", { tab })).error, /private-response/)
  }
  assert.doesNotMatch(logs(), /private/)
  assert.match(logs(), /429/)
  assert.match(logs(), /content_len=/)
})

test("弹窗保留提取失败详情供界面展示，不重复写入日志", async () => {
  const changes = []
  const { result, logs } = load("popup.tsx", {
    runtime: {
      getURL: path => path,
      sendMessage: async () => ({ ok: false, error: detail })
    },
    tabs: { query: async () => [] },
    storage: {
      local: {
        get: async key => ({ [key]: { tab, mode: "full", createdAt: Date.now() } }),
        remove: async () => {}
      },
      onChanged: { addListener() {} }
    }
  }, {
    react: {
      useState: value => [value, next => changes.push(next)],
      useRef: current => ({ current }),
      useEffect: fn => fn()
    },
    "react/jsx-runtime": { jsx() {}, jsxs() {} },
    "./config/api": { apiFetch: async () => ({ ok: false }) },
    "./services/restore": { originalTab: tab => tab },
    "./services/floatingActions": { FLOATING_SAVE_REQUEST_KEY: "pending" }
  }, { setInterval() {} })
  result.default()
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(changes.some(item => item?.extractError === detail))
  assert.doesNotMatch(logs(), /private/)
})

function videoFixture(sendMessage) {
  const registry = {}
  const document = { title: tab.title, querySelector: () => null, querySelectorAll: () => [] }
  const runtime = { onMessage: { addListener() {}, removeListener() {} }, sendMessage }
  const { result, logs } = load("translator/TKtranslatorVideo.ts", { runtime }, {}, {
    globalThis: registry, document, location: { hostname: "vimeo.com" },
    // 阻止自动发现播放器，以下只向管理器提供合成字幕和资源。
    setTimeout() {}, window: { clearTimeout() {} }, HTMLElement: class {},
    performance: { now: () => 100, getEntriesByType: () => [{ name: "https://vimeocdn.com/private-file.vtt" }] }
  })
  result.injectTKtranslatorVideo(8)
  return { manager: registry.__tabKeepTKtranslatorVideo, registry, logs }
}

test("动态字幕翻译及取消的日志不包含字幕原文或译文", async () => {
  const { manager, logs } = videoFixture(async ({ items }) => {
    if (items) return { ok: true, results: [{ id: items[0].id, translatedText: "private-translation" }] }
  })
  const cue = { startTime: 0, endTime: 3, text: content }
  manager.video = { currentTime: 1, textTracks: [{ cues: [cue] }] }
  manager.selectedTrackId = "html5-0-en-subtitles"
  manager.refreshHtmlCues()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(manager.getStatus().translatedCount, 1)
  cue.text = "private-change"
  manager.refreshHtmlCues()
  manager.video.currentTime = 10
  manager.syncToTime()
  assert.match(logs(), /取消过期翻译/)
  assert.match(logs(), /requestMs/)
  assert.doesNotMatch(logs(), /private/)
})

test("Vimeo 诊断不记录播放器地址、字幕路径、字幕轨名称或响应错误", async () => {
  const { manager, registry, logs } = videoFixture(async () => ({ ok: false, error: detail }))
  registry.__tabKeepVimeoPlayerConstructor = class {
    async ready() {}
    async getTextTracks() { return [{ language: "en", kind: "captions", label: tab.title }] }
    on() {}
    async getCurrentTime() { throw Error(detail) }
  }
  manager.findVimeoIframe = () => ({ src: "https://player.vimeo.com/video/1?h=private-token" })
  await manager.initializeVimeo()
  assert.match(manager.getStatus().error, /private-response/)
  manager.selectedTrackId = "dom-vimeo"
  manager.cues = [{ key: "site-live-vimeo-1", text: content, start: 0, end: 2 }]
  manager.syncToTime()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(manager.getStatus().error, detail)
  assert.match(logs(), /trackCount/)
  assert.doesNotMatch(logs(), /private/)
  const diagnostics = manager.getVimeoCaptionDiagnostics()
  assert.match(diagnostics, /captionResourceCount=1/)
  assert.doesNotMatch(diagnostics, /private/)
})

test("YouTube 回退字幕时日志只保留异常类型，不记录签名地址或响应片段", () => {
  let reply
  const track = { languageCode: "en", name: tab.title, baseUrl: tab.url }
  const window = {
    location: { origin: "https://example.org" }, addEventListener() {},
    postMessage: response => { reply = response.result },
    ytInitialPlayerResponse: {
      videoDetails: { videoId: "private-video" },
      captions: { playerCaptionsTracklistRenderer: { captionTracks: [track] } }
    }
  }
  const { result, logs } = load("translator/TKtranslatorVideo.ts", {}, {}, {
    window, XMLHttpRequest: class {}, document: { title: tab.title, querySelector: () => null },
    performance: { getEntriesByType() { throw new SyntaxError(detail) } }
  })
  result.installTKtranslatorYoutubeBridge("test")
  window.__tabKeepTKtranslatorYoutubeBridge.listener({
    source: window, origin: window.location.origin, data: {
      source: "tabkeep-tktranslator", nonce: "test", type: "request",
      action: "cues", requestId: "1", trackId: "en:0:subtitles"
    }
  })
  assert.equal(reply.liveCaptionMode, true)
  assert.equal(reply.videoTitle, tab.title)
  assert.match(logs(), /SyntaxError/)
  assert.doesNotMatch(logs(), /private/)
})
