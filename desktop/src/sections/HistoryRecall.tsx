import { useEffect, useRef, useState } from "react"
import { DateRangePicker, EmptyState, FilterChip, SidePanel, Toast, Skeleton } from "../components"
import { Disclosure, SearchBox, SelectMenu, Switch } from "../components/controls"
import { backendRequest } from "../api/client"
import { Button, Notice } from "../components/primitives"
import type { Visit } from "./historyData"
import { SessionDetail } from "./HistorySessions"
import { Dialog } from "../components/overlays"

type Props = {
  browser: string
  client: string
  clients: { id: string; browser: string }[]
  setClient: (id: string) => void
  open: (rows: Visit[], group?: string) => Promise<void>
  restore: (rows: Visit[], group?: string) => Promise<string>
  later: (rows: Visit[]) => Promise<void>
  jump: (row: Visit) => void
}
type Feature = "rewrite" | "vector" | "rerank"
type Settings = {
  revision: number
  grants: Record<Feature, string> & { collections: boolean }
  services: Record<Feature, { token: string; endpoint: string; model: string } | null>
}
type Conditions = {
  start: string | null
  end: string | null
  domain: string
  terms: string[]
  sites: boolean
  intent: string
}
type Query = { q: string; sort: string; conditions?: Conditions; domainOnly?: string }
type Hit = Visit & {
  pages: number
  count: number
  duration: number | null
  collected: boolean
  evidence: { kind: string; text: string }[]
}
type Result = {
  conditions: Conditions
  snapshot: number
  cursor: string
  total: number
  rows: Hit[]
  notices: string[]
  used: string[]
}
type Context = { anchor: number; rows: Visit[]; more: boolean; visits: Visit[] }
type Status = { pages: number; linked: number; pending: number; enabled: boolean }
const path = "/history/recall/"
const field = "min-w-0 rounded-md border border-border bg-background px-2 py-1.5 text-sm"
const link = "text-blue-700 hover:underline disabled:text-muted-foreground disabled:no-underline"
const features: [Feature, string, string][] = [
  ["rewrite", "理解搜索内容", "发送搜索词以提取关键词和同义词"],
  ["vector", "收藏语义搜索", "发送搜索词以匹配已有收藏向量"],
  ["rerank", "结果重排序", "发送搜索词、候选网页标题和相关收藏片段"],
]
const examples = [
  "昨天晚上看过的技术文章",
  "上周访问过的 GitHub 项目",
  "最近经常访问的学习网站",
  "之前看过的 RAG 教程",
]
const time = (at: string) => new Date(at).toLocaleString("zh-CN", { dateStyle: "short", timeStyle: "short" })
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone

