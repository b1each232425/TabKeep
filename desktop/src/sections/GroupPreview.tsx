import { useState } from "react"
import { backendRequest } from "../api"
import { Button, Dialog, Notice, SelectMenu } from "../components"
import type { ClassifyResponse, TabCategory, TabData } from "../types"
import { loadTabGroupStyle } from "./BrowserPreferences"

type Client = { id: string; browser: string }
type Snapshot = { windowId: number; tabs: TabData[]; domainGroups?: Record<string, string> }
type Preview = Snapshot & { result: Record<string, string>; mode: "topic" | "domain" }
type Outcome = { createdGroups: number; skipped: number; failedGroups: number }

async function tool<T>(client: string, body: object) {
  const response = await backendRequest<T & { error?: string }>(
    "POST", "/tab-groups/tools/" + encodeURIComponent(client), body,
  )
  if (response.error === "未知操作") throw new Error("请更新并重新加载浏览器扩展。")
  if (response.error) throw new Error(response.error)
  return response
}

export function GroupPreview({ categories, disabled }: { categories: TabCategory[]; disabled: boolean }) {
  const [open, setOpen] = useState(false)
  const [clients, setClients] = useState<Client[]>([])
  const [target, setTarget] = useState("")
  const [preview, setPreview] = useState<Preview>()
  const [pending, setPending] = useState("")
  const [message, setMessage] = useState("")
  const [done, setDone] = useState(false)

  async function load(id?: string) {
    setOpen(true)
    setDone(false)
    setPreview(undefined)
    setMessage("")
    setPending("正在读取浏览器窗口…")
    try {
      if (!id) {
        setTarget("")
        setClients([])
        const list = await backendRequest<Client[]>("GET", "/tab-groups/clients")
        setClients(list)
        if (!list.length) throw new Error("请连接浏览器扩展后重试。")
        if (list.length > 1) return
        id = list[0].id
      }
      setTarget(id)
      const { tabs, windowId, domainGroups } = await tool<Snapshot>(id, { action: "group-preview" })
      if (!tabs?.length) throw new Error("当前窗口没有可整理的标签页。")
      setPending(`正在为 ${tabs.length} 个标签页分组…`)
      const { mode = "topic", result, error } = await backendRequest<ClassifyResponse>(
        "POST", "/classify", { tabs, categories, domainFallback: true },
      )
      if (mode === "domain" && !error) {
        if (!domainGroups) throw new Error("请更新 TabKeep 浏览器扩展后再预览域名分组。")
        // 只将预览里能组成同站分组的标签发回扩展，单页和已有分组保持原状。
        const grouped = tabs.filter(tab => !!domainGroups[tab.id])
        if (!grouped.length) throw new Error("当前窗口没有同一网站的多个标签页。")
        setPreview({ tabs: grouped, windowId, result: domainGroups, mode })
        return
      }
      if (error || !result) throw new Error(error || "未收到分组结果。")
      if (tabs.some(tab => !result[tab.id])) throw new Error("分组结果不完整，请重新预览。")
      setPreview({ tabs, windowId, result, mode })
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "无法生成预览，请重试。")
    } finally {
      setPending("")
    }
  }

  async function apply() {
    if (!preview || pending) return
    setPending("正在应用分组…")
    try {
      const { createdGroups, skipped, failedGroups } = await tool<Outcome>(target, {
        action: "group-apply", ...preview, style: loadTabGroupStyle(),
      })
      setMessage([
        `已创建 ${createdGroups} 个分组`,
        skipped && `跳过 ${skipped} 个已变化的标签页`,
        failedGroups && `${failedGroups} 个分组未完成`,
      ].filter(Boolean).join("，") + "。")
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "未收到确认，请检查浏览器中的分组。")
    } finally {
      setDone(true)
      setPending("")
    }
  }

  const groups = new Map<string, TabData[]>()
  for (const tab of preview?.tabs ?? []) {
    const name = preview!.result[tab.id]
    if (!groups.has(name)) groups.set(name, [])
    groups.get(name)!.push(tab)
  }
  const busy = !!pending
  return (
    <>
      <Button variant="secondary" disabled={disabled} title={disabled ? "请先完成分组编辑" : undefined}
        onClick={() => void load()}>分组预览</Button>
      <Dialog open={open} title="分组预览" busy={busy} onClose={() => setOpen(false)}
        footer={<>
          <Button variant="secondary" disabled={busy} onClick={() => setOpen(false)}>{done ? "完成" : "取消"}</Button>
          {!done && (preview
            ? <Button disabled={busy} onClick={apply}>应用分组</Button>
            : message && <Button disabled={busy} onClick={() => void load()}>重试</Button>)}
        </>}>
        <div className="space-y-3">
          {clients.length > 1 && !done && <SelectMenu label="浏览器" value={target} disabled={busy}
            options={clients.map((c, i) => ({ value: c.id, label: `${c.browser === "edge" ? "Edge" : "Chrome"} ${i + 1}` }))}
            onChange={id => void load(id)} />}
          {!target && !busy && !message && <p>选择要整理的浏览器。</p>}
          {pending && <p role="status">{pending}</p>}
          {message && <Notice>{message}</Notice>}
          {preview && !done && <>
            <p className="font-medium">{clients.find(c => c.id === target)?.browser === "edge" ? "Edge" : "Chrome"} · {preview.tabs.length} 个标签页 · {groups.size} 个分组</p>
            <p className="text-sm text-muted-foreground">{preview.mode === "domain"
              ? "按域名整理下列标签页。只有一页的网站保留原位。"
              : "应用后会重新整理下列标签页，不会保存分组设置。"}</p>
            {[...groups].map(([name, tabs], i) => (
              <details key={name} open={i === 0} className="rounded-md border border-border">
                <summary className="cursor-pointer px-3 py-2 font-medium">{name} · {tabs.length} 页</summary>
                {tabs.map(tab => <div key={tab.id} className="border-t border-border px-3 py-2 text-sm">
                  <div className="truncate" title={tab.title}>{tab.title || "无标题"}</div>
                  <div className="truncate text-xs text-muted-foreground" title={tab.url}>{tab.url}</div>
                </div>)}
              </details>
            ))}
          </>}
        </div>
      </Dialog>
    </>
  )
}
