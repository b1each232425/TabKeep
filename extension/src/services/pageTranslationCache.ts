import type { DesktopTranslateBatchPayload, DesktopTranslateBatchResponse } from "../config/api"

const prefix = "pageTranslation:v1:"
const lifetime = 30 * 60_000
const encoder = new TextEncoder()
let writes = 0

type Entry = { time: number; value: string }
type Translate = (payload: DesktopTranslateBatchPayload) => Promise<DesktopTranslateBatchResponse>

async function key(parts: string[]) {
  const bytes = encoder.encode(JSON.stringify(parts))
  const digest = await crypto.subtle.digest("SHA-256", bytes)
  return prefix + btoa(String.fromCharCode(...new Uint8Array(digest)))
}

// Session storage survives worker suspension. Only evict our own entries.
async function prune(store: chrome.storage.StorageArea) {
  const data = await store.get()
  const entries = Object.keys(data).filter(k => k.startsWith(prefix))
    .sort((a, b) => data[b].time - data[a].time)
  let budget = 3 * 1024 * 1024
  const stale = entries.filter(k => {
    const entry = data[k] as Entry
    budget -= 256 + entry.value.length * 2
    return budget < 0 || entry.time <= Date.now() - lifetime
  })
  if (stale.length) await store.remove(stale)
}

async function readCache(payload: DesktopTranslateBatchPayload, sender: chrome.runtime.MessageSender) {
  const store = chrome.storage.session
  const origin = sender.origin
  if (!store || sender.tab?.incognito || !origin || !/^https?:\/\//.test(origin)
      || !payload.items.length || payload.items.length > 128 || payload.context) return

  let keys: string[]
  let entries: Record<string, Entry>
  try {
    keys = await Promise.all(payload.items.map(({ text }) =>
      key([origin, payload.sourceLang ?? "auto", payload.targetLang ?? "简体中文", text])))
    entries = await store.get(keys)
  } catch {
    return
  }
  const now = Date.now()
  const hits = keys.map(k => entries[k]?.time > now - lifetime ? entries[k].value : undefined)
  return { hits, keys, store }
}

export async function lookupPageTranslations(
  payload: DesktopTranslateBatchPayload,
  sender: chrome.runtime.MessageSender,
) {
  return (await readCache(payload, sender))?.hits ?? []
}

export async function translatePageBatch(
  payload: DesktopTranslateBatchPayload,
  sender: chrome.runtime.MessageSender,
  translate: Translate,
): Promise<DesktopTranslateBatchResponse> {
  if (payload.items.length > 8) return translate(payload)
  const cached = await readCache(payload, sender)
  if (!cached) return translate(payload)
  const { hits, keys, store } = cached
  const missing = payload.items.filter((_, i) => !hits[i])
  let response: DesktopTranslateBatchResponse = { ok: true }
  if (missing.length) {
    try {
      response = await translate({ ...payload, items: missing })
    } catch (error) {
      response = { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
  const fresh = new Map(response.results?.map(item => [item.id, item]))
  const updates: Record<string, Entry> = {}
  const results = payload.items.map(({ id }, i) => {
    if (hits[i]) return { id, translatedText: hits[i] }
    const result = fresh.get(id)
    if (response.ok && !result?.error && result?.translatedText?.trim()) {
      updates[keys[i]] = { time: Date.now(), value: result.translatedText }
    }
    return result ?? { id, error: response.error || "翻译服务没有返回译文" }
  })
  if (Object.keys(updates).length) {
    try {
      if (++writes % 32 === 0) await prune(store)
      await store.set(updates)
    } catch {
      // Storage pressure must never turn a successful translation into a failure.
      await prune(store).catch(() => undefined)
    }
  }
  return { ...response, results }
}

