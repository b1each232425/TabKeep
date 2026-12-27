import { useEffect, useRef, useState } from "react"
import { ArrowUpRight, Check, Plus, Star, Bookmark, ChevronDown, Upload, Download } from "lucide-react"
import type { NewsItem, NewsSource } from "../../src/types"
import { addNewsSource, request } from "./api"
import { ReaderDialog } from "./ReaderDialog"
import { FavoriteToNote } from "./ArticleTools"
import "./library.css"

type Entry = { title: string; url: string; hasContent?: boolean }
const catalog = [
  {title:"OpenAI", group:"AI", url:"https://openai.com/news/rss.xml"},
  {title:"Hugging Face", group:"AI", url:"https://huggingface.co/blog/feed.xml"},
  {title:"Google AI", group:"AI", url:"https://blog.google/technology/ai/rss/"},
  {title:"DeepMind", group:"AI", url:"https://deepmind.google/blog/rss.xml"},
  {title:"MIT AI", group:"AI", url:"https://news.mit.edu/rss/topic/artificial-intelligence2"},
  {title:"NVIDIA", group:"AI", url:"https://blogs.nvidia.com/feed/"},
  {title:"Simon Willison", group:"AI", url:"https://simonwillison.net/atom/everything/"},
  {title:"宝玉的分享", group:"AI", url:"https://baoyu.io/feed.xml"},
  {title:"苏剑林·科学空间", group:"AI", url:"https://kexue.fm/feed/"},
  {title:"GitHub Blog", group:"开发", url:"https://github.blog/feed/"},
  {title:"阮一峰的网络日志", group:"开发", url:"https://www.ruanyifeng.com/blog/atom.xml"},
  {title:"Cloudflare Blog", group:"开发", url:"https://blog.cloudflare.com/rss/"},
  {title:"美团技术团队", group:"开发", url:"https://tech.meituan.com/feed/"},
  {title:"张鑫旭", group:"开发", url:"https://www.zhangxinxu.com/wordpress/feed/"},
  {title:"Go 博客", group:"开发", url:"https://go.dev/blog/feed.atom"},
  {title:"Rust 博客", group:"开发", url:"https://blog.rust-lang.org/feed.xml"},
  {title:"Python 博客", group:"开发", url:"https://blog.python.org/feeds/posts/default"},
  {title:"微软开发者", group:"开发", url:"https://devblogs.microsoft.com/feed/"},
  {title:"BestBlogs", group:"开发", url:"https://www.bestblogs.dev/feeds/rss"},
  {title:"IT之家", group:"科技", url:"https://www.ithome.com/rss/"},
  {title:"少数派", group:"科技", url:"https://sspai.com/feed"},
  {title:"The Verge", group:"科技", url:"https://www.theverge.com/rss/index.xml"},
  {title:"爱范儿", group:"科技", url:"https://www.ifanr.com/feed"},
  {title:"雷峰网", group:"科技", url:"https://www.leiphone.com/feed"},
  {title:"小众软件", group:"科技", url:"https://www.appinn.com/feed/"},
  {title:"异次元软件世界", group:"科技", url:"https://www.iplaysoft.com/feed"},
  {title:"月光博客", group:"科技", url:"https://www.williamlong.info/rss.xml"},
  {title:"TechCrunch", group:"科技", url:"https://techcrunch.com/feed/"},
  {title:"Ars Technica", group:"科技", url:"https://feeds.arstechnica.com/arstechnica/index"},
  {title:"果核剥壳", group:"科技", url:"https://www.ghxi.com/feed"},
  {title:"玩儿法", group:"科技", url:"https://www.waerfa.com/feed"},
  {title:"V2EX", group:"社区", url:"https://www.v2ex.com/index.xml"},
  {title:"Hacker News", group:"社区", url:"https://hnrss.org/frontpage"},
  {title:"博客园", group:"社区", url:"https://www.cnblogs.com/rss"},
  {title:"Ruby China", group:"社区", url:"https://ruby-china.org/topics/feed"},
  {title:"Lobsters", group:"社区", url:"https://lobste.rs/rss"},
  {title:"机核", group:"游戏", url:"https://www.gcores.com/rss"},
  {title:"Polygon", group:"游戏", url:"https://www.polygon.com/rss/index.xml"},
  {title:"GameSpot", group:"游戏", url:"https://www.gamespot.com/feeds/mashup/"},
  {title:"触乐", group:"游戏", url:"https://www.chuapp.com/feed"},
  {title:"PC Gamer", group:"游戏", url:"https://www.pcgamer.com/rss/"},
  {title:"Eurogamer", group:"游戏", url:"https://www.eurogamer.net/feed"},
  {title:"IGN", group:"游戏", url:"https://feeds.ign.com/ign/all"},
  {title:"游戏茶馆", group:"游戏", url:"https://youxichaguan.com/feed"},
  {title:"游研社", group:"游戏", url:"https://www.yystv.cn/rss/feed"},
  {title:"Smashing Magazine", group:"设计", url:"https://www.smashingmagazine.com/feed/"},
  {title:"CSS-Tricks", group:"设计", url:"https://css-tricks.com/feed/"},
  {title:"Dezeen", group:"设计", url:"https://www.dezeen.com/feed/"},
  {title:"人人都是产品经理", group:"设计", url:"https://www.woshipm.com/feed"},
  {title:"CNBC", group:"财经", url:"https://www.cnbc.com/id/100003114/device/rss/rss.html"},
  {title:"36氪", group:"财经", url:"https://www.36kr.com/feed"},
  {title:"钛媒体", group:"财经", url:"https://www.tmtpost.com/rss.xml"},
  {title:"NASA", group:"科学", url:"https://www.nasa.gov/feed/"},
  {title:"Nature", group:"科学", url:"https://www.nature.com/nature.rss"},
  {title:"ScienceDaily", group:"科学", url:"https://www.sciencedaily.com/rss/top/science.xml"},
  {title:"Quanta Magazine", group:"科学", url:"https://www.quantamagazine.org/feed/"},
  {title:"理想生活实验室", group:"阅读", url:"https://www.toodaylab.com/feed"},
  {title:"书格", group:"阅读", url:"https://www.shuge.org/feed/"},
  {title:"太隐", group:"阅读", url:"https://www.wangyurui.com/feed"},
  {title:"一天世界", group:"阅读", url:"https://blog.yitianshijie.net/feed/"},
  {title:"MacTalk", group:"阅读", url:"https://macshuo.com/?feed=rss2"},
  {title:"于淼的博客", group:"阅读", url:"https://yufree.cn/cn/index.xml"},
  {title:"虹线", group:"阅读", url:"https://1q43.blog/feed/"},
  {title:"潮流周刊", group:"阅读", url:"https://weekly.tw93.fun/rss.xml"},
  {title:"动漫新闻网", group:"影音", url:"https://www.animenewsnetwork.com/all/rss.xml"},
  {title:"电影评论", group:"影音", url:"https://www.rogerebert.com/feed"},
  {title:"Variety", group:"影音", url:"https://variety.com/feed/"},
]
const isWeb = (url:string) => {
  try {
    const parsed = new URL(url)
    return /^https?:$/.test(parsed.protocol) && !parsed.username && !parsed.password
  } catch { return false }
}
const canonical = (url:string) => new URL(url).href.replace(/\/$/,"")

