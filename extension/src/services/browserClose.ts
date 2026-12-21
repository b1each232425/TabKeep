import { originalTab, pendingPage } from "./restore"
import { checking } from "./watchTabs"

// 工作空间切换和分组收纳共用。无法检查页面时保留原标签。
export async function safeToClose(tabs: chrome.tabs.Tab[]): Promise<boolean> {
  if (
    !tabs.length ||
    tabs.some(
      (t) =>
        t.incognito ||
        !t.id ||
        checking.has(t.id) ||
        t.audible ||
        t.pendingUrl ||
        (!t.discarded && t.status === "loading") ||
        !/^https?:\/\//i.test(originalTab(t).url || ""),
    )
  ) return false
  const dirty = await chrome.storage.session.get(tabs.map((t) => "tk.dirty." + t.id))
  if (tabs.some((t) => dirty["tk.dirty." + t.id])) return false
  const editable = await Promise.all(
    tabs.map(async (t) => {
      if (t.discarded || pendingPage(t.url)) return false
      try {
        const results = await chrome.scripting.executeScript({
          target: { tabId: t.id!, allFrames: true },
          func: () =>
            Array.from(document.querySelectorAll("input,textarea,select")).some((el) => {
              if (el instanceof HTMLInputElement)
                return el.value !== el.defaultValue || el.checked !== el.defaultChecked
              if (el instanceof HTMLTextAreaElement) return el.value !== el.defaultValue
              return (
                el instanceof HTMLSelectElement &&
                Array.from(el.options).some((o) => o.selected !== o.defaultSelected)
              )
            }) ||
            !!document.querySelector('[contenteditable="true"],[contenteditable=""]') ||
            Array.from(document.querySelectorAll("video,audio")).some(
              (el) => el instanceof HTMLMediaElement && !el.paused && !el.ended,
            ),
        })
        return !results.length || results.some((r) => r.result !== false)
      } catch {
        return true
      }
    }),
  )
  return !editable.some(Boolean)
}

export async function requireSafeClose(tabs: chrome.tabs.Tab[]) {
  if (!(await safeToClose(tabs))) {
    throw new Error("组内有正在编辑、播放、加载或无法检查的网页，已停止关闭。")
  }
}

// 只关闭初始标签 ID，避免误关最后一次检查后新开的页面。
export function target(win: chrome.windows.Window, grouped: boolean) {
  if (win.incognito || win.id == null || !win.tabs?.length) throw new Error("无法确认普通窗口中的页面，已停止关闭。")
  const tabs = win.tabs.map(tab => {
    if (tab.incognito || tab.id == null || !tab.url || tab.pendingUrl && tab.pendingUrl !== tab.url)
      throw new Error("有页面正在跳转或无法读取，请稍后重试。")
    return [tab.id, tab.url, tab.index, tab.pinned, grouped ? tab.groupId : -1] as const
  })
  return { id: win.id, tabs: tabs.map(t => t[0]), signature: JSON.stringify(tabs) }
}

export type CloseTarget = ReturnType<typeof target>

export async function verifyTarget(expected: CloseTarget) {
  const current = await chrome.windows.get(expected.id, { populate: true })
  if (target(current, true).signature !== expected.signature) throw new Error("窗口中的页面已变化，已停止关闭。")
  return current.tabs!
}

export async function closeTargets(targets: CloseTarget[], sender: number | undefined, progress: (n: number) => void) {
  const ordered = targets.slice().sort((a, b) => Number(a.id === sender) - Number(b.id === sender))
  for (const [index, win] of ordered.entries()) {
    const tabs = await verifyTarget(win)
    await requireSafeClose(tabs.filter(t => win.tabs.includes(t.id!)))
    const latest = await verifyTarget(win)
    if (latest.some(t => win.tabs.includes(t.id!) && (t.audible || t.pendingUrl || checking.has(t.id!))))
      throw new Error("网页状态已变化，已停止关闭。")
    await chrome.tabs.remove(win.tabs)
    const remaining = await chrome.tabs.query({})
    if (remaining.some(t => t.id != null && win.tabs.includes(t.id))) throw new Error("部分页面仍在等待确认，已停止关闭其他窗口。")
    progress(index + 1)
  }
}
