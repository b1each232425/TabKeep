import { useEffect, useState } from "react"
import { request } from "./api"

const names = {clicks:"点击率", deep:"深读率", matches:"兴趣命中率", useful:"有用或收藏", negative:"负反馈率", repeats:"重复率"}
type Metric = keyof typeof names
type Period = Record<Metric | "views", number> & {versions: string[]}
type Report = {current: Period; previous: Period}
function rate(period: Period, key: Metric) {
  return period.views ? (100 * period[key] / period.views).toFixed(1) + "% · " + period[key] + " 篇" : "—"
}

export function RecommendationStats() {
  const [days, setDays] = useState(7)
  const [surface, setSurface] = useState("all")
  const [stats, setStats] = useState<Report | null>()
  useEffect(() => {
    let active = true
    setStats(undefined)
    request<Report>("GET", "/news/interests/outcomes?days=" + days + "&surface=" + surface)
      .then(result => { if (active) setStats(result) })
      .catch(() => { if (active) setStats(null) })
    return () => { active = false }
  }, [days, surface])
  return <section className="rec-stats">
    <div className="interest-line">
      <div className="interest-range">
        {([["all","全部"],["feed","推荐列表"],["daily","日报"]] as const).map(([id,label]) =>
          <button key={id} aria-pressed={surface === id} onClick={() => setSurface(id)}>{label}</button>)}
      </div>
      <div className="interest-range">
        {[7,30,90].map(n => <button key={n} aria-pressed={days === n} onClick={() => setDays(n)}>{n} 天</button>)}
      </div>
    </div>
    {!stats ? <p role="status">{stats === null ? "暂时无法读取统计" : "正在读取统计…"}</p>
      : !stats.current.views && !stats.previous.views ? <p>这段时间还没有记录到推荐曝光。浏览智能日报或推荐列表后会在这里显示。</p>
      : <table><thead><tr><th>指标</th><th>近 {days} 天</th><th>此前 {days} 天</th></tr></thead>
        <tbody>
          <tr><th>曝光</th><td>{stats.current.views}</td><td>{stats.previous.views}</td></tr>
          {(Object.keys(names) as Metric[]).map(k => <tr key={k}><th>{names[k]}</th>
            <td>{rate(stats.current,k)}</td><td>{rate(stats.previous,k)}</td></tr>)}
        </tbody></table>}
    <details><summary>这些指标怎么算？</summary>
      <p>前台显示一半以上满 1.5 秒或点击计一次曝光，同一入口每天按文章去重。比例均以曝光为分母，互动归到 24 小时内最近的曝光。样本少时波动较大。</p>
      <p>兴趣命中表示推荐时有明确主题依据。重复表示同一文章在过去 7 天已曝光。深读仅统计阅读页内活跃阅读满 60 秒且读到六成的文章，无法判断外站阅读时长。反馈撤销后以最后选择为准。</p>
    </details>
  </section>
}