function exportFeeds(sources:NewsSource[]) {
  const doc = new DOMParser().parseFromString('<opml version="2.0"><head><title>TabKeep</title></head><body/></opml>',"application/xml")
  const body = doc.getElementsByTagName("body")[0]
  for (const s of sources) {
    const row = doc.createElement("outline")
    row.setAttribute("text",s.title)
    row.setAttribute("type","rss")
    row.setAttribute("xmlUrl",s.url)
    body.append(row)
  }
  const link = document.createElement("a")
  link.download = "TabKeep.opml"
  link.href = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(doc)],{type:"text/xml"}))
  link.click()
  window.setTimeout(()=>URL.revokeObjectURL(link.href),1000)
}

export function Market({sources,changed}:{sources:NewsSource[];changed:()=>void}) {
  const transfer = useRef<HTMLDetailsElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  function closeTransfer() {
    if (!transfer.current) return
    transfer.current.open = false
    transfer.current.querySelector("summary")?.focus()
  }
  useEffect(() => {
    function dismiss(event: Event) {
      const menu = transfer.current
      if (menu?.open && !menu.contains(event.target as Node)) menu.open = false
    }
    document.addEventListener("pointerdown", dismiss)
    document.addEventListener("focusin", dismiss)
    return () => {
      document.removeEventListener("pointerdown", dismiss)
      document.removeEventListener("focusin", dismiss)
    }
  }, [])
  const [category,setCategory] = useState("全部")
  const [term,setTerm] = useState("")
  const [message,setMessage] = useState("")
  const [busy,setBusy] = useState(false)
  const [batch,setBatch] = useState<Entry[] | null>(null)
  const [added,setAdded] = useState<string[]>([])
  const rss = sources.filter(s=>s.sourceType==="rss" && s.isActive && isWeb(s.url))
  const known = new Set([...rss.map(s=>canonical(s.url)),...added])
  const matches = catalog.filter(s=>(category==="全部" || category===s.group) &&
    (s.title+" "+s.url).toLowerCase().includes(term.toLowerCase().trim()))
  const available = matches.filter(s=>!known.has(canonical(s.url)))

  async function subscribe(entries:Entry[]) {
    if (busy) return
    setBatch(null)
    setBusy(true)
    const failures:string[] = []
    let count = 0
    for (const entry of entries) {
      setMessage("正在订阅 "+entry.title)
      try {
        const result = await addNewsSource(entry.url)
        setAdded(old=>[...old,canonical(entry.url)])
        count++
        if (result.source.lastError) failures.push(entry.title+" 暂未获取内容")
      } catch(e) { failures.push(entry.title+" "+(e instanceof Error ? e.message : "订阅失败")) }
    }
    if (count) changed()
    setMessage("已订阅 "+count+" 个来源"+(failures.length ? " · "+failures.join("、") : ""))
    setBusy(false)
  }

  async function importFile(file:File) {
    try {
      if (file.size > 2_000_000) throw Error("请选择小于 2 MB 的 OPML 文件")
      const text = await file.text()
      if (/<!DOCTYPE/i.test(text)) throw Error("不支持带文档类型声明的文件")
      const doc = new DOMParser().parseFromString(text,"application/xml")
      if (doc.querySelector("parsererror") || doc.documentElement.localName!=="opml") throw Error("无法识别 OPML 文件")
      const entries = new Map<string,Entry>()
      for(const row of doc.querySelectorAll("outline")) {
        const url = (row.getAttribute("xmlUrl") || row.getAttribute("xmlurl") || "").trim()
        if (!isWeb(url) || known.has(canonical(url))) continue
        entries.set(canonical(url),{title:row.getAttribute("text") || row.getAttribute("title") || new URL(url).hostname,url})
      }
      if (!entries.size) throw Error("没有可新增的 RSS 或 Atom 来源")
      setBatch([...entries.values()])
    } catch(e) {setMessage(e instanceof Error ? e.message : "读取失败")}
  }
  return <section className="news-library">
    <header><h2>订阅源市场 <span>{matches.length} 个来源</span></h2>
      <details className="market-transfer" ref={transfer} onKeyDown={e=>{
        if (e.key === "Escape" && e.currentTarget.open) { e.stopPropagation(); closeTransfer() }
      }}>
        <summary className="reader-button reader-button-secondary">导入与导出<ChevronDown size={16} aria-hidden /></summary>
        <div>
          <button disabled={busy} title="选择 OPML 文件" onClick={()=>{closeTransfer(); fileInput.current?.click()}}>
            <Upload size={16} aria-hidden />导入订阅列表
          </button>
          <button disabled={!rss.length} title={rss.length ? "保存为 OPML 文件" : "暂无可导出的 RSS 订阅"} onClick={()=>{closeTransfer(); exportFeeds(rss)}}>
            <Download size={16} aria-hidden />导出订阅列表
          </button>
        </div>
      </details>
      <input ref={fileInput} type="file" hidden disabled={busy} accept=".opml,.xml"
        onChange={e=>{const file=e.target.files?.[0]; e.target.value=""; if(file) void importFile(file)}}/>
    </header>
    <div className="library-tools">
      {["全部",...new Set(catalog.map(s=>s.group))].map(group=>
        <button key={group} aria-pressed={group===category} onClick={()=>setCategory(group)}>{group}</button>)}
      <input type="search" placeholder="搜索站点或域名" aria-label="搜索站点或域名" value={term} onChange={e=>setTerm(e.target.value)}/>
      {category!=="全部" && <button disabled={busy || !available.length} onClick={()=>setBatch(available)}>订阅本组</button>}
    </div>
    <p role="status">{message}</p>
    <div className="market-grid">{matches.map(s=>{
      const exists = known.has(canonical(s.url))
      return <article key={s.url}>
        <div><strong>{s.title}</strong><small title={s.url}>{new URL(s.url).hostname.replace(/^www\./,"")}</small></div>
        <button className="reader-button reader-button-secondary" disabled={busy || exists} onClick={()=>void subscribe([s])}>
          {exists ? <Check/> : <Plus/>}{exists?"已订阅":"订阅"}
        </button>
      </article>
    })}</div>
    {!matches.length && <p>没有匹配的来源，请换个关键词或分类。</p>}
    {!matches.length && <p>未找到匹配的站点，可用「添加来源」粘贴订阅链接。</p>}
    {batch && <ReaderDialog title="选择订阅源" onClose={()=>setBatch(null)} footer={
      <button className="reader-button reader-button-primary" disabled={!batch.length} onClick={()=>void subscribe(batch)}>订阅（{batch.length}）</button>}>
      {batch.map(s=><div className="shelf-line" key={s.url}><div>{s.title}<small>{s.url}</small></div>
        <button className="reader-link-button" onClick={()=>setBatch(batch.filter(x=>x!==s))}>移除</button></div>)}
    </ReaderDialog>}
  </section>
}

