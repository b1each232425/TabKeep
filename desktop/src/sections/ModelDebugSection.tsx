import { useCallback, useEffect, useRef, useState } from "react"
import { PlugZap, RefreshCw } from "lucide-react"
import { backendRequest } from "../api"
import { Button, Notice } from "../components/primitives"

type Route = { provider: "chatgpt" | "api"; model: string; host: string }
const statuses = { success: "成功", failed: "失败", empty: "空回复", cancelled: "已取消", timeout: "超时" }
type Call = Route & {
  at: number
  ms: number
  feature: string
  returned: string | null
  status: keyof typeof statuses
}
type Snapshot = { active: Route | null; calls: Call[] }
const channel = (route: Route) => route.provider === "chatgpt" ? "ChatGPT 登录授权" : "API 服务"

export default function ModelDebugSection() {
  const [data, setData] = useState<Snapshot>()
  const [test, setTest] = useState<Call>()
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState("")
  const [testError, setTestError] = useState("")
  const sequence = useRef(0)
  const refresh = useCallback(async () => {
    const id = ++sequence.current
    try {
      const next = await backendRequest<Snapshot>("GET", "/debug/model")
      if (id !== sequence.current) return
      setData(next)
      setError("")
    } catch {
      if (id !== sequence.current) return
      setData(undefined)
      setError("无法读取调用记录，请确认已启动开发版后端。")
    }
  }, [])

  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => { if (!document.hidden) void refresh() }, 5000)
    return () => { sequence.current++; window.clearInterval(timer) }
  }, [refresh])

  async function probe() {
    setTesting(true)
    setTest(undefined)
    setTestError("")
    try {
      setTest(await backendRequest<Call>("POST", "/debug/model/test"))
    } catch {
      setTestError("测试未完成，请检查主模型设置和后端连接。")
    } finally {
      setTesting(false)
      void refresh()
    }
  }

  const active = data?.active
  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <h1 className="tk-page-title">模型调用</h1>
        <Button variant="secondary" onClick={() => void refresh()}><RefreshCw size={16} />刷新</Button>
      </div>
      {error && <Notice tone="warning">{error}</Notice>}
      <section className="tk-panel">
        <div className="tk-panel-header">
          <h2 className="tk-panel-title">当前主模型</h2>
          <Button disabled={!active || testing} onClick={() => void probe()}>
            <PlugZap size={16} />{testing ? "测试中…" : "测试连接"}
          </Button>
        </div>
        <div className="tk-panel-body space-y-3">
          {active ? <div className="flex flex-wrap items-center gap-3 break-all">
            <strong>{active.model}</strong>
            <span className="tk-badge">{channel(active)}</span>
            <span className="text-sm text-muted-foreground">{active.host}</span>
          </div> : <p>{data ? "请先启用主模型并保存设置。" : error ? "当前配置不可用" : "正在读取设置…"}</p>}
          <p className="text-sm text-muted-foreground">按已保存的设置发送一次简短测试请求，可能消耗额度。</p>
          {testError && <Notice tone="warning">{testError}</Notice>}
          {test && <Notice tone={test.status === "success" ? "success" : "warning"}>
            上次测试{statuses[test.status]} · {channel(test)} · {test.host} · 请求 {test.model} ·
            返回模型 {test.returned || "未提供"} · {test.ms} ms
          </Notice>}
        </div>
      </section>
      <section className="tk-panel">
        <div className="tk-panel-header">
          <h2 className="tk-panel-title">最近调用</h2>
          <span className="text-xs text-muted-foreground">最多 50 条 · 后端重启后清空</span>
        </div>
        <div className="tk-panel-body space-y-3">
          <p className="text-sm text-muted-foreground">仅记录经后端主模型接口完成的请求。返回模型由服务商提供。</p>
          {data && (data.calls.length ? <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-muted-foreground">
                <tr>{["时间", "功能", "调用渠道", "请求模型", "返回模型", "结果"].map(label =>
                  <th key={label} className="whitespace-nowrap py-2 pr-3 font-medium">{label}</th>)}</tr>
              </thead>
              <tbody>{data.calls.map((call, i) => (
                <tr key={call.at + "-" + i} className="border-t">
                  <td className="whitespace-nowrap py-3 pr-3" title={new Date(call.at).toLocaleString()}>
                    {new Date(call.at).toLocaleTimeString("zh-CN", { hour12: false })}
                  </td>
                  <td className="pr-3">{call.feature}</td>
                  <td className="pr-3">{channel(call)}
                    <div className="break-all text-xs text-muted-foreground">{call.host}</div>
                  </td>
                  <td className="max-w-44 break-all pr-3">{call.model}</td>
                  <td className="max-w-44 break-all pr-3">{call.returned || "未提供"}</td>
                  <td className="whitespace-nowrap">
                    <span className={call.status === "success" ? "" : "text-amber-700"}>{statuses[call.status]}</span>
                    <div className="text-xs text-muted-foreground">{call.ms} ms</div>
                  </td>
                </tr>
              ))}</tbody>
            </table>
          </div> : <p className="py-5 text-center text-sm text-muted-foreground">暂无调用记录，可点击「测试连接」验证当前配置。</p>)}
        </div>
      </section>
    </div>
  )
}
