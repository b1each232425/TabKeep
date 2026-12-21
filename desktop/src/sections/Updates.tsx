import { useEffect, useState } from "react"
import { getVersion } from "@tauri-apps/api/app"
import { invoke } from "@tauri-apps/api/core"
import { backendRequest } from "../api"
import { CheckCircle2, Download, Globe, RefreshCw } from "lucide-react"
import tabkeepIcon from "../assets/tabkeep-icon.png"
import { Button, Switch } from "../components"

type Release = { version: string; sha256: string; notes: string; size: number }
type Client = { id: string; browser: string; version?: string }
const autoKey = "updates.auto"
const skipped = "updates.skip"
const last = "updates.last"

export function useUpdates() {
  const [auto, setAuto] = useState(localStorage.getItem(autoKey) !== "off")
  const [current, setCurrent] = useState("")
  const [release, setRelease] = useState<Release | null>(null)
  const [message, setMessage] = useState("")
  const [busy, setBusy] = useState(false)

  async function check(manual = true) {
    if (busy) return
    setBusy(true)
    setMessage("正在检查更新…")
    localStorage.setItem(last, String(Date.now()))
    try {
      const next = await invoke<Release | null>("check_update")
      const hidden = !manual && next && localStorage.getItem(skipped) === next.version
      setRelease(hidden ? null : next)
      setMessage(hidden ? "已跳过此版本" : next ? "" : "已是最新版本")
    } catch (err) {
      setMessage(String(err))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    void getVersion().then(setCurrent).catch(() => setMessage("请在桌面客户端检查更新"))
    const elapsed = Date.now() - Number(localStorage.getItem(last))
    if (import.meta.env.PROD && auto && (elapsed < 0 || elapsed >= 86400000)) void check(false)
  }, [])

  async function install() {
    if (!release || busy) return
    setBusy(true)
    setMessage("正在下载并校验安装包，请稍候…")
    try {
      await invoke("install_update", { version: release.version, digest: release.sha256 })
    } catch (err) {
      setMessage(String(err))
    } finally {
      setBusy(false)
    }
  }

  return { current, release, busy, message, auto, check, install,
    toggle(enabled: boolean) {
      localStorage.setItem(autoKey, enabled ? "on" : "off")
      setAuto(enabled)
    },
    skip() {
      if (release) localStorage.setItem(skipped, release.version)
      setRelease(null)
      setMessage("已跳过此版本，手动检查可再次查看")
    },
  }
}

function compatibility(client: Client, current: string) {
  const version = client.version
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) return "未上报版本，请检查扩展更新"
  if (!current) return ""
  const [major, minor] = version.split(".").map(Number)
  const [appMajor, appMinor] = current.split(".").map(Number)
  if (major > appMajor || (major === appMajor && minor > appMinor)) return "建议更新桌面端"
  if (major < appMajor || minor < appMinor) return "建议更新扩展，部分功能可能不可用"
  return "版本匹配"
}

export function Updates({ state }: { state: ReturnType<typeof useUpdates> }) {
  const [clients, setClients] = useState<Client[]>([])
  const [status, setStatus] = useState("")
  const [refreshing, setRefreshing] = useState(false)
  async function refresh() {
    setRefreshing(true)
    setStatus("正在检查连接…")
    try {
      const list = await backendRequest<Client[]>("GET", "/tab-groups/clients")
      setClients(list)
      setStatus(list.length ? "" : "没有已连接的扩展，请打开浏览器后刷新。")
    } catch {
      setStatus("暂时无法读取扩展版本，请检查服务连接。")
    } finally {
      setRefreshing(false)
    }
  }
  useEffect(() => { void refresh() }, [])
  const { current, release, busy, message } = state
  return (
    <div className="space-y-4 text-sm">
      <section className="tk-panel" aria-labelledby="desktop-version">
        <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-5">
          <div className="flex items-center gap-3">
            <img src={tabkeepIcon} alt="" className="h-12 w-12 rounded-xl shadow-sm" />
            <div>
              <h2 id="desktop-version" className="text-lg font-semibold text-slate-900">TabKeep</h2>
              <p className="mt-0.5 text-slate-500">桌面端{current && ` · v${current}`}</p>
            </div>
          </div>
          <Button disabled={busy} onClick={() => void state.check()}>
            <RefreshCw size={15} aria-hidden />
            检查更新
          </Button>
        </div>
        {message && (
          <p role="status" className="mx-5 mb-4 break-words rounded-md bg-slate-50 px-3 py-2 text-slate-700">
            {message}
          </p>
        )}
        {release && (
          <div className="mx-5 mb-4 space-y-3 rounded-lg border border-sky-100 bg-sky-50/50 p-4">
            <div className="flex flex-wrap items-baseline gap-2">
              <h3 className="font-semibold">发现新版本 v{release.version}</h3>
              <span className="text-xs text-slate-500">{(release.size / 1048576).toFixed(1)} MB</span>
            </div>
            {release.notes && <p className="whitespace-pre-wrap break-words leading-6">{release.notes}</p>}
            <p className="text-xs leading-5 text-slate-600">下载完成后将退出并安装，请先保存工作。浏览器扩展需单独更新。</p>
            <div className="flex flex-wrap gap-2">
              <Button disabled={busy} onClick={state.install}>
                <Download size={15} aria-hidden />下载并更新
              </Button>
              <Button variant="ghost" disabled={busy} onClick={state.skip}>跳过此版本</Button>
            </div>
          </div>
        )}
        <div className="mx-5 border-t border-slate-100 py-2 [&_.tk-toggle]:w-full [&_.tk-toggle]:flex-row-reverse [&_.tk-toggle]:items-center [&_.tk-toggle]:justify-between">
          <Switch label="启动时检查更新" description="每 24 小时最多自动检查一次"
            checked={state.auto} onChange={state.toggle} />
        </div>
      </section>

      <section className="tk-panel" aria-labelledby="extension-versions">
        <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3">
          <h2 id="extension-versions" className="tk-panel-title">浏览器扩展</h2>
          <Button variant="secondary" disabled={refreshing} onClick={refresh}>
            <RefreshCw size={15} aria-hidden className={refreshing ? "animate-spin" : ""} />刷新
          </Button>
        </div>
        <div className="mx-5 border-t border-slate-100" aria-live="polite">
          {status ? <p className="py-4 text-slate-600">{status}</p> : (
            <ul className="divide-y divide-slate-100">
              {clients.map(client => {
                const hint = compatibility(client, current)
                const matched = hint === "版本匹配"
                return (
                  <li key={client.id} className="flex flex-wrap items-center justify-between gap-3 py-4">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <Globe size={17} aria-hidden className="text-slate-500" />
                      <span className="font-medium">{client.browser === "edge" ? "Microsoft Edge" : "Google Chrome"}</span>
                      {client.version && <span className="break-all text-slate-500">v{client.version}</span>}
                    </div>
                    {hint && (
                      <span className={matched ? "inline-flex items-center gap-1.5 text-slate-600" : "text-amber-800"}>
                        {matched && <CheckCircle2 size={16} aria-hidden className="text-emerald-600" />}
                        {hint}
                      </span>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </section>
    </div>
  )
}
