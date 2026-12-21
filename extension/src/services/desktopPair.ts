import { apiFetch, ensureApiToken } from "../config/api"

export type PairResult = { connected: true } | { connected: false; code?: string }

let pending: Promise<PairResult> | undefined

// 只从弹窗按钮进入，普通重连和后台探测不能再次授权。
export function connectDesktop(): Promise<PairResult> {
  return pending ??= requestConnection().finally(() => { pending = undefined })
}

async function requestConnection(): Promise<PairResult> {
  const browser = /Edg\//.test(navigator.userAgent) ? "edge" : "chrome"
  const token = await ensureApiToken()
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))
  const digest = Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("")
  const host = process.env.NODE_ENV === "development" ? "com.tabkeep.desktop.dev" : "com.tabkeep.desktop"
  try {
    await chrome.runtime.sendNativeMessage(host, { browser, digest })
  } catch {
    // 旧桌面端或浏览器禁用本机通信时，沿用原有的配对码。
  }
  // 即使本机消息丢失，也以服务端对当前凭据的判断为准。
  const res = await apiFetch("/connections/request", {
    method: "POST", body: JSON.stringify({ browser }), signal: AbortSignal.timeout(4000)
  })
  if (!res.ok) throw new Error("无法连接桌面端")
  const data = await res.json()
  if (data.connected === true) return { connected: true }
  if (typeof data.code === "string" && /^\d{6}$/.test(data.code)) return { connected: false, code: data.code }
  throw new Error("请更新桌面端")
}