type Kind = "later" | "favorites"
export function SaveNews({id,platform,kind,onResult}:{
  id:string; platform?:string; kind:Kind; onResult?:(message:string)=>void
}) {
  const [state,setState]=useState("")
  const label = kind==="favorites"?"收藏":"稍后再看"
  const title = state || label
  const shortcut = kind === "favorites" ? "F" : "L"
  return <button type="button" data-save={kind} aria-keyshortcuts={onResult ? shortcut : undefined}
    title={onResult ? title + " (" + shortcut + ")" : title} aria-label={title} className={platform?"board-save":"reader-button reader-button-secondary"}
    disabled={!!state && !state.includes("失败")} onClick={async()=>{
      setState("保存中…")
      try {
        if(platform && kind==="later") await request("POST","/news/charts/"+platform+"/"+id+"/read-later",{})
        else await request("POST","/news/shelf/"+kind,{item_id:id,platform})
        const message = kind==="favorites"?"已收藏":"已加入稍后再看"
        setState(message)
        onResult?.(message)
      } catch {
        setState("保存失败，重试")
        onResult?.("保存失败，请重试")
      }
    }}>{state.startsWith("已")?<Check/>:kind==="later"?<Bookmark/>:<Star/>}{!platform && title}</button>
}

export function Shelf({kind, onRead}:{kind:Kind; onRead:(item:NewsItem)=>void}) {
  const [rows,setRows]=useState<Entry[]>()
  const [opening,setOpening]=useState<string>()
  const [removing,setRemoving]=useState(() => new Set<string>())
  const [error,setError]=useState("")
  const refreshVersion=useRef(0)
  const requestRef=useRef<AbortController | null>(null)
  useEffect(()=>()=>requestRef.current?.abort(),[])
  async function read(row:Entry) {
    if (opening===row.url || removing.has(row.url)) return
    requestRef.current?.abort()
    const controller = new AbortController()
    requestRef.current = controller
    setOpening(row.url)
    setError("")
    try {
      const result = await request<{item:NewsItem|null}>("POST","/news/shelf/article",
        {kind,url:row.url},{signal:controller.signal})
      if (controller.signal.aborted) return
      if (result.item) onRead(result.item)
      else {
        setRows(current=>current?.map(r=>r.url===row.url ? {...r,hasContent:false} : r))
        setError("这篇资讯已没有可读正文，请打开原文。")
      }
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "读取失败，请重试。")
    } finally {
      if (requestRef.current===controller) setOpening(undefined)
    }
  }
  async function remove(url:string) {
    setRemoving(current=>new Set(current).add(url))
    setError("")
    try {
      await request("DELETE","/news/shelf/"+kind,{url})
      // 窗口重新聚焦时请求的旧列表不能把已移除的条目放回来。
      refreshVersion.current++
      setRows(current=>current?.filter(row=>row.url!==url))
    } catch {
      setError("移除失败，请重试")
    } finally {
      setRemoving(current=>{
        const next = new Set(current)
        next.delete(url)
        return next
      })
    }
  }
  useEffect(()=>{
    const refresh=()=>{
      const current=++refreshVersion.current
      void request<Entry[]>("GET","/news/shelf/"+kind).then(data=>{
        if(current===refreshVersion.current){
          setRows(data.filter(r=>isWeb(r.url)))
          setError("")
        }
      }).catch(()=>{if(current===refreshVersion.current)setError("读取失败，请稍后重试")})
    }
    refresh()
    if(kind==="later") window.addEventListener("focus",refresh)
    return ()=>{refreshVersion.current++; window.removeEventListener("focus",refresh)}
  },[kind])
  return <section className="news-library"><h2>{kind==="favorites"?"我的收藏":"稍后再看"}</h2>
    {error && <p role="alert">{error}</p>}
    {!rows && !error && <p>正在加载…</p>}
    {kind==="later" && <p>与桌面端「稍后再看」共用列表，移除网页会同步生效。</p>}
    {rows?.length===0 && !error && <p>{kind==="later"?"暂无待看网页":"这里会显示你从资讯看板和阅读器收藏的内容。"}</p>}
    {rows?.map(row=><div key={row.url} className="shelf-line">
      {row.hasContent ? <>
        {/* 读取时保留触发按钮的焦点，关闭正文弹窗后由浏览器恢复。 */}
        <button type="button" className="shelf-open" onClick={()=>void read(row)}
          aria-disabled={opening===row.url || undefined} disabled={removing.has(row.url)}>
          {row.title}<small>{new URL(row.url).hostname} · {opening===row.url?"正在读取…":"在阅读器中打开"}</small>
        </button>
        <a className="shelf-external" href={row.url} target="_blank" rel="noopener noreferrer">原文<ArrowUpRight size={14}/></a>
      </> : <a href={row.url} target="_blank" rel="noopener noreferrer">{row.title} <ArrowUpRight size={14}/><small>{new URL(row.url).hostname}</small></a>}
      {kind==="favorites" && <FavoriteToNote url={row.url} />}
      <button type="button" className="reader-link-button" disabled={opening===row.url || removing.has(row.url)}
        onClick={()=>void remove(row.url)}>从列表移除</button>
    </div>)}
  </section>
}
