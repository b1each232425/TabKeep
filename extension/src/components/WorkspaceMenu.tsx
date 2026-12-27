import { ChevronDown } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { Button } from "./ui/button"
import { apiFetch } from "../config/api"

type Item = { id: string; name: string; revision: number; tabs: number }
type Status = { active?: Item & { windowIds: number[]; warning?: string }; previous?: string }

async function send(action: string, extra = {}) {
  const result = await chrome.runtime.sendMessage({ type: "TAB_TOOL", action, ...extra })
  if (!result) throw new Error("无法连接扩展，请重新打开弹窗。")
  if (result?.error) throw new Error(result.error)
  return result
}

export function WorkspaceMenu({ onSwitched }: { onSwitched: () => Promise<void> }) {
  const [items, setItems] = useState<Item[]>([])
  const [status, setStatus] = useState<Status>({})
  const [windowId, setWindowId] = useState<number>()
  const [message, setMessage] = useState("")
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const opened = useRef(false)
  const active = status.active
  // 折叠时只读浏览器会话，展开后再取快照列表和此窗口的状态。
  useEffect(() => {
    let cancelled = false
    void send("workspace-status").then(state => {
      if (!cancelled && !opened.current) setStatus(state)
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [])
  async function load() {
    const [state, win, res] = await Promise.all([
      send("workspace-status"),
      chrome.windows.getCurrent(),
      apiFetch("/workspaces", { signal: AbortSignal.timeout(5000) }),
    ])
    if (!res.ok) throw new Error("请检查桌面端连接。")
    const versions: Item[] = await res.json()
    const latest = new Map<string, Item>()
    for (const item of versions) {
      if ((latest.get(item.id)?.revision ?? 0) < item.revision) latest.set(item.id, item)
    }
    setItems([...latest.values()])
    setStatus(state)
    setWindowId(win.id)
  }
  async function refresh() {
    if (busy) return
    opened.current = true
    setBusy(true)
    setMessage("")
    setFailed(false)
    try {
      await load()
    } catch {
      setFailed(true)
      setMessage("工作空间暂时不可用，请检查桌面端连接。")
    } finally {
      setBusy(false)
    }
  }
  async function run(item?: Item) {
    if (busy || failed) return
    setBusy(true)
    setMessage("")
    try {
      const result = await send(item ? "workspace-switch" : "workspace-window", {
        previous: active?.id || "",
        workspaceId: item?.id,
        revision: item?.revision,
        expectedRevision: item?.revision,
        windowId,
      })
      setMessage(result.message)
      try {
        await Promise.all([load(), item && onSwitched()])
      } catch {
        setMessage(result.message + " 列表未更新，请刷新。")
        setFailed(true)
      }
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "操作失败，请重新打开扩展。")
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <details className="group mx-4 mb-2 rounded-md border border-slate-200 bg-white text-xs"
      onToggle={event => { if (event.currentTarget.open) void refresh() }}>
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 font-medium">
        <span className="truncate">工作空间 · {active?.name || "选择工作空间"}</span>
        <ChevronDown className="shrink-0 group-open:rotate-180" size={14} aria-hidden="true" />
      </summary>
      <div className="space-y-2 border-t px-3 py-2" aria-busy={busy}>
        {active && !failed && <p>切换时会保存并收纳当前工作空间，独立窗口保持打开。请先保存网页中的编辑内容。</p>}
        {active && !failed && windowId !== undefined && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void run()}>
            {active.windowIds.includes(windowId) ? "将此窗口设为独立窗口" : "将此窗口加入当前工作空间"}
          </Button>
        )}
        {(message || active?.warning) && <p role="status">{message || active?.warning}</p>}
        {failed && <Button size="sm" variant="outline" onClick={() => void refresh()}>刷新工作空间</Button>}
        {!failed && !items.length && <p>{busy ? "正在读取工作空间…" : "在桌面端保存工作空间后，可在这里继续工作。"}</p>}
        {!failed && <div className="max-h-40 overflow-auto">
          {items
            .filter((i) => i.id !== active?.id)
            .map((item) => (
              <div key={item.id} className="flex items-center gap-2 py-1">
                <span className="flex-1 truncate">
                  {item.name} · {item.tabs} 页
                </span>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(item)}>
                  {active ? "切换" : status.previous === item.id ? "继续工作" : "开始使用"}
                </Button>
              </div>
            ))}
        </div>}
      </div>
    </details>
  )
}
