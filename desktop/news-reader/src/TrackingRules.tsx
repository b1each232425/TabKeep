import { useEffect, useId, useState } from "react"
import { SlidersHorizontal } from "lucide-react"
import type { NewsSource } from "../../src/types"
import { NewsApiError, request } from "./api"
import { ReaderDialog } from "./ReaderDialog"
import { isTracked } from "./tracking"
import "./trackingRules.css"

type Rules = {
  githubMode: "default" | "releases" | "daily"
  hidePrereleases: boolean
  mergeCommits: boolean
  skipReadme: boolean
  version: string
  baseModel: string
  targetCents: number | null
  alertOnDrop: boolean
}
type Price = { at: string; cents: number }
type Details = { options: Rules; prices: Price[]; baseModels: string[]; versions: string[] }
type Props = { source: NewsSource; onSaved: () => void }
const yuan = (cents: number) => "¥" + (cents / 100).toFixed(2)
const dateTime = (at: string) => new Date(at).toLocaleString("zh-CN", { hour12: false })

function SteamPrices({ prices }: { prices: Price[] }) {
  if (!prices.length) return <p>订阅后尚未记录到国区报价。</p>
  const last = prices[prices.length - 1]
  const min = Math.min(...prices.map(point => point.cents))
  const max = Math.max(...prices.map(point => point.cents))
  const start = Date.parse(prices[0].at)
  const duration = Date.parse(last.at) - start
  const points = prices.map(({ at, cents }, index) => ({
    x: 8 + 444 * (duration ? (Date.parse(at) - start) / duration : index / prices.length),
    y: max === min ? 48 : 86 - 76 * (cents - min) / (max - min),
  }))
  return <section className="tracking-prices">
    <strong>最近报价 {yuan(last.cents)}</strong>
    <span>订阅以来最低 {yuan(min)}</span>
    {prices.length > 1 ? <>
      <svg viewBox="0 0 460 98" role="img" aria-label="订阅以来的国区价格变化，详情见价格记录">
        <path d={"M8 86 H452 M8 10 H452"} stroke="#d4e5f1" />
        <path d={points.map(({ x, y }, i) => (i ? "H" + x + " V" : "M" + x + " ") + y).join(" ")}
          stroke="currentColor" fill="none" strokeWidth="2"/>
        {points.map(({ x, y }, i) => <circle key={i} cx={x} cy={y} r={3} fill="currentColor">
          <title>{dateTime(prices[i].at)} · {yuan(prices[i].cents)}</title>
        </circle>)}
      </svg>
      <div className="tracking-price-dates"><span>{prices[0].at.slice(0, 10)}</span><span>{last.at.slice(0, 10)}</span></div>
    </> : <p>目前只有一次报价，价格变动后显示曲线。</p>}
    <details>
      <summary>价格记录（{prices.length}）</summary>
      {[...prices].reverse().map(({ at, cents }, i) => <div key={i} className="tracking-price-dates">
        <time dateTime={at}>{dateTime(at)}</time><span>{yuan(cents)}</span>
      </div>)}
    </details>
  </section>
}

