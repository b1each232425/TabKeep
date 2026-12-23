import { useEffect, useRef, useState } from "react"
import { ArrowLeft, ArrowRight, ChevronDown, ChevronRight, GripVertical, RefreshCw, SlidersHorizontal } from "lucide-react"
import { NewsApiError, request } from "./api"
import { ReaderDialog } from "./ReaderDialog"
import "./board.css"
import { SaveNews } from "./NewsLibrary"
const icons = import.meta.glob("./marks/*", { eager:true, import:"default", query:"?url" }) as Record<string,string>
const categories: Record<string,string[]> = {
  "综合":["weibo","baidu","toutiao","zhihu"], "社区":["tieba","douban","hupu","v2ex"],
  "影音":["bilibili"], "科技":["ithome","sspai","36kr"], "开发":["github","hn","juejin"],
  "新闻财经":["thepaper","cls"]
}
function pastDay(n:number) {
  const date = new Date()
  date.setDate(date.getDate()-n)
  return [date.getFullYear(),String(date.getMonth()+1).padStart(2,"0"),String(date.getDate()).padStart(2,"0")].join("-")
}
function trend(item:Topic) {
  if (item.previous == null || item.previous === item.rank) return null
  const diff = item.previous-item.rank
  return <span className={item.previous===0?"rank-new":diff>0?"rank-up":"rank-down"}
    title={item.previous===0?"上次榜单未出现":"上次第 "+item.previous+" 名"}>
    {item.previous===0?"新":(diff>0?"↑":"↓")+Math.abs(diff)}</span>
}
const numberFormat = new Intl.NumberFormat("zh-CN",{notation:"compact",maximumFractionDigits:1})


type Platform = { id: string; title: string }
type Topic = { id: string; title: string; url: string; rank:number; previous?:number; heat?:number; unit?:string }
type Chart = { items: Topic[]; hidden?:number; updated: number | null; stale: boolean }
type Props = { onError: (error: unknown) => void }

function Mark({ platform }: { platform: Platform }) {
  const src = icons["./marks/"+platform.id+".ico"] || icons["./marks/"+platform.id+".png"]
  if (src) return <img src={src} alt="" width={24} height={24} className="board-logo"/>
  const marks: Record<string,string> = {
    weibo:"微", zhihu:"知", baidu:"百", bilibili:"哔", toutiao:"头", tieba:"贴", v2ex:"V²", hn:"Y",
    douban:"豆", hupu:"虎", ithome:"IT", sspai:"少", github:"G", juejin:"掘", "36kr":"氪", thepaper:"澎", cls:"财"
  }
  return <span className="board-mark" data-platform={platform.id} aria-hidden="true">{marks[platform.id] || platform.title[0]}</span>
}

function loadIds(key: string) {
  try {
    const ids = JSON.parse(localStorage.getItem(key) ?? "null")
    if (Array.isArray(ids) && ids.every(id => typeof id === "string")) return [...new Set<string>(ids)]
  } catch { /* Storage may be unavailable in private windows. */ }
  return null
}

const CHART_REFRESH_MS = 2 * 60 * 60 * 1000
const orderKey = "tabkeep.charts.order.v1"
const seenKey = "tabkeep.charts.read.v1"
const foldedKey = "tabkeep.charts.folded.v1"

