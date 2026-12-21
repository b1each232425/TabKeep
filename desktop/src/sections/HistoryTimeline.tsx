import { useEffect, useMemo, useState } from "react"
import { Clock, Copy, Globe, Ellipsis, History, RefreshCw, Settings2, Trash2 } from "lucide-react"
import {
  DateRangePicker,
  BulkActionBar,
  FilterBar,
  Disclosure,
  DropdownMenu,
  EmptyState,
  FilterChip,
  SearchBox,
  SegmentedControl,
  SelectMenu,
  Skeleton,
  Switch,
  Toast,
} from "../components"
import { HistoryStats } from "./HistoryStats"
import { HistoryRecall } from "./HistoryRecall"
import { HistorySessions } from "./HistorySessions"
import { backendRequest } from "../api/client"
import { listTabGroupArchives } from "../api/tabGroups"
import type { TabData, TabGroupArchiveTab } from "../types"
import { Button, ConfirmDialog, Notice, TooltipButton, TooltipScope } from "../components/primitives"
import {
  day,
  exportHistory,
  query,
  timeline,
  type Filter,
  type Page,
  type Settings,
  type Visit,
} from "./historyData"

type Client = { id: string; browser: string }
type HistorySubtab = "timeline" | "sites" | "recall" | "sessions"
const initial: Filter = {
  tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
  q: "",
  domain: "",
  browser: "",
  url: "",
}
const field = "min-w-0 rounded-md border border-border bg-background px-2 py-1.5 text-sm"
const browser = (b: string) => (b === "edge" ? "Edge" : b === "chrome" ? "Chrome" : "未知")
const clock = (v: Visit) => new Date(v.at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e))

function SiteIcon({ src }: { src?: string }) {
  const [failed, setFailed] = useState<string>()
  if (!src || failed === src) return <Globe size={16} aria-hidden className="shrink-0 text-slate-400" />
  return (
    <img
      src={src}
      alt=""
      loading="lazy"
      referrerPolicy="no-referrer"
      className="h-4 w-4 shrink-0 object-contain"
      onError={() => setFailed(src)}
    />
  )
}

async function collectedIcons() {
  const [current, archived] = await Promise.allSettled([
    backendRequest<TabData[]>("GET", "/tabs"),
    listTabGroupArchives(),
  ])
  const pages = new Map<string, string>()
  const domains = new Map<string, string>()
  const add = ({ url, favIconUrl }: Pick<TabGroupArchiveTab, "url" | "favIconUrl">) => {
    if (!favIconUrl || !/^(https:\/\/|data:image\/)/i.test(favIconUrl)) return
    try {
      const domain = new URL(url).hostname.replace(/\.$/, "")
      if (!domain) return
      if (!pages.has(url)) pages.set(url, favIconUrl)
      if (!domains.has(domain)) domains.set(domain, favIconUrl)
    } catch {
      // 跳过无法解析的网址。
    }
  }
  if (current.status === "fulfilled") current.value.forEach(add)
  if (archived.status === "fulfilled") archived.value.items.forEach((group) => group.tabs.forEach(add))
  return { pages, domains }
}

