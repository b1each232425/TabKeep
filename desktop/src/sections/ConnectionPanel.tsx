import { useEffect, useState } from "react"
import { backendRequest, formatUnknownError, openEdgeStore } from "../api"
import { Button, Notice } from "../components"
import { pollWhileVisible } from "../lib/visiblePolling"

type Browser = { id: string; browser: "edge" | "chrome"; code: string; online: boolean }
type Connections = {
  pending: Browser[]
  browsers: Browser[]
  legacy: boolean
  lastClose?: { browser: string; closed: number; total: number; status: string; time: number }
}
const label = (name: string) => name === "edge" ? "Edge" : "Chrome"

export function ConnectionPanel({ onHistory, onRefresh }: {
  onHistory: () => void
  onRefresh: () => Promise<void>
}) {
  const [data, setData] = useState<Connections>()
  const [error, setError] = useState("")
  const [connectionIssue, setConnectionIssue] = useState("")
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (busy) return
    let previous = data
    return pollWhileVisible(3000, async current => {
      try {
        const state = await backendRequest<Connections>("GET", "/connections")
        if (!current()) return
        setConnectionIssue("")
        setData(state)
        const justConnected = previous && state.browsers.some(b =>
          b.online && !previous?.browsers.some(old => old.id === b.id && old.online))
        previous = state
        if (justConnected) void onRefresh()
      } catch (e) {
        if (current()) {
          setData(undefined)
          setConnectionIssue("无法核对浏览器授权，请确认桌面端和本机服务均已更新并刷新。" + formatUnknownError(e))
        }
      }
    })
  }, [busy])


  const act = async (action: () => Promise<void>) => {
    setBusy(true)
    setError("")
    try { await action() }
    catch (e) { setError(formatUnknownError(e)) }
    finally { setBusy(false) }
  }
  const connected = data?.legacy || data?.browsers.some(b => b.online)
  const close = data?.lastClose
  return <section className="space-y-2 text-sm">
    {data?.pending.map(b => <div key={b.id} className="flex flex-wrap items-center gap-3 rounded-lg bg-blue-50 p-3">
      <span className="flex-1">{label(b.browser)} 请求连接，确认扩展显示的配对码为 <strong>{b.code}</strong> 后再允许同步普通标签页和分组。</span>
      <Button size="sm" variant="secondary" disabled={busy} onClick={() => act(async () => {
        await backendRequest("DELETE", "/connections/" + b.id)
      })}>拒绝</Button>
      <Button size="sm" disabled={busy} onClick={() => act(async () => {
        await backendRequest("POST", "/connections/" + b.id + "/approve")
      })}>允许连接</Button>
    </div>)}
    {import.meta.env.PROD && data && !data.browsers.some(b => b.browser === "edge" && b.online) && (
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => act(openEdgeStore)}>
          安装 Edge 扩展
        </Button>
        <span className="text-muted-foreground">已安装？打开扩展，点击「连接桌面端」。</span>
      </div>
    )}
    <details>
      <summary className="cursor-pointer py-1 font-medium">连接与隐私 · {data ? connected ? "扩展已连接" : "扩展未连接" : "暂未确认连接"}</summary>
      <div className="space-y-3 py-2">
        {data && !connected && <p>请在浏览器中打开 TabKeep 扩展，点击「连接桌面端」。</p>}
        {connected && <p>初次使用可用两个普通网页建组，在「标签管理 → 标签归档」试试收纳和恢复。收纳会关闭组内标签页。</p>}
        {data?.legacy && <p>旧版扩展已连接，正在使用原有授权。</p>}
        {data?.browsers.map(b => <div className="flex items-center gap-3" key={b.id}>
          <span>{label(b.browser)} · {b.code} · {b.online ? "已连接" : "已授权，等待连接"}</span>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => act(async () => {
            await backendRequest("DELETE", "/connections/" + b.id)
          })}>撤销授权</Button>
        </div>)}
        <Button size="sm" variant="secondary" onClick={onHistory}>管理浏览记录与活跃时长</Button>
      </div>
    </details>
    {close && <p className="text-xs text-muted-foreground">最近一次保存分组 · {new Date(close.time).toLocaleString()} · {label(close.browser)} · {
      close.status === "closed" ? "已关闭归档的分组网页" : close.status === "saved" ? "分组已保存，尚未确认关闭结果" :
      "部分操作未完成，已处理 " + close.closed + "/" + close.total + " 个窗口，请检查浏览器"
    }</p>}
    {(error || connectionIssue) && <Notice tone="warning">{error || connectionIssue}</Notice>}
  </section>
}
