import { useEffect, useState, type ReactNode } from "react"
import { backendRequest } from "../api/client"
import { Button, Notice, FilterChip, Skeleton, EmptyState } from "../components"
import { Search } from "lucide-react"
import { Disclosure, SegmentedControl, SelectMenu, ShareBar, Switch } from "../components/controls"
import type { Filter, Settings } from "./historyData"

type Metric = "duration" | "count"
type Counts = Record<Metric, number>
type Values = Counts & { covered: boolean }
type Summary = Values & { websites: number; fresh: number; complete: boolean }
type Host = Counts & { domain: string }
type Site = Host & { category: string; children: Host[] }
type Stats = Pick<Settings, "activity" | "missing" | "firstActivity"> & {
  current: Summary
  previous: Summary | null
  points: (Values & { start: number; end: number; websites: number })[]
  heat: Values[]
  unit: string
  labels: string[]
  categories: Record<string, Counts>
  merge: boolean
  sites: Site[]
  total: number
}

const metrics = { count: "访问次数", duration: "活跃时长", websites: "访问网站", fresh: "新访问网站" }
const week = "一二三四五六日"
const value = (n: number, key: string) => {
  if (key !== "duration") return n.toLocaleString()
  if (n < 60000) return Math.floor(n / 1000) + " 秒"
  return (n >= 3600000 ? Math.floor(n / 3600000) + " 小时 " : "") + (Math.floor(n / 60000) % 60) + " 分"
}

