import { useEffect, useMemo, useRef, useState } from "react"
import { pollWhileVisible } from "../lib/visiblePolling"
import { AppWindow, Pin, Plus, RefreshCw, Save } from "lucide-react"
import { backendRequest } from "../api/client"
import { Button, Dialog, EmptyState, Notice, SelectMenu, Switch } from "../components"

type Client = { id: string; browser: string }
type WindowData = {
  focused: boolean
  groups: { title: string; collapsed: boolean; color: string }[]
  tabs: { title: string; url: string; active: boolean; pinned: boolean; group: number }[]
}
export type WorkspaceVersion = Client & {
  name: string
  revision: number
  automatic: number
  protected?: number
  saved: string
  windows: number
  tabs: number
  groups: number
}
type Version = WorkspaceVersion
type Capture = { windows: WindowData[]; skipped: number; windowIds: number[] }
type WorkspaceState = {
  active?: { id: string; name: string; windowIds: number[]; warning?: string }
  previous?: string
}
type Operation = "新建工作空间" | "保存进度" | "删除工作空间" | "切换工作空间" | "停止自动保存"

const path = (v: Version) => "/workspaces/" + v.id + "/" + v.revision
const browser = (c: Client) => (c.browser === "edge" ? "Edge" : "Chrome")
const time = (v: Version) => new Date(v.saved).toLocaleString("zh-CN", { hour12: false })
const colors: Record<string, string> = {
  blue: "#4285f4",
  green: "#188038",
  red: "#d93025",
  yellow: "#e6a400",
  cyan: "#129baf",
  purple: "#9334e6",
  grey: "#80868b",
  orange: "#e8710a",
  pink: "#d01884",
}

function WindowList({
  windows,
  excluded = [],
  toggle,
}: {
  windows: WindowData[]
  excluded?: number[]
  toggle?: (i: number) => void
}) {
  return (
    <div className="divide-y divide-slate-100">
      {windows.map((w, i) => (
        <div key={i} className="flex items-start gap-2 py-2">
          {toggle && (
            <input
              type="checkbox"
              className="mt-1.5"
              checked={!excluded.includes(i)}
              aria-label={"选择窗口 " + (i + 1)}
              onChange={() => toggle(i)}
            />
          )}
          <details className="min-w-0 flex-1" open={!toggle && i === 0}>
            <summary className="cursor-pointer text-sm">
              <strong>窗口 {i + 1}</strong> · {w.tabs.length} 页 · {w.groups.length} 个标签组
              {w.focused && " · 主窗口"}
              <span className="block truncate text-xs text-slate-500 mt-1">
                {w.groups.map((g) => g.title || "未命名组").join("、") ||
                  (w.tabs.find((t) => t.active) || w.tabs[0]).title}
              </span>
            </summary>
            <div className="pl-4 pt-2 text-sm">
              {w.tabs.map((t, j) => {
                const group = w.groups[t.group]
                return (
                  <div key={j}>
                    {group && w.tabs[j - 1]?.group !== t.group && (
                      <div className="flex items-center gap-2 mt-2 font-medium">
                        <span
                          className="w-2 h-2 rounded-full shrink-0"
                          style={{ background: colors[group.color] }}
                        />
                        <span className="truncate">
                          {group.title || "未命名组"}
                          {group.collapsed && "（已折叠）"}
                        </span>
                      </div>
                    )}
                    <div
                      className={"flex items-center gap-2 py-1 " + (group ? "pl-4" : "")}
                      title={t.title + " · " + t.url}
                    >
                      {t.pinned && <Pin size={13} aria-label="已固定" className="shrink-0" />}
                      <span className="truncate">{t.title || t.url}</span>
                      {t.active && <span className="shrink-0 text-xs text-blue-700">当前页</span>}
                    </div>
                  </div>
                )
              })}
            </div>
          </details>
        </div>
      ))}
    </div>
  )
}