function RuleDialog({ source, onSaved, onClose }: Props & { onClose: () => void }) {
  const path = "/news/sources/" + encodeURIComponent(source.id) + "/tracking"
  const formId = useId()
  const [details, setDetails] = useState<Details>()
  const [rules, setRules] = useState<Rules>()
  const [amount, setAmount] = useState("")
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setError("")
    void request<Details>("GET", path, undefined, { signal: controller.signal }).then(data => {
      if (controller.signal.aborted) return
      setDetails(data)
      setRules(data.options)
      setAmount(data.options.targetCents === null ? "" : String(data.options.targetCents / 100))
    }).catch(reason => {
      if (!controller.signal.aborted) setError(reason instanceof NewsApiError ? reason.message : "读取设置失败。")
    })
    return () => controller.abort()
  }, [path, retry])

  async function save() {
    if (!rules || pending) return
    setPending(true)
    setError("")
    try {
      await request<Details>("POST", path, {
        ...rules, targetCents: amount ? Math.round(Number(amount) * 100) : null,
      })
      onClose()
      onSaved()
    } catch (reason) {
      setError(reason instanceof NewsApiError ? reason.message : "保存失败，请重试。")
      setPending(false)
    }
  }

  return <ReaderDialog title="追踪设置" onClose={onClose} footer={<>
    <button type="button" onClick={onClose}>取消</button>
    <button type="submit" form={formId} className="primary" disabled={!rules || pending}>
      {pending ? "保存中…" : "保存设置"}
    </button>
  </>}>
    <form id={formId} className="tracking-form" onSubmit={event => { event.preventDefault(); void save() }}>
      <strong>{source.title}</strong>
      {error && <div role="alert">{error} {!rules && <button type="button" onClick={() => setRetry(n => n + 1)}>重试</button>}</div>}
      {!rules && !error && <p>正在读取设置…</p>}
      {rules && details && <>
        {source.sourceType === "github" && <>
          <label>显示内容
            <select value={rules.githubMode} onChange={event => setRules({ ...rules,
              githubMode: event.target.value as Rules["githubMode"] })}>
              <option value="default">版本发布和仓库动态</option>
              <option value="releases">只看正式版本</option>
              <option value="daily">版本发布和按日合并的项目动态</option>
            </select>
          </label>
          <label><input type="checkbox" checked={rules.githubMode === "releases" || rules.hidePrereleases}
            disabled={rules.githubMode === "releases"}
            onChange={event => setRules({ ...rules, hidePrereleases: event.target.checked })} />忽略预发布版本</label>
          <p>根据版本标签和标题识别 alpha、beta、RC 等预发布标记。未注明的预发布版本仍可能出现。</p>
        </>}
        {source.sourceType === "huggingface" && <>
          <label><input type="checkbox" checked={rules.mergeCommits}
            onChange={event => setRules({ ...rules, mergeCommits: event.target.checked })} />合并同一天的多次提交</label>
          <label><input type="checkbox" checked={rules.skipReadme}
            onChange={event => setRules({ ...rules, skipReadme: event.target.checked })} />隐藏仅更新 README 的提交</label>
          <p>只按提交标题识别 README 更新。关闭筛选可恢复原来的提交列表。</p>
        </>}
        {source.sourceType === "civitai" && <>
          <label>版本名包含
            <input list={formId + "-versions"} value={rules.version} maxLength={100} placeholder="全部版本"
              onChange={event => setRules({ ...rules, version: event.target.value })} />
            <datalist id={formId + "-versions"}>{details.versions.map(value => <option key={value} value={value} />)}</datalist>
          </label>
          <label>底模名称
            <input list={formId + "-bases"} value={rules.baseModel} maxLength={100} placeholder="全部底模"
              onChange={event => setRules({ ...rules, baseModel: event.target.value })} />
            <datalist id={formId + "-bases"}>{details.baseModels.map(value => <option key={value} value={value} />)}</datalist>
          </label>
          <p>底模按完整名称匹配。两个条件同时生效，留空可取消限制。</p>
        </>}
        {source.sourceType === "steam" && <>
          <SteamPrices prices={details.prices}/>
          <label>国区目标价（元）
            <input type="number" min="0" max="1000000" step="0.01" inputMode="decimal"
              value={amount} placeholder="不设目标价" onChange={event => setAmount(event.target.value)} />
          </label>
          <label><input type="checkbox" checked={rules.alertOnDrop}
            onChange={event => setRules({ ...rules, alertOnDrop: event.target.checked })} />每次降价都提醒</label>
          <p>价格从高于目标价降至目标价或更低时，会在这款游戏的资讯标题中标注到价提醒。首次报价仅作记录。连接新版扩展后还可收到系统通知。</p>
        </>}
      </>}
    </form>
  </ReaderDialog>
}

export function TrackingRules({ source, onSaved }: Props) {
  const [open, setOpen] = useState(false)
  if (!isTracked(source.sourceType)) return null
  if (source.sourceType === "huggingface" && !/^https?:\/\/[^/]+\/[^/]+\/[^/]+/.test(source.url)) return null
  return <>
    <button type="button" className="reader-button reader-button-secondary tracking-config" aria-haspopup="dialog"
      aria-label={"追踪设置 " + source.title} onClick={() => setOpen(true)}>
      <SlidersHorizontal size={15} aria-hidden="true"/>追踪设置
    </button>
    {open && <RuleDialog key={source.id} source={source} onSaved={onSaved} onClose={() => setOpen(false)} />}
  </>
}