export function NewsBoard({onError}: Props) {
  const [group,setGroup] = useState("全部")
  const [day,setDay] = useState("")
  const [cols,setCols] = useState(()=>loadIds("tabkeep.board.cols")?.[0] || "auto")
  const [platforms,setPlatforms] = useState<Platform[]>([])
  const [failed,setFailed] = useState(false)
  const [refresh,setRefresh] = useState<Record<string,number>>({})
  const [version,setVersion] = useState(0)
  const handleError = useRef(onError)
  handleError.current = onError
  useEffect(() => {
    let alive = true
    void request<Platform[]>("GET","/news/charts").then(data => {
      if (alive) { setPlatforms(data); setFailed(false) }
    }).catch(error => {
      if (!alive) return
      setFailed(true)
      if (error instanceof NewsApiError && error.status === 401) handleError.current(error)
    })
    return () => { alive = false }
  }, [version])
  const [order, setOrder] = useState(() => loadIds(orderKey))
  const [folded, setFolded] = useState(() => loadIds(foldedKey) ?? [])
  const [draft, setDraft] = useState<string[] | null>(null)
  const [storageError, setStorageError] = useState(false)
  const drag = useRef<string | null>(null)
  const byId = new Map(platforms.map(p => [p.id,p]))
  const defaults = platforms.map(p => p.id)
  const selected = order?.filter(id => byId.has(id))
  const ids = selected?.length ? selected : defaults

  function save(key: string, next: string[]) {
    if (key === orderKey) setOrder(next)
    else setFolded(next)
    try { localStorage.setItem(key, JSON.stringify(next)) }
    catch { setStorageError(true) }
  }
  function move(from: number, to: number) {
    if (from < 0 || to < 0 || to >= ids.length || from === to) return
    const next = ids.slice()
    next.splice(to, 0, ...next.splice(from, 1))
    save(orderKey, next)
  }
  return <section className="news-board" aria-label="资讯看板">
    <header><h2>资讯看板</h2>
      <button className="reader-button reader-button-secondary" onClick={() => { setDay("");setVersion(v=>v+1) }}>
        <RefreshCw size={15}/>{day?"回到最新":"刷新热榜"}</button>
      <button className="reader-button reader-button-secondary" disabled={!platforms.length} onClick={() => setDraft(ids)}>
        <SlidersHorizontal size={16}/>管理平台</button>
    </header>
    <div className="library-tools board-options">
      {["全部", ...Object.keys(categories)].filter(g=>g==="全部" || ids.some(id=>categories[g].includes(id))).map(g=>
        <button key={g} aria-pressed={group===g} onClick={()=>setGroup(g)}>{g}</button>)}
      <select aria-label="热榜日期" value={day} onChange={e=>setDay(e.target.value)}>
        <option value="">最新热榜</option>
        {Array.from({length:7},(_,i)=>pastDay(i+1)).map((date,i)=><option key={date} value={date}>{i===0?"昨天":date.slice(5)}</option>)}
      </select>
      <select value={cols} aria-label="看板列数" onChange={e=>{
        setCols(e.target.value)
        try {localStorage.setItem("tabkeep.board.cols",JSON.stringify([e.target.value]))} catch {setStorageError(true)}
      }}>
        <option value="auto">自动布局</option>
        {[2,3,4,5].map(n=><option value={n} key={n}>{n} 列</option>)}
      </select>
    </div>
    {storageError && <p role="alert">浏览器无法保存布局，本次调整仅在当前页面有效。</p>}
    {!ids.length && <p className="board-message">{failed ? "平台列表加载失败，请刷新热榜" : "正在加载热榜…"}</p>}
    <div className="board-grid" data-cols={cols}>
      {ids.map((id,index) => {
        if (group!=="全部" && !categories[group].includes(id)) return null
        const source = byId.get(id)!
        const closed = folded.includes(id)
        return <article key={id} className="board-card" onDragOver={e => { if (drag.current) e.preventDefault() }}
          onDrop={e => { if (drag.current) { e.preventDefault(); move(ids.indexOf(drag.current), index); drag.current = null } }}>
          <header>
            <span className="board-grip" draggable title="拖动排序" onDragStart={e => {
              drag.current = id
              e.dataTransfer.setData("text/plain", source.title)
              e.dataTransfer.effectAllowed = "move"
            }} onDragEnd={() => { drag.current = null }}><GripVertical size={16}/></span>
            <button className="board-name" aria-expanded={!closed} onClick={() =>
              save(foldedKey, closed ? folded.filter(key => key !== id) : [...folded,id])}>
              <Mark platform={source}/><strong title={source.title}>{source.title}</strong>
              {closed ? <ChevronRight/> : <ChevronDown/>}
            </button>
            <button title="前移" disabled={!index} onClick={() => move(index,index-1)}><ArrowLeft/></button>
            <button title="后移" disabled={index === ids.length-1} onClick={() => move(index,index+1)}><ArrowRight/></button>
            {!closed && !day && <button title="刷新此榜单" onClick={() => setRefresh(prev => ({...prev,[id]:(prev[id] || 0)+1}))}><RefreshCw/></button>}
          </header>
          {!closed && <Ranking key={day} day={day} id={id} version={version+(refresh[id] || 0)} onError={onError}/>}
        </article>
      })}
    </div>
    {draft && <ReaderDialog title="管理平台" onClose={() => setDraft(null)} footer={<>
      <button className="reader-button reader-button-secondary" onClick={() => setDraft([...new Set([...draft,...defaults])])}>全选</button>
      <button className="reader-button reader-button-primary" disabled={!draft.length} onClick={() => {setGroup("全部");save(orderKey,draft);setDraft(null)}}>保存（{draft.length}）</button>
    </>}>
      <div className="board-choices">{platforms.map(s => <label key={s.id} className="board-choice">
        <input type="checkbox" checked={draft.includes(s.id)} onChange={e => setDraft(e.target.checked ? [...draft,s.id] : draft.filter(id => id !== s.id))}/>
        <Mark platform={s}/>{s.title}
      </label>)}</div>
    </ReaderDialog>}
  </section>
}