function highlight(text: string, terms: string[]) {
  const words = terms.filter(Boolean).map((t) => t.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&"))
  if (!words.length) return text
  return text.split(new RegExp("(" + words.join("|") + ")", "ig")).map((s, i) =>
    i % 2 ? (
      <mark className="rounded-sm bg-amber-100 text-inherit" key={i}>
        {s}
      </mark>
    ) : (
      s
    ),
  )
}

export function HistoryRecall({ browser, client, clients, setClient, open, restore, later, jump }: Props) {
  const [input, setInput] = useState("")
  const [session, setSession] = useState<number>()
  const [query, setQuery] = useState<Query>()
  const [result, setResult] = useState<Result>()
  const [updated, setUpdated] = useState<Result>()
  const [settings, setSettings] = useState<Settings>()
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState<Status>()
  const [error, setError] = useState("")
  const [busy, setBusy] = useState("")
  const [chosen, setChosen] = useState<Visit[]>([])
  const [group, setGroup] = useState<string>()
  const [context, setContext] = useState<Context>()
  const [note, setNote] = useState<string[]>()
  const [feedback, setFeedback] = useState("")
  const serial = useRef(0)
  const detail = useRef(0)
  const grantsRequest = useRef({ id: 0, writing: false })
  const touched = useRef(false)
  const c = result?.conditions
  const sites = c?.sites && !query?.domainOnly
  const rows = result?.rows ?? []

  useEffect(() => {
    let active = true
    function refreshSettings() {
      if (grantsRequest.current.writing) return
      const id = ++grantsRequest.current.id
      void backendRequest<Settings>("GET", path + "settings")
        .then((s) => {
          if (id === grantsRequest.current.id) setSettings(s)
        })
        .catch((e) => {
          if (id === grantsRequest.current.id) setError(message(e))
        })
    }
    refreshSettings()
    window.addEventListener("focus", refreshSettings)
    let timer: number | undefined
    function refreshStatus() {
      void backendRequest<Status>("GET", path + "status")
        .then((s) => {
          if (!active) return
          setStatus(s)
          if (s.pending) timer = window.setTimeout(refreshStatus, 3000)
        })
        .catch((e) => setError(message(e)))
    }
    refreshStatus()
    return () => {
      active = false
      grantsRequest.current.id++
      window.removeEventListener("focus", refreshSettings)
      window.clearTimeout(timer)
      serial.current++
      detail.current++
    }
  }, [])

  function close() {
    detail.current++
    setNote(undefined)
    setContext(undefined)
  }
  async function find(next: Query, more = false) {
    if (grantsRequest.current.writing) return
    const id = ++serial.current
    setError("")
    setFeedback("")
    setBusy("正在搜索…")
    if (!more) {
      setChosen([])
      close()
      setUpdated(undefined)
      setGroup(undefined)
      setResult(undefined)
      touched.current = false
    }
    const request = (enhanced: boolean, snapshot?: number) =>
      backendRequest<Result>("POST", path + "search", {
        ...next,
        browser,
        tz,
        enhanced,
        snapshot,
        cursor: more ? result?.cursor : "",
        offset: more ? rows.length : 0,
      })
    try {
      if (more && result) {
        const page = await request(result.used.length > 0, result.snapshot)
        if (id === serial.current) setResult({ ...page, rows: [...rows, ...page.rows] })
        return
      }
      const local = await request(false)
      if (id !== serial.current) return
      setResult(local)
      if (local.conditions.terms.length && features.some(([k]) => settings?.grants[k])) {
        setBusy("正在匹配相关内容…")
        const enhanced = await request(true, local.snapshot)
        if (id !== serial.current) return
        if (touched.current) setUpdated(enhanced)
        else setResult(enhanced)
      }
    } catch (e) {
      if (id === serial.current) setError(message(e))
    } finally {
      if (id === serial.current) setBusy("")
    }
  }
  useEffect(() => {
    if (query) void find(query)
  }, [query, browser])
  function submit(q: string) {
    if (grantsRequest.current.writing) return
    setInput(q)
    setQuery({ q: q.trim(), sort: "auto" })
  }
  function change(patch: Partial<Conditions>) {
    if (query && c) setQuery({ ...query, conditions: { ...c, ...patch }, domainOnly: "" })
  }
  function check(v: Visit) {
    const checked = chosen.some((x) => x.url === v.url)
    return (
      <input
        type="checkbox"
        className="mt-1 shrink-0"
        aria-label={"选择 " + (v.title || v.url)}
        checked={checked}
        onChange={() => {
          touched.current = true
          setChosen(checked ? chosen.filter((x) => x.url !== v.url) : [...chosen, v])
        }}
      />
    )
  }
  async function inspect(visit: number, limit = 20, collection = false) {
    touched.current = true
    const id = ++detail.current
    setError("")
    try {
      if (collection) {
        const data = await backendRequest<string[]>("POST", path + "collection", { visit })
        if (id === detail.current) {
          setNote(data)
          setContext(undefined)
        }
      } else {
        const data = await backendRequest<Context>("POST", path + "context", {
          visit,
          limit,
          browser,
          start: c?.start,
          end: c?.end,
        })
        if (id === detail.current) {
          setContext(data)
          setNote(undefined)
        }
      }
    } catch (e) {
      if (id === detail.current) setError(message(e))
    }
  }
  async function grant(patch: Partial<Settings["grants"]>) {
    if (!settings || grantsRequest.current.writing) return
    // 保存期间阻止重复操作，晚到的旧窗口快照也不能覆盖本次结果。
    const id = ++grantsRequest.current.id
    grantsRequest.current.writing = true
    setSaving(true)
    serial.current++
    setBusy("")
    setUpdated(undefined)
    setResult(undefined)
    setChosen([])
    close()
    setQuery(undefined)
    setError("")
    try {
      const next = await backendRequest<Settings>("PUT", path + "settings?revision=" + settings.revision, patch)
      if (id === grantsRequest.current.id) setSettings(next)
    } catch (e) {
      if (id !== grantsRequest.current.id) return
      setError(message(e))
      // 冲突或响应丢失后只回读，不自动重放授权。
      try {
        const latest = await backendRequest<Settings>("GET", path + "settings")
        if (id === grantsRequest.current.id) setSettings(latest)
      } catch {
        if (id === grantsRequest.current.id) {
          setSettings(undefined)
          setError("无法确认搜索设置，请重新打开智能回溯后检查。")
        }
      }
    } finally {
      grantsRequest.current.writing = false
      if (id === grantsRequest.current.id) setSaving(false)
    }
  }

  return (
    <section className="min-w-0 space-y-3 py-3" aria-label="智能回溯">
      {session && (
        <Dialog open title="浏览会话" className="tk-session-dialog" onClose={() => setSession(undefined)}>
          <SessionDetail anchor={session} client={client} restore={restore} />
        </Dialog>
      )}
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          submit(input)
        }}
      >
        <SearchBox
          label="描述想找回的网页"
          placeholder="描述你记得的内容、时间或网站…"
          value={input}
          onChange={setInput}
          maxLength={512}
        />
        <Button type="submit" disabled={saving}>搜索</Button>
      </form>
      {error && <Notice tone="warning">{error}</Notice>}
      <Toast message={feedback} onClose={() => setFeedback("")} />
      {settings && (
        <Disclosure title="搜索设置" className="space-y-2">
          <div>
            <Switch
              label="同时检索已建立索引的网页收藏"
              disabled={saving}
              checked={settings.grants.collections}
              onChange={(collections) => void grant({ collections })}
            />
          </div>
          <p className="text-xs text-muted-foreground">
            启用后，每次搜索会向对应服务发送下列内容，包含你输入的网址。更换服务或模型后需重新授权。
          </p>
          {features.map(([key, label, help]) => {
            const svc = settings.services[key]
            return (
              <div key={key}>
                <Switch
                  label={label}
                  disabled={saving || !svc}
                  checked={!!settings.grants[key]}
                  onChange={(enabled) => void grant({ [key]: enabled ? svc?.token : "" })}
                  description={
                    <>
                      {help}
                      <span className="block break-all">
                        {svc ? svc.endpoint + " · " + svc.model : "请先在设置中配置对应模型"}
                      </span>
                    </>
                  }
                />
              </div>
            )
          })}
        </Disclosure>
      )}
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground" aria-live="polite">
        {(saving && "正在保存搜索设置…") || busy ||
          (status &&
            status.pages +
              " 个历史网页" +
              (status.enabled && settings?.grants.collections ? " · " + status.linked + " 个关联收藏" : "") +
              (status.pending ? " · 正在建立索引" : ""))}
        {updated && (
          <button
            className={link}
            onClick={() => {
              setResult(updated)
              setUpdated(undefined)
            }}
          >
            查看更新结果
          </button>
        )}
        {result?.notices.map((n) => <span key={n}>{n}</span>)}
      </div>
      {!query && (
        <div className="space-y-2 py-4">
          <h2 className="font-medium">可以试试</h2>
          {examples.map((x) => (
            <button key={x} disabled={saving} className="block py-1 text-left hover:text-blue-700" onClick={() => submit(x)}>
              {x}
            </button>
          ))}
          <p className="pt-3 text-xs text-muted-foreground">
            普通网页只匹配标题和网址。已保存的收藏还可以匹配正文或摘要。
          </p>
        </div>
      )}
      {query && busy && !result && <Skeleton label="正在搜索" />}
      {query && c && result && (
        <>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <DateRangePicker
              value={c}
              onChange={(range) => change({ start: range.start ?? null, end: range.end ?? null })}
            />
            <input
              key={c.domain}
              aria-label="网站域名"
              className={field + " w-36"}
              placeholder="全部网站"
              defaultValue={c.domain}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur()
              }}
              onBlur={(e) => {
                const domain = e.target.value.trim()
                if (domain !== c.domain) change({ domain })
              }}
            />
            {c.domain && (
              <button className={link} onClick={() => change({ domain: "" })}>
                不限网站
              </button>
            )}
            {c.terms.map((t, i) => (
              <FilterChip
                key={i}
                label={t}
                onRemove={() => change({ terms: c.terms.filter((_, j) => j !== i) })}
              />
            ))}
            {query.domainOnly && (
              <button className={link} onClick={() => setQuery({ ...query, domainOnly: "" })}>
                返回网站列表
              </button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-3 border-b border-border pb-2 text-xs">
            <span className="mr-auto">
              找到 {result.total} 个{sites ? "网站" : "网页"}
            </span>
            {client ? (
              <SelectMenu
                label="打开到"
                value={client}
                onChange={setClient}
                options={clients.map((x, i) => ({
                  value: x.id,
                  label: "打开到 " + x.browser + (clients.length > 1 ? " " + (i + 1) : ""),
                }))}
              />
            ) : (
              <span>连接扩展后刷新即可打开网页</span>
            )}
            <SelectMenu
              label="结果排序"
              value={query.sort}
              onChange={(sort) => setQuery({ ...query, sort })}
              options={[
                { value: "auto", label: "按搜索意图排序" },
                { value: "relevance", label: "相关性" },
                { value: "recent", label: "最近访问" },
                { value: "frequent", label: "访问次数" },
                { value: "engaged", label: "活跃时长" },
              ]}
            />
          </div>
          {!!chosen.length && (
            <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 bg-background py-2">
              <button
                onClick={() => {
                  setChosen([])
                  setGroup(undefined)
                }}
              >
                取消选择 ({chosen.length})
              </button>
              <Button disabled={!client} onClick={() => void open(chosen)}>
                打开所选
              </Button>
              <Button
                variant="secondary"
                disabled={!client}
                onClick={() => setGroup(c.terms.join(" ") || "浏览记录")}
              >
                打开并分组
              </Button>
              <Button variant="secondary" onClick={() => void later(chosen)}>
                稍后再看
              </Button>
              {group !== undefined && (
                <>
                  <input
                    className={field}
                    aria-label="分组名称"
                    value={group}
                    onChange={(e) => setGroup(e.target.value)}
                  />
                  <Button disabled={!client || !group.trim()} onClick={() => void open(chosen, group)}>
                    确认打开
                  </Button>
                  <button onClick={() => setGroup(undefined)}>取消</button>
                </>
              )}
            </div>
          )}
          <div
            className="flex min-w-0 flex-wrap items-start gap-4"
            onPointerDown={() => {
              touched.current = true
            }}
          >
            <div className="min-w-0 flex-[2_1_350px]">
              {!rows.length && !busy && (
                <EmptyState title="没有匹配的记录" description="可以移除时间、网站或关键词限制后再试。" />
              )}
              {rows.map((row) => (
                <article key={row.id} className="flex min-w-0 items-start gap-3 border-b border-border py-3">
                  {!sites && check(row)}
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <button
                      className="block w-full truncate text-left font-medium enabled:hover:text-blue-700"
                      title={row.url}
                      disabled={!sites && !client}
                      onClick={() =>
                        sites ? setQuery({ ...query, domainOnly: row.domain }) : void open([row])
                      }
                    >
                      {sites ? row.domain : highlight(row.title || row.url, c.terms)}
                    </button>
                    {!sites && (
                      <p className="truncate text-xs text-muted-foreground">{highlight(row.url, c.terms)}</p>
                    )}
                    <p className="text-xs text-muted-foreground">
                      {time(row.at)} · 访问 {row.count} 次{sites && " · " + row.pages + " 个网页"}
                      {row.duration != null &&
                        " · 活跃 " +
                          (row.duration < 60000 ? "不足 1 分钟" : Math.round(row.duration / 60000) + " 分钟")}
                    </p>
                    {!sites &&
                      row.evidence
                        .filter((e) => !["标题匹配", "网址匹配"].includes(e.kind))
                        .map((e, i) => (
                          <p key={i} className="break-words text-sm">
                            <span className="mr-2 text-xs text-muted-foreground">{e.kind}</span>
                            {highlight(e.text, c.terms)}
                          </p>
                        ))}
                    <div className="flex flex-wrap items-center gap-3 text-xs">
                      {sites ? (
                        <button
                          className={link}
                          onClick={() => setQuery({ ...query, domainOnly: row.domain })}
                        >
                          查看网页
                        </button>
                      ) : (
                        <>
                          <button className={link} disabled={!client} onClick={() => void open([row])}>
                            打开网页
                          </button>
                          <button className={link} onClick={() => setSession(row.id)}>查看浏览会话</button>
                          <button className={link} onClick={() => void inspect(row.id)}>
                            查看浏览上下文
                          </button>
                          {row.collected && (
                            <button className={link} onClick={() => void inspect(row.id, 20, true)}>
                              查看收藏
                            </button>
                          )}
                          <button
                            className={link}
                            onClick={() =>
                              void navigator.clipboard
                                .writeText(row.url)
                                .then(() => setFeedback("链接已复制"))
                                .catch((e) => setError(message(e)))
                            }
                          >
                            复制链接
                          </button>
                          <button className={link} onClick={() => void later([row])}>
                            稍后再看
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </article>
              ))}
              {rows.length < result.total && (
                <Button variant="secondary" disabled={!!busy} onClick={() => void find(query, true)}>
                  加载更多
                </Button>
              )}
            </div>
            {(context || note) && (
              <SidePanel inline open title={context ? "浏览上下文" : "收藏内容"} onClose={close}>
                {note?.map((p, i) => (
                  <p key={i} className="whitespace-pre-wrap break-words">
                    {p}
                  </p>
                ))}
                {context && (
                  <>
                    <SelectMenu
                      className="w-full"
                      label="切换访问时间"
                      value={context.anchor}
                      searchLabel={context.visits.length > 8 ? "搜索时间或浏览器" : undefined}
                      onChange={(visit) => void inspect(visit)}
                      options={context.visits.map((v) => ({
                        value: v.id,
                        label: time(v.at) + " · " + v.browser,
                      }))}
                    />
                    <p className="text-xs text-muted-foreground">同一浏览器前后 30 分钟的访问</p>
                    {context.rows.map((v) => (
                      <div
                        key={v.id}
                        className={
                          "flex gap-2 rounded px-1 py-1.5 " +
                          (v.id === context.anchor ? "bg-blue-100 text-blue-950" : "")
                        }
                      >
                        {check(v)}
                        <div className="min-w-0 flex-1">
                          <time className="text-xs">{time(v.at)}</time>
                          <button
                            className="block w-full truncate text-left"
                            title={v.url}
                            disabled={!client}
                            onClick={() => void open([v])}
                          >
                            {v.title || v.url}
                          </button>
                        </div>
                      </div>
                    ))}
                    {context.more && (
                      <button
                        className={link}
                        onClick={() => void inspect(context.anchor, context.rows.length + 20)}
                      >
                        显示更多记录
                      </button>
                    )}
                    <button
                      className={link}
                      onClick={() => jump(context.rows.find((v) => v.id === context.anchor)!)}
                    >
                      在时间轴中定位
                    </button>
                  </>
                )}
              </SidePanel>
            )}
          </div>
        </>
      )}
    </section>
  )
}
