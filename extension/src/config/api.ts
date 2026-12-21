// Extension-side API constants and helpers.
//
// Keep backend URLs and auth header construction in one place so popup
// and background use the same endpoints.

import type { SaveTabResult } from "../types/note"

const dev = process.env.NODE_ENV === "development"
const backendPort = dev ? Number(process.env.PLASMO_PUBLIC_TABKEEP_BACKEND_PORT ?? 38471) : 38471
const desktopPort = dev ? Number(process.env.PLASMO_PUBLIC_TABKEEP_DESKTOP_PORT ?? 38472) : 38472
export const FASTAPI_URL = `http://127.0.0.1:${backendPort}`
export const DESKTOP_URL = `http://127.0.0.1:${desktopPort}`
export const NEWS_READER_URL = dev && process.env.PLASMO_PUBLIC_TABKEEP_UI_PORT
  ? `http://localhost:${Number(process.env.PLASMO_PUBLIC_TABKEEP_UI_PORT)}/news-reader/`
  : `${FASTAPI_URL}/reader/`
export const API_TOKEN_STORAGE_KEY = "tabkeepApiToken"

export type CaptureMode = "link" | "full" | "summary"

export interface DesktopCapturePayload {
  source: "tabkeep"
  mode: CaptureMode
  title: string
  url: string
  contentMarkdown?: string
  excerpt?: string
  favIconUrl?: string
  capturedAt: string
  notebookId?: string
  collectionFolder?: string
  manualFolder?: boolean
  targetDoc?: string | null
}

export interface DesktopTranslatePayload {
  text: string
  sourceLang?: string
  targetLang?: string
  context?: string
}

export interface DesktopTranslateResponse {
  ok: boolean
  text?: string
  translatedText?: string
  sourceLang?: string
  targetLang?: string
  model?: string
  error?: string
  phase?: "ocr" | "translate" | "done" | "error" | null
  message?: string | null
  detail?: string
}

export interface DesktopTranslateBatchItem {
  id: string
  text: string
}

export interface DesktopTranslateBatchPayload {
  items: DesktopTranslateBatchItem[]
  sourceLang?: string
  targetLang?: string
  context?: string
}

export interface DesktopTranslateBatchResult {
  id: string
  translatedText?: string
  error?: string
}

export interface DesktopTranslateBatchResponse {
  ok: boolean
  results?: DesktopTranslateBatchResult[]
  sourceLang?: string
  targetLang?: string
  model?: string
  error?: string
  detail?: string
}

export type DesktopOcrProvider = "paddleocr_v6"

export interface DesktopOcrPayload {
  screenshot?: boolean
  provider?: DesktopOcrProvider
  sourceLang?: string
  targetLang?: string
}

export interface DesktopOcrResponse {
  ok: boolean
  text?: string
  provider?: DesktopOcrProvider
  imagePath?: string
  translatedText?: string
  model?: string
  error?: string
  detail?: string
}

function generateToken(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
}

export async function getApiToken(): Promise<string> {
  const stored = await chrome.storage.local.get(API_TOKEN_STORAGE_KEY)
  return typeof stored[API_TOKEN_STORAGE_KEY] === "string"
    ? stored[API_TOKEN_STORAGE_KEY]
    : ""
}

export async function setApiToken(token: string): Promise<void> {
  await chrome.storage.local.set({ [API_TOKEN_STORAGE_KEY]: token })
}

let initializing: Promise<string> | undefined
export function ensureApiToken(): Promise<string> {
  return initializing ??= initializeToken().finally(() => { initializing = undefined })
}

async function initializeToken(): Promise<string> {
  const existing = await getApiToken()
  if (existing) return existing
  const token = generateToken()
  await setApiToken(token)
  return token
}

// 旧版扩展曾与桌面端共用凭据。先确认服务已保存新摘要，再替换本机值。
export async function upgradeLegacyToken(browser: "chrome" | "edge"): Promise<boolean> {
  const key = "tabkeepPendingUpgrade"
  const next: string = (await chrome.storage.local.get(key))[key] || generateToken()
  await chrome.storage.local.set({ [key]: next })
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(next))
  const digest = Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("")
  const response = await apiFetch("/connections/upgrade", {
    method: "POST", signal: AbortSignal.timeout(4000), body: JSON.stringify({ browser, digest })
  })
  if (!response.ok || !(await response.json()).ok) return false
  await setApiToken(next)
  await chrome.storage.local.remove(key)
  return true
}