function Ranking({id, version, day, onError}: Props & {day:string; id:string; version:number}) {
  const [chart,setChart] = useState<Chart>()
  const [seen,setSeen] = useState(()=>new Set(loadIds(seenKey)))
  function markRead(item:Topic) {
    const next = new Set(loadIds(seenKey) ?? seen)
    next.delete(item.id)
    next.add(item.id)
    setSeen(next)
    try { localStorage.setItem(seenKey, JSON.stringify([...next].slice(-2000))) } catch { /* session only */ }
  }
  const [expanded,setExpanded] = useState(false)
  const [loading,setLoading] = useState(true)
  const [error,setError] = useState(false)
  const handleError = useRef(onError)
  handleError.current = onError
  const last = useRef(version)
  useEffect(() => {
    const controller = new AbortController()
    let timer: number | undefined
    function refreshVisible() {
      if (!document.hidden && timer === undefined) void load(false)
    }
    async function load(force: boolean) {
      timer = -1
      setLoading(true)
      try {
        const data = await request<Chart>("GET", "/news/charts/"+id+(day?"?day="+day:force?"?refresh=true":""), undefined, {signal:controller.signal})
        if (!controller.signal.aborted) { setChart(data); setError(data.stale) }
      } catch(e) {
        if (controller.signal.aborted) return
        setError(true)
        if (e instanceof NewsApiError && e.status === 401) handleError.current(e)
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false)
          if (day) return
          timer = window.setTimeout(() => {
            timer = undefined
            refreshVisible()
          }, CHART_REFRESH_MS)
        }
      }
    }
    void load(version !== last.current)
    last.current = version
    document.addEventListener("visibilitychange", refreshVisible)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
      document.removeEventListener("visibilitychange", refreshVisible)
    }
  },[id,version,day])
  return <>
    {error && <p className="board-warning">{chart ? "暂时无法更新，显示上次榜单" : "暂时无法获取榜单，请稍后刷新"}</p>}
    {chart && !chart.items.length && <p className="board-message">{chart.hidden?"已按偏好隐藏全部内容":"当天没有保存榜单"}</p>}
    {chart && <ol>{chart.items.slice(0,expanded ? undefined : 10).map(item =>
      <li key={item.id} data-rank={item.rank}><a href={item.url} title={item.title} target="_blank" rel="noopener noreferrer"
        className={seen.has(item.id)?"is-read":""} onClick={()=>markRead(item)}
        onAuxClick={e=>{ if (e.button===1) markRead(item) }}>{item.title}</a>
        {trend(item)}
        {item.heat!=null && <span className="board-heat" title={item.heat+" "+item.unit}>{numberFormat.format(item.heat)}{item.unit}</span>}
        <div className="board-actions"><SaveNews platform={id} id={item.id} kind="later"/><SaveNews platform={id} id={item.id} kind="favorites"/></div></li>)}</ol>}
    <footer>
      <span>{loading ? "刷新中…" : chart?.updated ? new Date(chart.updated*1000).toLocaleString("zh-CN",{month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"})+" 更新" : ""}</span>
      {chart && chart.items.length>10 && <button onClick={() => setExpanded(!expanded)}>{expanded?"收起":"查看全部"}<ChevronDown/></button>}
    </footer>
  </>
}
