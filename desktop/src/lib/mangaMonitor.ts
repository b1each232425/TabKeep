import type { OcrFlowResult } from "../types"

function fallback(page: OcrFlowResult) {
  return /视觉校对不可用|未配置视觉模型/.test(page.ocrEngine ?? "")
}

export function regionNotice(page: OcrFlowResult) {
  const message = page.message || (page.ok ? "翻译完成" : page.error || "翻译未完成")
  return fallback(page) ? message + "（未进行视觉校对）" : message
}

export function createMangaMonitor(io: {
  current: () => boolean
  read: () => Promise<string>
  translate: (key: string, preview: (page: OcrFlowResult) => void, context: [string, string][]) => Promise<OcrFlowResult>
  publish: (page: OcrFlowResult | null) => Promise<void>
  notice: (text: string) => void
  retryable: (enabled: boolean) => void
  error: (err: unknown) => string
}) {
  const cache = new Map<string, OcrFlowResult>()
  // Keep only keys in reading order. A return visit rewinds the context,
  // independently of cache eviction order.
  const trail: string[] = []
  function contextFor(key: string): [string, string][] {
    const prefix = key.slice(0, key.lastIndexOf(":") + 1)
    const pairs: [string, string][] = []
    for (const prior of trail.slice(-2)) {
      if (prior === key || prior.slice(0, prior.lastIndexOf(":") + 1) !== prefix) continue
      const lines: [string, string][] = []
      for (const region of cache.get(prior)?.translatedRegions ?? []) {
        const source = region.sourceText?.trim()
        const target = region.translatedText?.trim()
        if (source && target && source !== target && source.length <= 100 && target.length <= 100)
          lines.push([source, target])
      }
      pairs.push(...lines.slice(-3))
    }
    return pairs
  }
  let previous = ""
  let handled = ""
  let visible = false
  let delay = 350

  async function clear() {
    io.retryable(false)
    if (visible) {
      await io.publish(null)
      visible = false
    }
  }

  return {
    retry() {
      if (!handled || !io.current()) return
      cache.delete(handled)
      handled = ""
      io.retryable(false)
      io.notice("准备重新翻译…")
    },
    async scan(): Promise<number> {
      let translating = false
      try {
        const key = await io.read()
        if (!io.current()) return delay
        if (previous !== key) {
          previous = key
          handled = ""
          await clear()
          if (io.current()) io.notice("等待画面稳定…")
          return delay
        }
        if (handled === key) return delay
        await clear()
        if (!io.current()) return delay
        io.notice("正在翻译本页…")
        translating = true
        let pending = Promise.resolve()
        let accepting = true
        const preview = (partial: OcrFlowResult) => {
          if (!accepting || !io.current()) return
          pending = pending.then(async () => {
            if (!accepting || !io.current() || await io.read() !== key) return
            if (!accepting || !io.current()) return
            visible = true
            await io.publish(partial)
          }).catch(() => { /* A preview must never block the final translation. */ })
        }
        let page: OcrFlowResult
        try {
          page = cache.get(key) ?? await io.translate(key, preview, contextFor(key))
        } finally {
          accepting = false
          await pending
        }
        translating = false
        if (!io.current()) return delay
        const latest = await io.read()
        if (!io.current()) return delay
        if (latest !== key) {
          await clear()
          if (!io.current()) return delay
          previous = latest
          io.notice("等待画面稳定…")
          return delay
        }
        visible = true
        await io.publish(page)
        if (!io.current()) return delay
        handled = key
        delay = 350
        io.retryable(true)
        if (page.ok && page.translatedText?.trim() && !fallback(page) &&
            !page.translatedRegions?.some(r => !r.translatedText?.trim())) {
          cache.delete(key)
          cache.set(key, page)
          if (cache.size > 12) cache.delete(cache.keys().next().value!)
          const index = trail.indexOf(key)
          if (index >= 0) trail.splice(index)
          trail.push(key)
          if (trail.length > 12) trail.shift()
        }
      } catch (err) {
        if (!io.current()) return delay
        const message = io.error(err)
        if (translating && visible) {
          try { await clear() } catch { /* Retry clearing on the next scan. */ }
          if (!io.current()) return delay
        }
        if (translating && message.includes("画面已变化")) {
          previous = ""
          delay = Math.min(1400, delay * 2)
          io.notice("等待画面稳定…")
        } else if (translating) {
          handled = previous
          io.retryable(true)
          io.notice(message + "，可点击「重译本页」重试")
        } else {
          previous = handled = ""
          try { await clear() } catch { /* Retry clearing on the next scan. */ }
          if (io.current()) io.notice(message)
          return 1500
        }
      }
      return delay
    }
  }
}