export function Workspaces({ initialId = "" }: { initialId?: string }) {
  const [clients, setClients] = useState<Client[]>([])
  const [target, setTarget] = useState("")
  const [state, setState] = useState<WorkspaceState>()
  const [auto, setAuto] = useState(true)
  const active = state?.active
  const [versions, setVersions] = useState<Version[]>([])
  const lastRefresh = useRef(-Infinity)
  const [pollError, setPollError] = useState("")
  const [id, setId] = useState(initialId)
  const [revision, setRevision] = useState(0)
  const [loaded, setLoaded] = useState<{ version: Version; windows: WindowData[] }>()
  const [capture, setCapture] = useState<Capture>()
  const [excluded, setExcluded] = useState<number[]>([])
  const [name, setName] = useState("")
  const [op, setOp] = useState<Operation>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [message, setMessage] = useState("")
  const client = clients.find((c) => c.id === target)
  const latest = useMemo(() => {
    const seen = new Set<string>()
    return versions.filter(version => {
      if (seen.has(version.id)) return false
      seen.add(version.id)
      return true
    })
  }, [versions])
  const history = useMemo(() => versions.filter(v => v.id === id), [versions, id])
  const current = history[0]
  const selected = history.find((v) => v.revision === revision) || current
  const historical = selected !== current
  const preview = loaded && loaded.version === selected ? loaded.windows : []
  const windows = (capture?.windows || []).filter((_, i) => !excluded.includes(i))
  const saving = op === "新建工作空间" || op === "保存进度"

  async function run(task: () => Promise<void>) {
    setBusy(true)
    setError("")
    setMessage("")
    try {
      await task()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function refresh(preferred = id) {
    const [items, connected] = await Promise.all([
      backendRequest<Version[]>("GET", "/workspaces"),
      backendRequest<Client[]>("GET", "/tab-groups/clients"),
    ])
    setClients(connected)
    setTarget((old) => connected.find((c) => c.id === old)?.id || connected[0]?.id || "")
    setVersions(items)
    lastRefresh.current = performance.now()
    setPollError("")
    setId(items.find((v) => v.id === preferred)?.id || items[0]?.id || "")
    setRevision(0)
  }

  useEffect(() => {
    void run(() => refresh())
  }, [])
  useEffect(() => {
    let cancelled = false
    setLoaded(undefined)
    if (selected)
      void backendRequest<{ windows: WindowData[] }>("GET", path(selected))
        .then((data) => {
          if (!cancelled) setLoaded({ version: selected, windows: data.windows })
        })
        .catch((e) => {
          if (!cancelled) setError(String(e))
        })
    return () => {
      cancelled = true
    }
  }, [selected])

  useEffect(() => {
    if (!target || op || busy) return
    return pollWhileVisible(6000, async current => {
      try {
        // 刚完成手动刷新或切换工作空间时只需补查扩展状态。
        const [next, items] = await Promise.all([
          tool<WorkspaceState>("workspace-status"),
          performance.now() - lastRefresh.current < 1000 ? null : backendRequest<Version[]>("GET", "/workspaces"),
        ])
        if (!current()) return
        setPollError("")
        setState(next)
        if (!items) return
        setVersions((old) => (JSON.stringify(old) === JSON.stringify(items) ? old : items))
        setId((old) => items.find((v) => v.id === old)?.id || items[0]?.id || "")
      } catch (e) {
        if (current()) {
          setState(undefined)
          setPollError(e instanceof Error ? e.message : String(e))
        }
      }
    })
  }, [target, op, busy])

  async function tool<T>(action: string, data?: WindowData[], extra: Record<string, unknown> = {}) {
    const result = await backendRequest<T & { error?: string }>(
      "POST",
      "/tab-groups/tools/" + encodeURIComponent(target),
      { action, windows: data, previous: active?.id || "", ...extra },
    )
    if (result.error) throw new Error(result.error === "未知操作" ? "请更新并重新加载浏览器扩展" : result.error)
    return result
  }

  async function begin(update: boolean) {
    const now = await tool<WorkspaceState>("workspace-status")
    setState(now)
    if (now.active?.id !== active?.id) throw new Error("当前工作空间已变化，请重新操作。")
    if (update && active?.id === current.id) {
      const result = await tool<{ message: string }>("workspace-checkpoint")
      await refresh()
      setMessage(result.message)
      return
    }
    setAuto(!update && !now.active)
    const data = await tool<Capture>("workspace-capture")
    if (!data.windows.length) throw new Error("没有可保存的网页，请先打开普通网页。")
    setCapture(data)
    setExcluded([])
    setName(update ? current.name : "")
    setOp(update ? "保存进度" : "新建工作空间")
  }

  function close() {
    setCapture(undefined)
    setOp(undefined)
    setError("")
  }

  async function changeSession(action: "workspace-switch" | "workspace-stop") {
    const result = await tool<{ message: string }>(
      action,
      undefined,
      action === "workspace-switch"
        ? { workspaceId: selected.id, revision: selected.revision, expectedRevision: current.revision }
        : {},
    )
    close()
    setState(undefined)
    await refresh()
    setMessage(result.message)
  }

  async function openCopy() {
    const result = await tool<{ opened: number; incomplete: number }>("workspace-restore", preview)
    if (result.incomplete)
      setError(
        "已新建 " + result.opened + " 个窗口，有 " + result.incomplete + " 个窗口未完整恢复，请检查浏览器。",
      )
    else setMessage("已打开 " + result.opened + " 个独立窗口，不会自动保存到工作空间。")
  }

  async function confirm() {
    if (saving && client && capture) {
      const result = await backendRequest<{ id: string; revision: number }>(
        "POST",
        op === "保存进度" ? path(current) : "/workspaces",
        { name: name.trim(), browser: client.browser, windows },
      )
      close()
      await refresh(result.id)
      if (auto && op === "新建工作空间") {
        await tool("workspace-bind", undefined, {
          workspaceId: result.id,
          revision: result.revision,
          windowIds: capture.windowIds.filter((_, i) => !excluded.includes(i)),
        })
      }
      setMessage("已保存 " + windows.length + " 个窗口。")
    } else if (op === "切换工作空间" || op === "停止自动保存") {
      await changeSession(op === "切换工作空间" ? "workspace-switch" : "workspace-stop")
    } else if (op === "删除工作空间") {
      await backendRequest("DELETE", path(current))
      close()
      await refresh()
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold mr-auto">工作空间</h2>
        {client && (
          <SelectMenu
            label="操作浏览器"
            value={target}
            onChange={(value) => {
              setState(undefined)
              setTarget(value)
              setError("")
              setMessage("")
            }}
            disabled={busy}
            options={clients.map((c, i) => ({
              value: c.id,
              label: browser(c) + (clients.length > 1 ? " " + (i + 1) : ""),
            }))}
          />
        )}
        <Button variant="secondary" disabled={busy} onClick={() => void run(() => refresh())}>
          <RefreshCw size={15} />
          刷新
        </Button>
        <Button disabled={busy || !client} onClick={() => void run(() => begin(false))}>
          <Plus size={16} />
          保存当前窗口
        </Button>
      </div>
      {!client && !busy && <Notice>连接浏览器扩展后点击刷新，即可保存或恢复窗口。</Notice>}
      {active && (
        <div className="flex flex-wrap gap-2 items-center text-sm">
          <strong>正在使用 · {active.name}</strong>
          <span>
            {active.windowIds.length} 个窗口 · {active.warning ? "自动保存暂停" : "自动保存已开启"}
          </span>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setOp("停止自动保存")}>
            停止自动保存
          </Button>
        </div>
      )}
      {active?.warning && <Notice tone="warning">{active.warning}</Notice>}
      {!active && state?.previous && latest.some((v) => v.id === state.previous) && (
        <Notice>
          上次使用「{latest.find((v) => v.id === state.previous)?.name}
          」。点击「继续工作」会打开所选工作空间并自动保存进度。
        </Notice>
      )}
      {(error || pollError) && !op && <Notice tone="warning">{error || pollError}</Notice>}
      {message && <Notice>{message}</Notice>}
      {!current ? (
        !busy && (
          <EmptyState
            title="还没有工作空间"
            description="保存当前浏览器中的多个窗口，下次一起恢复网页、固定标签和标签组。"
          />
        )
      ) : (
        <div className="tk-detail-layout">
          <aside className="tk-detail-items">
            {latest.map((v) => (
              <button
                key={v.id}
                className="tk-detail-choice"
                aria-pressed={v.id === id}
                disabled={busy}
                onClick={() => {
                  setId(v.id)
                  setRevision(0)
                  setMessage("")
                  setError("")
                }}
              >
                <strong className="truncate">
                  {v.name}
                  {v.id === active?.id && " · 当前"}
                </strong>
                <span className="text-xs">
                  {browser(v)} · {v.windows} 个窗口 · {v.tabs} 页
                </span>
                <span className="text-xs text-slate-500">
                  {v.automatic ? "自动" : "手动"} · {time(v)}
                </span>
              </button>
            ))}
          </aside>
          <section className="tk-panel min-w-0">
            <div className="tk-panel-header flex flex-wrap items-center gap-2">
              <strong className="truncate mr-auto">{current.name}</strong>
              {historical ? (
                <Button
                  variant="secondary"
                  disabled={busy || !client || !preview.length}
                  onClick={() => void run(openCopy)}
                >
                  <AppWindow size={15} />
                  打开副本
                </Button>
              ) : (
                <Button variant="secondary" disabled={busy || !client} onClick={() => void run(() => begin(true))}>
                  <Save size={15} />
                  保存进度
                </Button>
              )}
              {state && (active?.id !== current.id || historical) && (
                <Button
                  disabled={busy || !client || !preview.length}
                  onClick={() => {
                    if (active || historical) setOp("切换工作空间")
                    else void run(() => changeSession("workspace-switch"))
                  }}
                >
                  {historical ? "回到此版" : active ? "切换到此空间" : "继续工作"}
                </Button>
              )}
            </div>
            <div className="tk-panel-body space-y-2">
              <div className="flex flex-wrap gap-2 items-center justify-between text-sm">
                <span>
                  {browser(selected)} · {selected.windows} 个窗口 · {selected.groups} 个标签组 · {selected.tabs} 页
                </span>
                {history.length > 1 && (
                  <SelectMenu
                    label="快照版本"
                    disabled={busy}
                    value={String(selected.revision)}
                    onChange={(v) => setRevision(Number(v))}
                    options={history.map((v, i) => ({
                      value: String(v.revision),
                      label:
                        (i ? "第 " + v.revision + " 版" : "最新") +
                        (v.protected ? " · 缩减前 · " + v.tabs + " 页 · " : v.automatic ? " · 自动 · " : " · 手动 · ") +
                        time(v),
                    }))}
                  />
                )}
              </div>
              {selected === current && history[1]?.protected === 1 && (
                <Notice>
                  上一版有 {history[1].windows} 个窗口、{history[1].tabs} 页，已保留。
                  <Button variant="ghost" disabled={busy} onClick={() => setRevision(history[1].revision)}>查看缩减前快照</Button>
                </Notice>
              )}
              <div className="max-h-[45vh] overflow-auto">
                <WindowList key={path(selected)} windows={preview} />
              </div>
              <Button
                variant="ghost"
                disabled={busy || active?.id === current.id}
                onClick={() => setOp("删除工作空间")}
              >
                删除工作空间
              </Button>
            </div>
          </section>
        </div>
      )}
      <Dialog
        open={!!op}
        title={op || ""}
        busy={busy}
        onClose={close}
        footer={
          <>
            <Button variant="secondary" disabled={busy} onClick={close}>
              取消
            </Button>
            <Button
              loading={busy}
              disabled={busy || (saving && (!name.trim() || !windows.length))}
              onClick={() => void run(confirm)}
            >
              {saving
                ? "保存快照"
                : op === "切换工作空间"
                  ? "确认切换"
                  : op === "停止自动保存"
                    ? "确认停止"
                    : "确认删除"}
            </Button>
          </>
        }
      >
        {error && <Notice tone="warning">{error}</Notice>}
        {saving && capture && (
          <div className="space-y-3">
            <label className="block">
              工作空间名称
              <input
                className="tk-input w-full mt-1"
                maxLength={80}
                value={name}
                disabled={busy || op === "保存进度"}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如 TabKeep 开发"
              />
            </label>
            <p className="text-sm">
              已选 {windows.length} 个窗口，共 {windows.reduce((n, w) => n + w.tabs.length, 0)}{" "}
              页。自动和手动快照各保留最近 10 版，另保护最近 3 个缩减前版本。
            </p>
            {op === "新建工作空间" && state && !active && (
              <Switch
                label="自动保存这些窗口"
                checked={auto}
                onChange={setAuto}
                description="设为当前工作空间。切换时收纳这些窗口，其他窗口保持打开。"
              />
            )}
            {capture.skipped > 0 && (
              <p className="text-sm">已跳过 {capture.skipped} 个新标签页、内部页面或不支持的网址。</p>
            )}
            <div className="max-h-[38vh] overflow-auto">
              <WindowList
                windows={capture.windows}
                excluded={excluded}
                toggle={(i) =>
                  !busy && setExcluded((prev) => (prev.includes(i) ? prev.filter((n) => n !== i) : [...prev, i]))
                }
              />
            </div>
          </div>
        )}
        {op === "停止自动保存" && (
          <p>停止跟踪「{active?.name}」的窗口，保留现有快照和打开的网页。尚未保存的变化不会写入快照。</p>
        )}
        {op === "切换工作空间" && (
          <p>
            {active ? "保存并收纳「" + active.name + "」管理的窗口，保留独立窗口。" : "保留现有窗口。"}
            打开「{selected.name}」第 {selected.revision} 版的全部 {selected.tabs} 个标签页，并自动保存后续变化。
            {selected !== current && "此历史版本将成为新的工作进度。"}
            切换前请保存网页中的编辑内容。
          </p>
        )}
        {op === "删除工作空间" && <p>永久删除「{current.name}」及其全部快照？已打开的浏览器窗口会保留。</p>}
      </Dialog>
    </div>
  )
}