export async function apiHeaders(extra?: HeadersInit): Promise<HeadersInit> {
  const token = await ensureApiToken()
  return {
    "Content-Type": "application/json",
    "X-TabKeep-Token": token,
    ...(extra ?? {}),
  }
}

export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = await apiHeaders(init.headers)
  return fetch(`${FASTAPI_URL}${path}`, { ...init, headers })
}

export async function checkBackendHealth(): Promise<boolean> {
  try {
    const res = await fetch(`${FASTAPI_URL}/`, { method: "GET" })
    return res.ok
  } catch {
    return false
  }
}

export async function desktopFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = await apiHeaders(init.headers)
  return fetch(`${DESKTOP_URL}${path}`, { ...init, headers })
}

export async function checkDesktopHealth(): Promise<boolean> {
  try {
    const res = await desktopFetch("/health", { method: "GET" })
    return res.ok
  } catch {
    return false
  }
}

// Choose the transport before submitting. A lost response may follow a successful write.
export async function saveNote(payload: DesktopCapturePayload): Promise<SaveTabResult> {
  // 已确认的目录直接交给提供推荐的后端，兼容不支持该字段的旧桌面端。
  const desktop = payload.collectionFolder === undefined && await checkDesktopHealth()
  const res = desktop
    ? await desktopFetch("/capture", { method: "POST", body: JSON.stringify(payload) })
    : await apiFetch("/notes/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: payload.title, url: payload.url, mode: payload.mode,
          content: payload.contentMarkdown, excerpt: payload.excerpt,
          collection_folder: payload.collectionFolder,
          manual_folder: payload.manualFolder,
          notebook_id: payload.notebookId ?? "", target_doc: payload.targetDoc ?? null
        })
      })
  const body = await res.json()
  const result = desktop ? body.data ?? body : body
  if (!res.ok || !result.ok) {
    throw new Error(result.error || result.detail || "保存失败，请检查笔记设置")
  }
  return result
}

export function saveMessage(result: SaveTabResult, mode: CaptureMode) {
  const label = mode === "summary" ? "摘要" : mode === "full" ? "全文" : "链接"
  const message = result.duplicate ? label + "已收藏，跳过重复保存" : label + "已保存"
  return result.note_id?.endsWith(".md") ? message + " · " + result.note_id : message
}

export async function translateWithDesktop(
  payload: DesktopTranslatePayload,
  endpoint: "/translate" | "/input_translate" | "/selection_translate" = "/translate",
): Promise<DesktopTranslateResponse> {
  const res = await desktopFetch(endpoint, {
    method: "POST",
    body: JSON.stringify(payload),
  })
  const data = (await res.json()) as DesktopTranslateResponse
  if (!res.ok || !data.ok) {
    return {
      ...data,
      ok: false,
      error: data.error || data.detail || `桌面端翻译失败: HTTP ${res.status}`,
    }
  }
  return data
}

export async function translateBatchWithDesktop(
  payload: DesktopTranslateBatchPayload,
  signal?: AbortSignal,
): Promise<DesktopTranslateBatchResponse> {
  const res = await desktopFetch("/translate/batch", {
    method: "POST",
    body: JSON.stringify(payload),
    signal,
  })
  const data = (await res.json()) as DesktopTranslateBatchResponse
  if (!res.ok || !data.ok) {
    return {
      ...data,
      ok: false,
      error: data.error || data.detail || `桌面端批量翻译失败: HTTP ${res.status}`,
    }
  }
  return data
}

export async function ocrWithDesktop(
  payload: DesktopOcrPayload,
): Promise<DesktopOcrResponse> {
  const res = await desktopFetch("/ocr_recognize", {
    method: "POST",
    body: JSON.stringify(payload),
  })
  const data = (await res.json()) as DesktopOcrResponse
  if (!res.ok || !data.ok) {
    return {
      ...data,
      ok: false,
      error: data.error || data.detail || `桌面端 OCR 失败: HTTP ${res.status}`,
    }
  }
  return data
}
