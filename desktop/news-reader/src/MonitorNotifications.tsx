import { useEffect, useState } from "react"
import { Bell, ChevronRight } from "lucide-react"
import { request } from "./api"
import { ReaderDialog } from "./ReaderDialog"
import "./monitorNotifications.css"

type Settings = {quiet:boolean; start:string; end:string; interval:number; digest:number}
type Notice = {id:string; title:string; notice:string; created:number; article:string|null}
const base = "/news/monitors/notifications"
const periods = [5,15,30,60,180,360,720,1440]
const duration = (minutes:number) => minutes < 60 ? minutes+" 分钟" : minutes/60+" 小时"

export function MonitorNotificationSettings() {
  const [config, setConfig] = useState<Settings|null>(null)
  const [saving, setSaving] = useState(false)
  const [open, setOpen] = useState(false)
  const [message, setMessage] = useState("")
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!open || config) return
    const controller = new AbortController()
    setMessage("")
    void request<Settings>("GET", base+"/settings", undefined, { signal:controller.signal })
      .then(data => { if (!controller.signal.aborted) setConfig(data) })
      .catch(() => { if (!controller.signal.aborted) setMessage("暂时无法加载通知设置。") })
    return () => controller.abort()
  }, [open, config, attempt])

  const invalid = config?.quiet && (!config.start || !config.end || config.start === config.end)
  function edit(changes:Partial<Settings>) {
    setMessage("")
    if (config) setConfig({...config, ...changes})
  }
  async function save() {
    if (saving || invalid || !config) return
    setSaving(true)
    try {
      await request("PUT",base+"/settings",config)
      setMessage("通知设置已保存。")
    } catch {
      setMessage("保存失败，请重试。")
    } finally { setSaving(false) }
  }

  return <div className="watch-notification-options">
    <button type="button" aria-expanded={open} onClick={()=>setOpen(!open)}>
      <Bell size={15} aria-hidden="true"/>通知设置
    </button>
    {open && !config && <div role="status">{message || "正在加载…"}
      {message && <button type="button" onClick={()=>setAttempt(n=>n+1)}>重试</button>}
    </div>}
    {open && config && <fieldset disabled={saving}>
      <small>适用于所有开启系统通知的监控。网页检查和资讯记录照常进行。</small>
      <div className="watch-schedule">
        <label><input type="checkbox" checked={config.quiet} onChange={e=>edit({quiet:e.target.checked})}/>免打扰</label>
        {config.quiet && <div className="watch-hours">
          <input type="time" aria-label="免打扰开始" value={config.start} onChange={e=>edit({start:e.target.value})}/>
          <span>至{config.start>config.end?"次日":""}</span>
          <input type="time" aria-label="免打扰结束" value={config.end} onChange={e=>edit({end:e.target.value})}/>
        </div>}
      </div>
      {invalid && <span role="alert">请填写不同的开始和结束时间。</span>}
      {config.quiet && <small>按本机时间执行。免打扰期间的提醒会留到结束后合并发送。</small>}
      <div className="watch-notification-fields">
        <label>变化汇总<select value={config.digest} onChange={e=>edit({digest:Number(e.target.value)})}>
          <option value={0}>立即提醒</option>
          {periods.map(n=><option key={n} value={n}>合并 {duration(n)}内的提醒</option>)}
        </select></label>
        <label>最小通知间隔<select value={config.interval} onChange={e=>edit({interval:Number(e.target.value)})}>
          <option value={0}>不限制</option>
          {periods.map(n=><option key={n} value={n}>{duration(n)}</option>)}
        </select></label>
      </div>
      {(config.digest>0 || config.interval>0) && <small>
        {config.digest>0 && "从第一条变化起等待 "+duration(config.digest)+"，期间的提醒合并成一条。"}
        {config.interval>0 && "距离上次通知不足 "+duration(config.interval)+" 时，提醒会顺延。"}
      </small>}
      <div className="watch-schedule">
        <button type="button" className="primary" disabled={invalid} onClick={()=>void save()}>
          {saving?"保存中…":"保存通知设置"}
        </button>
        {message && <span role="status">{message}</span>}
      </div>
    </fieldset>}
  </div>
}

export function MonitorNotificationBatch({onOpenSource}:{onOpenSource:(id:string)=>void}) {
  const [batch, setBatch] = useState(() => {
    const id = new URLSearchParams(window.location.search).get("watchBatch")
    return id && /^[a-f0-9]{32}$/.test(id) ? id : ""
  })
  const [rows, setRows] = useState<Notice[]|null>(null)
  const [attempt, setAttempt] = useState(0)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!batch) return
    const controller = new AbortController()
    setFailed(false)
    void request<Notice[]>("GET", base+"/batches/"+batch, undefined, {signal:controller.signal})
      .then(items => { if (!controller.signal.aborted) setRows(items) })
      .catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [batch, attempt])
  if (!batch) return null
  function close() {
    const url = new URL(window.location.href)
    url.searchParams.delete("watchBatch")
    window.history.replaceState(window.history.state, "", url)
    setBatch("")
  }
  return <ReaderDialog title={"监控提醒汇总"+(rows?.length?" · "+rows.length+" 条":"")} onClose={close}>
    {failed ? <div role="alert">无法加载本次提醒。<button type="button" onClick={()=>setAttempt(n=>n+1)}>重试</button></div>
      : !rows ? <p role="status">正在加载提醒…</p>
      : !rows.length ? <p>本次汇总已过期或监控已移除。关闭后可查看网页监控记录。</p>
      : <div className="watch-batch-list">{rows.map((row,i)=><button type="button" key={i}
          onClick={()=>{close();onOpenSource(row.id)}}>
          <span><strong>{row.title}</strong><time>{new Date(row.created*1000).toLocaleString("zh-CN")}</time></span>
          <span>{row.notice}</span>
          {row.article && <span>{row.article}</span>}
          <ChevronRight size={16} aria-hidden="true"/>
        </button>)}</div>}
  </ReaderDialog>
}