export function HistoryTimeline() {
  const [icons, setIcons] = useState<Awaited<ReturnType<typeof collectedIcons>>>()
  const [filter, setFilter] = useState(initial)
  const [subtab, setSubtab] = useState<HistorySubtab>("timeline")

  const [anchor, setAnchor] = useState<number>()
  const [search, setSearch] = useState("")
  const [page, setPage] = useState<Page>()
  const [revision, reload] = useState(0)
  const [clients, setClients] = useState<Client[]>([])
  const [client, setClient] = useState("")
  const [compact, setCompact] = useState(true)
  const [selected, setSelected] = useState(new Set<number>())
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [removeInterest, setRemoveInterest] = useState(false)
  const [settings, setSettings] = useState<Settings>()
  const [blocked, setBlocked] = useState("")
  const [group, setGroup] = useState<string>()
  const [confirm, setConfirm] = useState<{ label: string; action: () => Promise<void> }>()
  const rows = page?.rows ?? []
  const dates = useMemo(() => timeline(page?.rows ?? [], compact), [page, compact])
  const chosen = rows.filter((v) => selected.has(v.id))
  const update = (patch: Partial<Filter>) => setFilter((old) => ({ ...old, ...patch }))
  const refresh = () => reload((n) => n + 1)
  useEffect(() => {
    let active = true
    void collectedIcons().then((value) => {
      if (active) setIcons(value)
    })
    return () => {
      active = false
    }
  }, [revision])
  useEffect(() => {
    let active = true
    if (subtab !== "timeline") return
    setLoading(true)
    setPage(undefined)
    setSelected(new Set())
    setGroup(undefined)
    setError("")
    void query(filter)
      .then((p) => {
        if (active) setPage(p)
      })
      .catch((e) => {
        if (active) setError(messageOf(e))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [filter, revision, subtab])
  useEffect(() => {
    let active = true
    void backendRequest<Client[]>("GET", "/tab-groups/clients")
      .then((list) => {
        if (!active) return
        setClients(list)
        setClient((id) => (list.some((c) => c.id === id) ? id : list[0]?.id || ""))
      })
      .catch(() => {
        if (active) {
          setClients([])
          setClient("")
        }
      })
    return () => {
      active = false
    }
  }, [revision])
  const run = async (task: () => Promise<void>) => {
    setBusy(true)
    setError("")
    setNotice("")
    try {
      await task()
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setBusy(false)
    }
  }

  const check = (items: Visit[]) => {
    const all = items.every((v) => selected.has(v.id))
    const next = new Set(selected)
    items.forEach((v) => (all ? next.delete(v.id) : next.add(v.id)))
    setSelected(next)
  }
  const restore = async (items: Pick<Visit, "title" | "url">[], name?: string) => {
    const result = await backendRequest<{ error?: string; message: string }>(
      "POST",
      "/tab-groups/tools/" + encodeURIComponent(client),
      {
        action: "history-open",
        titles: Object.fromEntries(items.map(v => [v.url,v.title])),
        urls: [...new Set(items.map((v) => v.url))],
        group: !!name,
        groupName: name,
      },
    )
    if (result.error) throw new Error(result.error)
    return result.message
  }
  const open = (items: Pick<Visit, "title" | "url">[], name?: string) =>
    run(async () => {
      setNotice(await restore(items, name))
      setGroup(undefined)
    })
  const later = (items: Visit[]) =>
    run(async () => {
      const unique = new Map(items.map((v) => [v.url, { title: v.title, url: v.url, source: "manual" }]))
      await backendRequest("POST", "/read-later", [...unique.values()])
      setNotice("已加入稍后再看 " + unique.size + " 个网页")
    })
  const remove = (items?: Visit[]) =>
    setConfirm({
      label:
        "从 TabKeep 浏览存档删除" +
        (items ? "所选 " + items.length : "当前筛选范围内全部 " + page?.total) +
        " 条记录？浏览器自身的历史会保留。" + (removeInterest ? "同时删除对应的资讯兴趣记录并清除派生画像。" : "资讯兴趣记录会保留。"),
      action: async () => {
        const result = await backendRequest<{ removed: number }>("POST", "/history/delete", {
          ...filter,
          snapshot: page?.snapshot,
          removeInterest,
          matching: !items,
          ids: items?.map((v) => v.id),
        })
        setSettings(undefined)
        setNotice("已删除 " + result.removed + " 条记录")
        refresh()
      },
    })
  const showSettings = () =>
    run(async () => {
      if (settings) {
        setSettings(undefined)
        return
      }
      const s = await backendRequest<Settings>("GET", "/history/settings")
      setSettings(s)
      setBlocked(s.blocked.join("\n"))
    })
  const saveSettings = async () => {
    await backendRequest("POST", "/history/settings", {
      history: settings?.history,
      days: settings?.days,
      activity: settings?.activity,
      blocked: blocked.split(/[\s,，]+/).filter(Boolean),
    })
    setSettings(undefined)
    setNotice("设置已保存")
    refresh()
  }
  const line = (items: Visit[]) => {
    const v = items[0]
    return (
      <div key={v.id} className={"tk-visit" + (anchor === v.id ? " bg-blue-100" : "")}>
        <input
          type="checkbox"
          aria-label={"选择 " + v.title}
          checked={items.every((i) => selected.has(i.id))}
          onChange={() => check(items)}
        />
        <time title={new Date(v.at).toLocaleString()} className="text-xs tabular-nums text-muted-foreground">
          {clock(v)}
        </time>
        <SiteIcon src={icons?.pages.get(v.url) ?? icons?.domains.get(v.domain)} />
        <div className={compact ? "tk-visit-text compact" : "tk-visit-text"}>
          <button
            className="block w-full truncate text-left font-medium text-slate-900 enabled:hover:text-blue-700"
            title={v.url}
            disabled={!client}
            onClick={() => void open([v])}
          >
            {v.title || v.url}
          </button>
          <div className="truncate text-xs text-muted-foreground">
            {v.domain} · {browser(v.browser)}
            {items.length > 1 ? " · " + items.length + " 次访问" : ""}
          </div>
        </div>
        <div className="tk-visit-actions">
          <TooltipButton className="tk-icon-button-quiet" label="稍后再看" onClick={() => void later([v])}>
            <Clock size={15} />
          </TooltipButton>
          <TooltipButton
            className="tk-icon-button-quiet"
            label="复制链接"
            onClick={() =>
              void run(async () => {
                await navigator.clipboard.writeText(v.url)
                setNotice("链接已复制")
              })
            }
          >
            <Copy size={15} />
          </TooltipButton>
          <TooltipButton
            className="tk-icon-button-quiet"
            label="查看此网页全部访问记录"
            onClick={() => {
              setSearch("")

              setFilter({ ...initial, url: v.url })
              setCompact(false)
            }}
          >
            <History size={15} />
          </TooltipButton>
          <TooltipButton className="tk-icon-button-quiet" label="删除记录" onClick={() => remove(items)}>
            <Trash2 size={15} />
          </TooltipButton>
        </div>
      </div>
    )
  }
  const sourcePicker = (
    <SelectMenu
      label="来源浏览器"
      value={filter.browser}
      onChange={(browser) => update({ browser })}
      options={[
        { value: "", label: "全部浏览器" },
        { value: "chrome", label: "Chrome" },
        { value: "edge", label: "Edge" },
        { value: "unknown", label: "未知" },
      ]}
    />
  )
  return (
    <TooltipScope>
      <div className="space-y-3 text-sm">
        <fieldset disabled={busy} className="min-w-0 space-y-3">
          <header className="space-y-2">
            <h1 className="sr-only">浏览记录</h1>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-3">
                <SegmentedControl<HistorySubtab>
                  label="浏览记录视图"
                  value={subtab}
                  options={[
                    { value: "timeline", label: "浏览时间轴" },
                    { value: "recall", label: "智能回溯" },
                    { value: "sessions", label: "浏览会话" },
                    { value: "sites", label: "浏览统计" },
                  ]}
                  onChange={(value) => {
                    if (value === "sites") update({ url: "", domain: "", merged: false, cell: undefined })
                    setSubtab(value)
                  }}
                />
                {subtab === "timeline" && page && page.total > 0 && (
                  <span className="whitespace-nowrap text-xs tabular-nums text-slate-500">
                    共 {page.total.toLocaleString()} 条
                  </span>
                )}
              </div>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                {(subtab === "recall" || subtab === "sessions") && sourcePicker}
                {subtab === "timeline" && (
                  <SelectMenu
                    label="视图"
                    value={compact ? "compact" : "full"}
                    onChange={(v) => setCompact(v === "compact")}
                    options={[
                      { value: "compact", label: "精简视图" },
                      { value: "full", label: "完整视图" },
                    ]}
                  />
                )}
                {(subtab === "timeline" || subtab === "sessions") &&
                  (client ? (
                    <SelectMenu
                      label="打开到"
                      value={client}
                      onChange={setClient}
                      options={clients.map((c, i) => ({
                        value: c.id,
                        label: "打开到 " + browser(c.browser) + (clients.length > 1 ? " " + (i + 1) : ""),
                      }))}
                    />
                  ) : (
                    <span className="text-xs text-slate-500">连接扩展后刷新即可打开网页</span>
                  ))}
                <div className="flex items-center gap-2">
                  <TooltipButton label="刷新浏览记录" onClick={refresh}>
                    <RefreshCw size={17} />
                  </TooltipButton>
                  <TooltipButton label="存档设置" onClick={() => void showSettings()}>
                    <Settings2 size={17} />
                  </TooltipButton>
                  {subtab === "timeline" && page && page.total > 0 && (
                    <DropdownMenu
                      label="更多操作"
                      items={[
                        ...(["csv", "json"] as const).map((fmt) => ({
                          label: "导出 " + fmt.toUpperCase(),
                          onSelect: () =>
                            void run(async () => {
                              if (await exportHistory(filter, page.snapshot, fmt)) setNotice("导出完成")
                            }),
                        })),
                        {
                          label: "删除筛选结果",
                          icon: <Trash2 size={15} />,
                          danger: true,
                          onSelect: () => remove(),
                        },
                      ]}
                    >
                      <Ellipsis size={18} />
                    </DropdownMenu>
                  )}
                </div>
              </div>
            </div>
            {subtab !== "recall" && subtab !== "sessions" && (
              <FilterBar
                label="浏览记录筛选"
                filters={
                  <>
                    {sourcePicker}
                    <DateRangePicker
                      value={filter}
                      onChange={(next) => {
                        setAnchor(undefined)
                        update(next)
                      }}
                    />
                    <Button
                      variant="ghost"
                      type="button"
                      onClick={() => {
                        setAnchor(undefined)
                        setFilter({ ...initial })
                        setSearch("")
                      }}
                    >
                      清除筛选
                    </Button>
                  </>
                }
              >
                <form
                  onSubmit={(e) => {
                    e.preventDefault()
                    update({ q: search.trim(), url: "" })
                  }}
                >
                  <SearchBox
                    label="搜索浏览记录"
                    placeholder="搜索标题、网址或域名"
                    value={search}
                    onChange={(text) => {
                      setSearch(text)
                      if (!text) update({ q: "" })
                    }}
                  />
                  <Button variant="secondary" type="submit">
                    搜索
                  </Button>
                </form>
              </FilterBar>
            )}
          </header>
          {settings && (
            <section className="space-y-3 rounded-lg border border-border bg-background p-4">
              <h2 className="font-semibold">存档设置</h2>
              <div className="flex items-center gap-2">
                浏览记录同步
                <SelectMenu label="浏览记录同步" value={settings.history}
                  onChange={(history) => setSettings({ ...settings, history })}
                  options={[
                    { value: "off", label: "关闭" },
                    { value: "now", label: "从现在开始" },
                    { value: "90days", label: "导入近 90 天并继续同步" },
                  ]} />
              </div>
              <p className="text-xs text-muted-foreground">同步所有已授权扩展的网页标题、地址和访问时间，用于本机搜索和资讯推荐。开启后请在浏览器扩展中允许读取历史。暂停会保留已有数据。</p>
              <Switch label="删除存档时同时删除对应的资讯兴趣记录（本次会话）" checked={removeInterest} onChange={setRemoveInterest} />
              <p>
                {settings.count} 条访问记录 · 数据约 {(settings.size / 1048576).toFixed(2)} MB（不含索引）
                {settings.first && " · 最早 " + day(new Date(settings.first))}
              </p>
              <div className="flex items-center gap-2">
                保留期限
                <SelectMenu
                  label="保留期限"
                  value={settings.days}
                  onChange={(days) => setSettings({ ...settings, days })}
                  options={[
                    { value: 0, label: "永久保存" },
                    { value: 90, label: "90 天" },
                    { value: 180, label: "180 天" },
                    { value: 365, label: "1 年" },
                    { value: 1095, label: "3 年" },
                  ]}
                />
              </div>
              <p>清除浏览器历史后，TabKeep 仍会保留本地存档。</p>
              <label className="block">
                不再记录这些域名及其子域名
                <textarea
                  className={field + " mt-1 block w-full"}
                  placeholder="每行一个域名，如 example.com"
                  value={blocked}
                  onChange={(e) => setBlocked(e.target.value)}
                />
              </label>
              {settings.activity && (
                <div className="flex flex-wrap items-center gap-4 border-t pt-3">
                  {(
                    [
                      ["enabled", "记录前台活跃时长"],
                      ["media", "前台媒体播放计入时长"],
                      ["merge", "默认合并子域名"],
                    ] as const
                  ).map(([key, text]) => (
                    <Switch
                      key={key}
                      label={text}
                      checked={settings.activity[key]}
                      onChange={(v) =>
                        setSettings({ ...settings, activity: { ...settings.activity, [key]: v } })
                      }
                    />
                  ))}
                  <div className="flex items-center gap-2">
                    空闲暂停
                    <SelectMenu
                      label="空闲暂停"
                      value={settings.activity.idle}
                      onChange={(idle) =>
                        setSettings({ ...settings, activity: { ...settings.activity, idle } })
                      }
                      options={[1, 5, 10, 15].map((n) => ({ value: n, label: n + " 分钟" }))}
                    />
                  </div>
                  <span>
                    {settings.firstActivity
                      ? "开始记录于 " + new Date(settings.firstActivity).toLocaleDateString()
                      : "尚未采集时长"}
                  </span>
                  <button
                    className="text-red-600"
                    onClick={() =>
                      setConfirm({
                        label: "清空所有活跃时长？浏览记录会保留。",
                        action: async () => {
                          await backendRequest("DELETE", "/history/activity")
                          setSettings(undefined)
                          setNotice("已清空时长记录")
                          refresh()
                        },
                      })
                    }
                  >
                    清空活跃时长
                  </button>
                </div>
              )}
              <Button
                onClick={() =>
                  settings.days
                    ? setConfirm({ label: "保存后会立即删除超过保留期限的存档记录。", action: saveSettings })
                    : void run(saveSettings)
                }
              >
                保存设置
              </Button>
            </section>
          )}
          {error && <Notice tone="warning">{error}</Notice>}
          <Toast message={notice} onClose={() => setNotice("")} />
          {subtab === "sessions" ? (
            <HistorySessions
              key={revision + filter.browser}
              browser={filter.browser}
              client={client}
              restore={restore}
            />
          ) : subtab === "recall" ? (
            <HistoryRecall
              key={revision}
              browser={filter.browser}
              clients={clients}
              client={client}
              setClient={setClient}
              open={open}
              restore={restore}
              later={later}
              jump={(v) => {
                setCompact(false)
                setSearch("")

                setAnchor(v.id)
                setFilter({ ...initial, end: new Date(Date.parse(v.at) + 1).toISOString() })
                setSubtab("timeline")
              }}
            />
          ) : (
            <div>
              <div className="min-w-0 pb-4">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  {filter.cell !== undefined && (
                    <FilterChip
                      label={
                        "周" +
                        "一二三四五六日"[Math.floor(filter.cell / 24)] +
                        " " +
                        (filter.cell % 24) +
                        ":00"
                      }
                      onRemove={() => update({ cell: undefined })}
                    />
                  )}
                  {subtab === "timeline" && filter.domain && (
                    <FilterChip label={filter.domain} onRemove={() => update({ domain: "" })} />
                  )}
                  {filter.url && <FilterChip label={filter.url} onRemove={() => update({ url: "" })} />}
                </div>
                {subtab === "timeline" ? (
                  <>
                    <BulkActionBar
                      count={chosen.length}
                      onClear={() => {
                        setSelected(new Set())
                        setGroup(undefined)
                      }}
                    >
                      <Button disabled={!client} onClick={() => void open(chosen)}>
                        打开所选
                      </Button>
                      <Button variant="secondary" disabled={!client} onClick={() => setGroup("浏览记录")}>
                        打开并分组
                      </Button>
                      <Button variant="secondary" onClick={() => void later(chosen)}>
                        稍后再看
                      </Button>
                      <button className="text-red-600" onClick={() => remove(chosen)}>
                        删除
                      </button>
                      {group !== undefined && (
                        <>
                          <input
                            className={field}
                            aria-label="分组名称"
                            value={group}
                            onChange={(e) => setGroup(e.target.value)}
                          />
                          <Button
                            disabled={!client || !group.trim()}
                            onClick={() => void open(chosen, group)}
                          >
                            确认打开
                          </Button>
                          <button onClick={() => setGroup(undefined)}>取消</button>
                        </>
                      )}
                    </BulkActionBar>
                    {loading ? (
                      <Skeleton label="正在读取记录" />
                    ) : (
                      page?.total === 0 && (
                        <EmptyState title="没有匹配的访问记录" description="试试其他日期或关键词。" />
                      )
                    )}
                    {dates.map(([date, groups]) => {
                      const items = groups.flat(2)
                      return (
                        <section key={date} className="tk-history-day">
                          <h2 className="tk-history-date">
                            <input
                              type="checkbox"
                              title="选择当天已加载的记录"
                              checked={items.every((v) => selected.has(v.id))}
                              onChange={() => check(items)}
                            />
                            {date === day(new Date()) ? "今天 · " : ""}
                            {date}
                            <span className="text-xs font-normal text-muted-foreground">
                              已加载 {items.length} 次访问
                            </span>
                          </h2>
                          <div className="min-w-0">
                            {groups.map((g) => {
                              const visits = g.flat()
                              const first = visits[0]
                              if (new Set(g.map((x) => x[0].url)).size < 3) return g.map(line)
                              return (
                                <Disclosure
                                  key={first.id}
                                  className="border-b border-border py-2"
                                  title={
                                    <span className="break-all">
                                      {first.domain} · {clock(visits.reduce((a, b) => (a.at < b.at ? a : b)))}{" "}
                                      – {clock(first)} · {visits.length} 次访问
                                    </span>
                                  }
                                >
                                  <button className="py-1 text-blue-600" onClick={() => check(visits)}>
                                    {visits.every((v) => selected.has(v.id)) ? "取消选择" : "选择这段记录"}
                                  </button>
                                  {g.map(line)}
                                </Disclosure>
                              )
                            })}
                          </div>
                        </section>
                      )
                    })}
                    {page?.more && (
                      <Button
                        variant="secondary"
                        onClick={() =>
                          void run(async () => {
                            const next = await query(filter, page.snapshot, rows[rows.length - 1])
                            setPage({ ...page, rows: [...rows, ...next.rows], more: next.more })
                          })
                        }
                      >
                        加载更多
                      </Button>
                    )}
                  </>
                ) : (
                  <HistoryStats
                    openPage={client ? page => void open([page]) : undefined}
                    key={JSON.stringify([filter, revision])}
                    filter={filter}
                    revision={revision}
                    icon={(host) => (
                      <SiteIcon src={icons?.domains.get(host) ?? icons?.domains.get("www." + host)} />
                    )}
                    drill={(patch) => {
                      update(patch)
                      setSubtab("timeline")
                    }}
                  />
                )}
              </div>
            </div>
          )}
        </fieldset>
        <ConfirmDialog
          open={!!confirm}
          title="确认删除记录？"
          description={confirm?.label}
          busy={busy}
          onCancel={() => setConfirm(undefined)}
          onConfirm={() => {
            if (confirm) void run(confirm.action)
            setConfirm(undefined)
          }}
        />
      </div>
    </TooltipScope>
  )
}
