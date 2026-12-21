import { useEffect, useState } from "react"
import { Button } from "./ui/button"
import { apiFetch } from "../config/api"

type Item = { id: string; name: string; revision: number; tabs: number }
type Status = { active?: Item & { windowIds: number[]; warning?: string }; previous?: string }

async function send(action: string, extra = {}) {
  const result = await chrome.runtime.sendMessage({ type: "TAB_TOOL", action, ...extra })
  if (result?.error) throw new Error(result.error)
  return result
}

export function WorkspaceMenu() {
  const [items, setItems] = useState<Item[]>([])
  const [status, setStatus] = useState<Status>({})
  const [windowId, setWindowId] = useState<number>()
  const [message, setMessage] = useState("")
  const [busy, setBusy] = useState(false)
  const active = status.active
  async function load() {
    const [state, win, res] = await Promise.all([
      send("workspace-status"),
      chrome.windows.getCurrent(),
      apiFetch("/workspaces"),
    ])
    if (!res.ok) throw new Error("请检查桌面端连接。")
    const versions: Item[] = await res.json()
    setItems(versions.filter((v, i) => versions.findIndex((x) => x.id === v.id) === i))
    setStatus(state)
    setWindowId(win.id)
  }
  useEffect(() => {
    void load().catch(() => setMessage("工作空间暂时不可用，请检查桌面端连接。"))
  }, [])
  async function run(item?: Item) {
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
      await load()
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "操作失败，请重新打开扩展。")
    } finally {
      setBusy(false)
    }
  }
  if (!items.length && !message) return null
  return (
    <details className="mb-2 rounded border border-gray-200 bg-white text-xs">
      <summary className="cursor-pointer truncate px-3 py-2 font-medium">
        工作空间 · {active?.name || "选择工作空间"}
      </summary>
      <div className="space-y-2 border-t p-2">
        <p>切换时保存并收纳当前工作空间，独立窗口保持打开。请先保存网页中的编辑内容。</p>
        {active && windowId !== undefined && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void run()}>
            {active.windowIds.includes(windowId) ? "将此窗口设为独立窗口" : "将此窗口加入当前工作空间"}
          </Button>
        )}
        {(message || active?.warning) && <p role="status">{message || active?.warning}</p>}
        <div className="max-h-40 overflow-auto">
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
        </div>
      </div>
    </details>
  )
}