export function HistoryStats({
  filter,
  revision,
  drill,
  icon,
}: {
  filter: Filter
  revision: number
  drill: (patch: Partial<Filter>) => void
  icon: (host: string) => ReactNode
}) {
  const [data, setData] = useState<Stats>()
  const [sort, setSort] = useState<Metric>("count")
  const [trend, setTrend] = useState<Metric | "websites">("count")
  const [heat, setHeat] = useState<Metric>("count")
  const [merge, setMerge] = useState<boolean>()
  const [category, setCategory] = useState("")
  const [offset, setOffset] = useState(0)
  const [change, setChange] = useState(0)
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    let active = true
    setLoading(true)
    setError("")
    void backendRequest<Stats>("POST", offset ? "/history/stats/sites" : "/history/stats", {
      ...filter,
      sort,
      merge,
      category,
      offset,
    })
      .then((result) => {
        if (!active) return
        setData((old) =>
          offset && old ? { ...result, sites: old.sites.slice(0, offset).concat(result.sites) } : result,
        )
      })
      .catch((e) => {
        if (active) setError(String(e))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [filter, revision, sort, merge, category, offset, change])

  async function assign(domain: string, name: string) {
    try {
      await backendRequest("PUT", "/history/categories", { domain, name })
      setOffset(0)
      setChange((v) => v + 1)
    } catch (e) {
      setError(String(e))
    }
  }
  if (error)
    return (
      <Notice tone="warning">
        {error} <button onClick={() => setChange((v) => v + 1)}>重试</button>
      </Notice>
    )
  if (!data) return <Skeleton rows={5} label="正在读取统计" />
  const { current, previous, points } = data
  const peak = Math.max(1, ...points.map((p) => p[trend]))
  const maxHeat = Math.max(1, ...data.heat.map((p) => p[heat]))
  const label = (t: number) =>
    new Date(t).toLocaleString(
      "zh-CN",
      data.unit === "hour"
        ? { hour: "2-digit", minute: "2-digit" }
        : data.unit === "month"
          ? { year: "numeric", month: "short" }
          : { month: "numeric", day: "numeric" },
    )
  const share = (n: number) => (current[sort] ? (n / current[sort]) * 100 : 0)
  const metricOptions = [
    { value: "count", label: "访问次数" },
    { value: "duration", label: "活跃时长" },
  ] as const
  const categories = data.labels.map((name) => ({ value: name, label: name }))
  function hostRow(host: Host, merged: boolean) {
    return (
      <button
        className="tk-site-metrics"
        title={"查看 " + host.domain + " 的访问记录"}
        onClick={() => drill({ domain: host.domain, merged })}
      >
        <span className="flex min-w-0 items-center gap-2">
          {icon(host.domain)}
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium">{host.domain}</span>
            <ShareBar percent={share(host[sort])} />
          </span>
        </span>
        <span className="tk-site-numbers">
          <span>{value(host.count, "count")} 次</span>
          <span>{current.covered ? value(host.duration, "duration") : "尚未采集"}</span>
          <span>{sort === "duration" && !current.covered ? "—" : share(host[sort]).toFixed(1) + "%"}</span>
        </span>
      </button>
    )
  }
  return (
    <div className="space-y-5 py-4" aria-busy={loading}>
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {(Object.keys(metrics) as (keyof typeof metrics)[]).map((key) => {
          const timed = key === "duration"
          const delta =
            previous?.[key] && (!timed || (current.complete && previous.complete))
              ? Math.round((current[key] / previous[key] - 1) * 100)
              : null
          return (
            <div key={key} title={key === "fresh" ? "按本机现存记录中首次访问时间计算" : undefined}>
              <p className="text-slate-500">{metrics[key]}</p>
              <strong className="text-xl tabular-nums">
                {timed && !current.covered ? "尚未采集" : value(current[key], key)}
              </strong>
              {delta !== null && (
                <small className="ml-2 text-slate-500">
                  较上期 {delta > 0 ? "+" : ""}
                  {delta}%
                </small>
              )}
            </div>
          )
        })}
      </div>
      <p className="text-xs text-slate-500">
        {!data.activity.enabled && "时长采集已暂停。"}
        {data.firstActivity
          ? "时长自 " + new Date(data.firstActivity).toLocaleDateString() + " 起记录。"
          : "等待新版扩展采集时长。"}
        {!current.complete && "所选时段覆盖不完整，仅统计已采集时长。"}
        {data.missing.length > 0 && data.missing.join("、") + " 缺少空闲检测权限，请检查扩展授权。"}
      </p>
      <section className="border-t pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">浏览趋势</h2>
          <SegmentedControl
            label="趋势指标"
            value={trend}
            onChange={setTrend}
            options={[...metricOptions, { value: "websites", label: "访问网站" }]}
          />
        </div>
        <div className="mt-3 flex h-40 gap-1 overflow-x-auto px-4">
          {points.map((p, i) => {
            const missing = trend === "duration" && !p.covered
            const title = label(p.start) + " · " + (missing ? "尚未采集" : value(p[trend], trend))
            return (
              <button
                key={p.start}
                title={title}
                aria-label={title}
                className="flex min-w-[14px] flex-1 flex-col items-center justify-end gap-1 rounded hover:bg-sky-50"
                onClick={() =>
                  drill({ start: new Date(p.start).toISOString(), end: new Date(p.end).toISOString() })
                }
              >
                <span
                  className={"w-3/4 max-w-14 rounded-t-sm " + (missing ? "bg-slate-200" : "bg-[#176eb1]")}
                  style={{ height: Math.max(2, (p[trend] / peak) * 115) }}
                />
                <span className="tk-trend-label h-5 whitespace-nowrap text-xs text-slate-500">
                  <span>{i % Math.ceil(points.length / 7) === 0 ? label(p.start) : ""}</span>
                  <span>{i % Math.ceil(points.length / 4) === 0 ? label(p.start) : ""}</span>
                </span>
              </button>
            )
          })}
        </div>
      </section>
      <section className="border-t pt-4">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="mr-auto font-semibold">网站排行</h2>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              const domain = String(new FormData(e.currentTarget).get("host")).trim().toLowerCase()
              if (domain) drill({ domain, merged: false })
            }}
            className="flex h-[34px] min-w-0 items-center rounded-lg border border-slate-200 bg-white pl-3 focus-within:border-sky-600"
          >
            <input
              className="w-32 bg-transparent text-sm"
              name="host"
              aria-label="查询域名"
              placeholder="查找域名"
            />
            <button
              type="submit"
              className="grid h-8 w-8 place-items-center rounded-md text-slate-500 hover:bg-sky-50 hover:text-sky-700"
              aria-label="查看域名记录"
            >
              <Search size={16} />
            </button>
          </form>
          <Switch
            label="合并子域名"
            checked={merge ?? data.merge}
            onChange={(v) => {
              setOffset(0)
              setMerge(v)
            }}
          />
          <SegmentedControl
            value={sort}
            label="排行指标"
            options={metricOptions}
            onChange={(v) => {
              setOffset(0)
              setSort(v)
            }}
          />
        </div>
        <div className="tk-ranking">
          <div className="tk-site-list">
            {category && (
              <FilterChip
                label={category}
                onRemove={() => {
                  setCategory("")
                  setOffset(0)
                }}
              />
            )}
            {!data.sites.length && <EmptyState title="没有匹配的网站" />}
            {!!data.sites.length && (
              <div className="tk-site-main tk-site-heading">
                <div className="tk-site-metrics">
                  <span>网站</span>
                  <span className="tk-site-numbers">
                    <span>访问次数</span>
                    <span>活跃时长</span>
                    <span>占比</span>
                  </span>
                </div>
                <span className="w-28 pl-2">分类</span>
              </div>
            )}
            {data.sites.map((s) => (
              <div key={s.domain} className="tk-site-row">
                <div className="tk-site-main">
                  {hostRow(s, data.merge)}
                  <SelectMenu
                    compact
                    label={s.domain + " 分类"}
                    searchLabel="搜索分类"
                    value={s.category}
                    reset={{ value: "", label: "恢复自动分类" }}
                    options={categories}
                    onChange={(name) => void assign(s.domain, name)}
                  />
                </div>
                {data.merge && (s.children.length > 1 || s.children[0]?.domain !== s.domain) && (
                  <Disclosure className="ml-6 text-xs" title={"子域名 · " + s.children.length}>
                    <div className="border-l border-slate-200 pl-3">
                      {s.children.map((c) => (
                        <div key={c.domain}>{hostRow(c, false)}</div>
                      ))}
                    </div>
                  </Disclosure>
                )}
              </div>
            ))}
            {data.sites.length < data.total && (
              <Button
                className="mt-3"
                disabled={loading}
                variant="secondary"
                onClick={() => setOffset(data.sites.length)}
              >
                加载更多
              </Button>
            )}
          </div>
          <div className="min-w-0">
            <h3 className="mb-2 flex h-8 items-center font-medium">网站分类</h3>
            {Object.entries(data.categories)
              .sort((a, b) => b[1][sort] - a[1][sort])
              .map(([name, c]) => (
                <button
                  key={name}
                  className="block w-full rounded-lg px-2 py-2.5 text-left hover:bg-sky-50 aria-pressed:bg-sky-50 aria-pressed:text-sky-800"
                  aria-pressed={category === name}
                  onClick={() => {
                    setOffset(0)
                    setCategory(category === name ? "" : name)
                  }}
                >
                  <span className="flex flex-wrap items-center justify-between gap-1">
                    <span className="min-w-0 truncate" title={name}>
                      {name}
                    </span>
                    <span className="text-xs tabular-nums text-slate-600">
                      {sort === "duration" && !current.covered
                        ? "尚未采集"
                        : value(c[sort], sort) + " · " + share(c[sort]).toFixed(1) + "%"}
                    </span>
                  </span>
                  <ShareBar percent={share(c[sort])} />
                </button>
              ))}
          </div>
        </div>
      </section>
      <section className="border-t pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">浏览活跃时间</h2>
          <SegmentedControl label="热力图指标" value={heat} options={metricOptions} onChange={setHeat} />
        </div>
        <div className="mt-3 overflow-x-auto">
          <div
            className="grid min-w-[540px] gap-1 text-xs text-slate-500"
            style={{ gridTemplateColumns: "38px repeat(24,1fr)" }}
          >
            <span />
            {Array.from({ length: 24 }, (_, i) => (
              <span className="text-center" key={i}>
                {i % 3 === 0 ? i : ""}
              </span>
            ))}
            {[...week].map((day, i) => (
              <div key={day} className="contents">
                <span>周{day}</span>
                {data.heat.slice(i * 24, i * 24 + 24).map((cell, h) => {
                  const missing = heat === "duration" && !cell.covered
                  const title =
                    "周" + day + " " + h + ":00 · " + (missing ? "尚未采集" : value(cell[heat], heat))
                  return (
                    <button
                      key={h}
                      title={title}
                      aria-label={title}
                      className="h-6 rounded-sm hover:ring-1 hover:ring-sky-700"
                      style={{
                        backgroundColor: missing
                          ? "#e2e8f0"
                          : ["#f0f8ff", "#cce6fb", "#89c3f3", "#4298d7", "#176eb1"][
                              Math.ceil((cell[heat] / maxHeat) * 4)
                            ],
                      }}
                      onClick={() => drill({ cell: i * 24 + h })}
                    />
                  )
                })}
              </div>
            ))}
          </div>
        </div>
        <p className="mt-2 text-right text-xs text-slate-500">
          蓝色越深，{heat === "duration" ? "活跃时间越长。灰色表示尚未采集" : "访问次数越多"}
        </p>
      </section>
    </div>
  )
}
