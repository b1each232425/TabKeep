import { useEffect, useRef, useState } from "react"
import { MonitorCheck, Plus, Trash2 } from "lucide-react"
import { NewsApiError, request } from "./api"
import { ReaderDialog } from "./ReaderDialog"
import { MonitorNotificationBatch, MonitorNotificationSettings } from "./MonitorNotifications"
import type { MonitorBackground } from "./NewsBackground"
import "./monitors.css"

const base = "/news/monitors"
const fieldNames: Record<string,string> = {new_item:"新增条目",title:"标题",comments:"评论数",likes:"点赞数",bookmarks:"收藏数",price:"价格",published:"发布时间"}
const fieldName = (field:string) => fieldNames[field] || field.replace(/^field:/,"")
const defaults = {name:"",url:"",selector:"body",ignore:"",mode:"text",minutes:60,notify:true,list_fields:null as string[] | null,
  include:"",exclude:"",every:false,twice:false,client:"",intelligent:true,intent:"",list_rule:null as Record<string,unknown>|null}
type Column = {path:string[];adjacent:boolean;basis?:""|"label"|"pending"|"user"|"vision"}
type Choices = Record<string,{column:Column;values:string[]}[]>
type Config = Omit<typeof defaults,"list_rule"> & {list_rule:({metrics:Record<string,Column>} & Record<string,unknown>)|null}
type Row = {text:string;url:string} & Record<string,string>
type Task = {id:string;config:Config;paused:number;due:number;expires:number;changed:string;confirming?:number;
  detected:number;notified:number;ignored:number;can_recheck:boolean;created_at:string;binding_warning?:string;
  last_checked_at:string;last_success_at:string;last_error:string}
type Version = {stamp:number;rows:Row[]}
type MonitorEvent = {id:string;event_type:string;title:string;url:string;status:string;decision:string|null;summary:string|null;reason:string|null;created_at:string;content:string}
const date = (v:string|number)=>v?new Date(v).toLocaleString():"暂无"

function Recheck({task,events,warning,busy,submit}:{
  task:Task;events:MonitorEvent[];warning:string;busy:boolean;submit:(ids:string[])=>void
}){
  const [open,setOpen]=useState(false)
  const items=events.filter(e=>e.status==="ignored" && e.event_type==="item_changed")
  if(!task.can_recheck || !items.length) return null
  return <>
    <button disabled={busy} onClick={()=>setOpen(true)}>重新判断已忽略的变化（{items.length}）</button>
    {open && <ReaderDialog compact title="重新判断这些变化？" onClose={()=>setOpen(false)}
      footer={<><button onClick={()=>setOpen(false)}>取消</button>
        <button className="primary" onClick={()=>{setOpen(false);submit(items.map(e=>e.id))}}>重新判断并补发</button></>}>
      <p>{task.config.intent}</p>
      {warning && <p className="watch-warning">{warning}</p>}
      <p>按当前条件检查下列记录。符合条件的变化会合并补发到资讯，{task.config.notify?"并发送一次系统通知。":"不发送系统通知。"}</p>
      <div className="watch-review">{items.map(e=><div key={e.id}><small>{date(e.created_at)}</small>{e.content}</div>)}</div>
    </ReaderDialog>}
  </>
}

type Observation = {count:number;samples:{title:string;values:Record<string,string>}[]}
type Checks = {current:Observation;records:{stamp:number;result:string;observation:Observation|null}[]}

function Values({data}:{data:Observation}){
  return <>{data.samples.map((item,index)=><small key={index}>{item.title} · {Object.entries(item.values)
    .map(([name,value])=>name+" "+(value || "未读到")).join(" · ")}</small>)}</>
}

function CheckHistory({task}:{task:Task}){
  const [result,setResult]=useState<Checks|null>(null)
  const [error,setError]=useState("")
  useEffect(()=>{
    let active=true
    setError("")
    request<Checks>("GET",base+"/"+task.id+"/checks").then(data=>{if(active)setResult(data)})
      .catch(e=>{if(active)setError(monitorError(e,"无法读取检查记录，请稍后重试。"))})
    return ()=>{active=false}
  },[task.id,task.last_checked_at])
  if(error) return <small role="alert">{error}</small>
  if(!result) return <small>正在读取检查记录…</small>
  return <div className="watch-checks">
    {!!result.current.samples.length && <div><strong>当前保存的数值</strong><Values data={result.current}/></div>}
    <small>最近 7 天 · 最多显示 50 次检查</small>
    {!result.records.length && <small>暂无检查记录。保存时的预览作为首次对比的依据。</small>}
    {result.records.map((r,index)=><div key={r.stamp+"-"+index}>
      <div className="watch-schedule"><span>{date(r.stamp*1000)}</span>
        <strong>{r.result==="0 条更新"?"未触发更新":r.result}</strong></div>
      {r.observation && <Values data={r.observation}/>}
    </div>)}
  </div>
}

function previewRows(rows:Row[],cfg:Config){
  const intent=cfg.intent.toLowerCase()
  const score=(row:Row)=>row.text.length>=2 && intent.includes(row.text.toLowerCase()) ? row.text.length : 0
  const keys=(cfg.list_fields || []).filter(k=>k!=="new_item" && k!=="title")
  return [...rows].sort((a,b)=>score(b)-score(a)).map(row=>[row.text,...keys.map(k=>
    fieldName(k)+"："+(cfg.list_rule?.metrics[k]?.basis==="pending"?"待确认":row[k] || "未读到"))].join(" · ")).join("\n").slice(0,4000)
}

function monitorError(error: unknown, fallback: string): string {
  if (error instanceof NewsApiError) {
    if (error.status === 401) return "资讯会话已失效，请从 TabKeep 桌面端重新打开「资讯」。"
    if (error.status < 500 && !error.message.startsWith("请求失败（HTTP")) return error.message
  } else if (error instanceof Error && !(error instanceof TypeError)) {
    return error.message
  }
  return fallback
}

type RemovalTarget = {id:string;title:string;url:string;createdAt:string;intent?:string}

export function DeleteMonitorDialog({target,onClose,onDeleted}:{
  target:RemovalTarget;onClose:()=>void;onDeleted:(id:string,message:string)=>void
}){
  const [purge,setPurge]=useState(false)
  const [submitting,setSubmitting]=useState(false)
  const [error,setError]=useState("")
  function cancel(){
    if(!submitting) onClose()
  }
  async function confirm(){
    if(submitting) return
    setSubmitting(true)
    setError("")
    try{
      await request("POST",base+"/"+encodeURIComponent(target.id)+"?action="+(purge?"purge":"delete"))
    }catch(e){
      setError(monitorError(e,"未能确认删除结果，请关闭弹窗并刷新列表。"))
      setSubmitting(false)
      return
    }
    onDeleted(target.id,purge?"已删除「"+target.title+"」及其历史资讯。":"已删除「"+target.title+"」，历史资讯已保留。")
  }
  return <ReaderDialog compact title="删除这项监控？" onClose={cancel}
    footer={<>
      <button type="button" disabled={submitting} onClick={cancel}>取消</button>
      <button type="button" className="watch-confirm-delete" disabled={submitting} onClick={()=>void confirm()}>
        {submitting?"正在删除…":purge?"删除监控和历史资讯":"删除监控"}
      </button>
    </>}>
    <div className="watch-delete">
      <div className="watch-delete-target">
        <strong>{target.title}</strong>
        {target.intent && <span>{target.intent}</span>}
        <small>{target.url}</small>
        {target.createdAt && <small>创建于 {date(target.createdAt)}</small>}
      </div>
      <p>将停止检查并删除这项监控的设置、版本和记录。其他监控不受影响。</p>
      <label><input type="checkbox" disabled={submitting} checked={purge}
        onChange={e=>setPurge(e.target.checked)}/>同时删除这项监控的历史资讯</label>
      <small aria-live="polite" className={purge?"is-danger":""}>
        {purge?"删除后无法恢复。":"历史资讯仍可在「网页监控 → 已停止」中查看。"}
      </small>
      {error && <p className="is-danger" role="alert">{error}</p>}
    </div>
  </ReaderDialog>
}

export function MonitorManager({changed,background,onOpenSource}:{
  changed:(removedId?:string)=>void
  background:MonitorBackground
  onOpenSource:(id:string)=>void
}){
  const intentInput=useRef<HTMLTextAreaElement>(null)
  const [formOpen,setFormOpen]=useState(false)
  const [remove,setRemove]=useState<Task|null>(null)
  const [versionId,setVersionId]=useState("")
  const [tasks,setTasks]=useState<Task[]>([])
  const [cfg,set]=useState<Config>({...defaults,list_rule:null})
  const [choices,setChoices]=useState<Choices>({})
  const [checksId,setChecksId]=useState("")
  const [editing,edit]=useState("")
  const [rows,preview]=useState<Row[]>([])
  const [history,show]=useState<Version[]>([])
  const [eventHistory,showEvents]=useState<Record<string,MonitorEvent[]>>({})
  const [scopeMessage,scopeSay]=useState("")
  const [message,say]=useState("")
  const [busy,lock]=useState(false)
  const [opened,open]=useState(false)
  const [reset,rebuild]=useState(false)
  const [listError, setListError] = useState("")
  const [loaded, setLoaded] = useState(false)
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    if (!opened || formOpen || busy || remove) return
    let cancelled = false
    let timer: number | undefined
    let failures = 0
    async function reload() {
      let delay = 15000
      try {
        const items = await request<Task[]>("GET", base)
        if (cancelled) return
        setTasks(items)
        setLoaded(true)
        setListError("")
        failures = 0
      } catch (error) {
        if (cancelled) return
        // 重载间隙仅重试读取列表，避免重复提交检查、保存和删除操作。
        const transient = error instanceof TypeError || (error instanceof NewsApiError && error.status >= 500)
        failures++
        if (transient && failures <= 2) delay = failures * 1500
        if (!transient || failures >= 2) {
          setListError(monitorError(error, "暂时无法刷新监控列表，请确认 TabKeep 正在运行。"))
        }
        if (!transient) return
      }
      timer = window.setTimeout(reload, delay)
    }
    void reload()
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [opened, formOpen, busy, refresh, remove])
  function update(patch:Partial<Config>){
    if(editing && !cfg.client && ((patch.intent!==undefined && cfg.intelligent) || patch.intelligent===true)) rebuild(true)
    if(patch.intelligent===false && newBase) patch={...patch,list_fields:null,list_rule:null}
    set({...cfg,...patch})
    if(Object.keys(patch).some(k=>["url","intent","intelligent","mode","selector","ignore"].includes(k))){
      preview([]);scopeSay("");setChoices({})
    }
    say("")}
  function start(t?:Task){
    background.refresh()
    edit(t?.id || "")
    set(t?{...defaults,...t.config,intelligent:Boolean(t.config.intelligent)}:{...defaults,list_rule:null})
    setChoices({}); setChecksId("");showEvents({})
    preview([]);show([]);say("");rebuild(false)
    scopeSay("")
    setFormOpen(true)
  }
  function refine(t:Task,event:MonitorEvent){
    start(t)
    if(!t.config.client) rebuild(true)
    const suffix="\n以后忽略："
    if(t.config.intent.length+suffix.length<1000) set({...defaults,...t.config,intent:t.config.intent+suffix})
    say("针对「"+event.title+"」，在关注内容中补充要忽略的变化，保存后生效。")
    requestAnimationFrame(()=>{
      const input=intentInput.current
      input?.focus()
      input?.setSelectionRange(input.value.length,input.value.length)
    })
  }
  async function chooseColumn(key:string,index:number){
    if(!cfg.list_rule) return
    const column:Column={...choices[key][index].column,basis:"user"}
    const next={...cfg,list_rule:{...cfg.list_rule,metrics:{...cfg.list_rule.metrics,[key]:column}}}
    lock(true);say("")
    try{
      const items=await request<Row[]>("POST",base+"/preview",next)
      if(!items.length) throw Error("没有读到对应的数值")
      set(next);preview(items)
    }catch(e){say(monitorError(e,"未能读取这一列，请重新选择。"))}
    finally{lock(false)}
  }
  async function run(action:string,id=editing,ids?:string[]){
    lock(true);say("")
    try{
      if(action==="history"){
        setChecksId("");showEvents({})
        if(versionId===id && history.length){setVersionId("");show([]);return}
        setVersionId(id);show([])
        show(await request<Version[]>("GET",base+"/"+id))
        return
      }
      if(action==="preview"){
        preview(await request<Row[]>("POST",base+"/preview",cfg))
        return
      }
      if(action==="plan"){
        const result=await request<{selector:string;scope_label:string;mode:string;name:string;reason:string;keywords:string[];rows:Row[];list_fields:string[]|null;list_rule:Config["list_rule"];metric_choices?:Choices}>("POST",base+"/plan",{
          url:cfg.url,title:cfg.name,intent:cfg.intent,ignore:cfg.ignore,
        })
        if(!result.rows?.length) throw Error("未读到有效内容，请用悬浮球选择监控区域。")
        set({...cfg,selector:result.selector || cfg.selector,mode:result.mode,list_fields:result.list_fields,list_rule:result.list_rule, name:result.name || cfg.name,include:result.keywords.join(" "),exclude:"",every:false,intelligent:true})
        preview(result.rows || [])
        setChoices(result.metric_choices || {})
        scopeSay(`建议范围：${result.scope_label}。${result.reason}`)
        return
      }
      if(action==="recheck"){
        const result=await request<{notified:number}>("POST",base+"/"+id+"/recheck",{ids})
        showEvents({});changed()
        say(result.notified ? "已将 "+result.notified+" 条变化补发到资讯。" : "没有需要补发的变化。")
        return
      }
      if(action==="events"){
        setChecksId("");setVersionId("")
        if(eventHistory[id]){showEvents({});return}
        const result=await request<MonitorEvent[]>("GET",base+"/"+id+"/events")
        showEvents({[id]:result})
        return
      }
      if(action==="save") await request("POST",base,{config:cfg,rows,id})
      else await request("POST",base+"/"+id+"?action="+action,action==="edit"?cfg:undefined)
      if(action==="check"){setChecksId(id);showEvents({});setVersionId("")}
      setFormOpen(false)
      setRemove(null)
      setRefresh(v=>v+1)
      say(action==="check"?"已安排检查，请稍后查看结果":"已更新")
      changed()
    }catch(e){
      const reading = action==="history" || action==="events" || action==="plan" || action==="preview"
      say(monitorError(e, reading ? "暂时无法获取内容，请稍后重试。" : "未能确认操作结果，请刷新监控列表后查看。"))
    }finally{lock(false)}
  }
  const newBase=!editing || reset
  const intervalError=!Number.isInteger(cfg.minutes) || !cfg.minutes ? "请输入 5 到 43200 之间的整数分钟。"
    : cfg.minutes<5 ? "检查间隔至少为 5 分钟。" : cfg.minutes>43200 ? "检查间隔最多为 43200 分钟。" : ""
  const blocked=busy || !!intervalError
  const pending=Object.values(cfg.list_rule?.metrics || {}).some(c=>c.basis==="pending")
  return <>
    <MonitorNotificationBatch onOpenSource={onOpenSource}/>
    <button type="button" className="reader-source-row" aria-haspopup="dialog" onClick={()=>{open(true);say("");setListError("");setFormOpen(false)}}>
      <MonitorCheck size={17} aria-hidden="true"/><span className="reader-source-name">管理网页监控</span>
    </button>
    {opened && <ReaderDialog key={formOpen?"form":"list"}
      title={formOpen?(editing?"编辑监控":"新建网页监控"):loaded?"我的监控 · "+tasks.length:"我的监控"}
      onClose={()=>{if(!busy){open(false);setRemove(null)}}}
      actions={!formOpen && <button className="primary" disabled={busy} onClick={()=>start()}><Plus size={15}/>新建监控</button>}
      footer={formOpen && <>
        <button disabled={busy} onClick={()=>{say("");setFormOpen(false)}}>取消</button>
          {newBase && rows.length>0 && cfg.intelligent && <button disabled={blocked} onClick={()=>void run("plan")}>重新分析</button>}
          {newBase && !rows.length
            ? <button className="primary" disabled={blocked || !cfg.url.trim() || (cfg.intelligent ? cfg.intent.trim().length<3 : !cfg.name.trim())} onClick={()=>void run(cfg.intelligent?"plan":"preview")}>{cfg.intelligent?"分析并预览":"预览"}</button>
            : <button className="primary" disabled={blocked || pending || !cfg.name.trim() || (cfg.intelligent && (cfg.intent.trim().length<3 || cfg.intent.trim().endsWith("以后忽略："))) || (cfg.mode==="keyword" && !cfg.include.trim())} onClick={()=>void run(newBase?"save":"edit")}>{editing?"保存修改":"确认并开始监控"}</button>}

      </>}>
      <div className="watch-dialog">
      {(busy || message) && <div role="status">{busy?"处理中…":message}</div>}
      {formOpen ?
      <fieldset disabled={busy}>
        {cfg.intelligent && cfg.mode!=="counter" && (background.mode==="off" || background.unavailable) &&
          <div className="watch-background-hint" role="status">
            <span>{background.unavailable ? "暂时无法确认后台处理状态。" : "后台处理已暂停。仍会检查网页并提醒变化，但不会用 AI 筛选提醒。"}</span>
            <button type="button" onClick={background.open}>设置后台处理</button>
          </div>}
        <label>网页地址<input disabled={!newBase || !!cfg.client} value={cfg.url} placeholder="https://" onChange={e=>update({url:e.target.value})}/></label>
        {cfg.mode==="counter" && <p>{cfg.intent}。如需更换数字或提醒条件，请在原网页用悬浮球重新选择。</p>}
        {cfg.intelligent && cfg.mode!=="counter" && <label className="watch-intent">关注内容<textarea ref={intentInput} value={cfg.intent} maxLength={1000} placeholder="例如：画师发布新作品时提醒我，忽略粉丝数变化" onChange={e=>update({intent:e.target.value})}/></label>}
        <div className="watch-schedule">
        <label>检查间隔（分钟）<input type="number" min="5" max="43200" step="1" required list="intervals" aria-invalid={!!intervalError} aria-describedby="watch-interval-error" value={cfg.minutes || ""} onChange={e=>update({minutes:Number(e.target.value)})}/></label>
        <datalist id="intervals">{[5,15,30,60,360,720,1440].map(n=><option key={n} value={n}/>)}</datalist>
        <label><input type="checkbox" checked={cfg.notify} onChange={e=>update({notify:e.target.checked})}/>系统通知</label>
        </div>
        <div id="watch-interval-error" role="alert">{intervalError}</div>
        <details key={editing || "new"} ><summary>{cfg.intelligent?"更多选项":"手动设置"}</summary>
        {cfg.mode!=="counter" && <label><input type="checkbox" checked={cfg.intelligent} onChange={e=>update({intelligent:e.target.checked,...(e.target.checked?{exclude:"",every:false,include:cfg.mode==="keyword"?cfg.include:"",...(newBase?{ignore:""}:{})}:{})})}/>智能判断是否值得提醒</label>}
        <label>名称<input placeholder={cfg.intelligent?"自动生成":"请填写名称"} value={cfg.name} onChange={e=>update({name:e.target.value})}/></label>
        {!cfg.intelligent && <>
        <label>提醒条件<select disabled={!newBase} value={cfg.mode} onChange={e=>update({mode:e.target.value})}>
          <option value="text">文字变化</option><option value="list">新增条目</option><option value="keyword">关键词命中</option></select></label>
        <label>关键词<input placeholder="用空格分隔" value={cfg.include} onChange={e=>update({include:e.target.value})}/></label>
          <label>区域选择器<input disabled={!newBase} value={cfg.selector} onChange={e=>update({selector:e.target.value})}/></label>
          <label>忽略选择器<input disabled={!newBase} value={cfg.ignore} onChange={e=>update({ignore:e.target.value})}/></label>
          <label>排除词<input value={cfg.exclude} onChange={e=>update({exclude:e.target.value})}/></label>
          <label><input type="checkbox" checked={cfg.every} onChange={e=>update({every:e.target.checked})}/>匹配全部关键词</label>
          <label><input type="checkbox" checked={cfg.twice} onChange={e=>update({twice:e.target.checked})}/>连续两次确认变化</label>
        </>}
        {editing && !cfg.client && !reset && <button onClick={()=>rebuild(true)}>重新分析监控范围</button>}
        </details>
        {cfg.intelligent && cfg.mode!=="counter" && <small>点击「分析并预览」会将内容片段发给已配置的模型。登录或动态网页请用悬浮球选择区域。</small>}
        {editing && reset && <small>保存后将以本次预览为起点，重建监控版本。</small>}
        {cfg.client && cfg.intelligent && <small>如需更换跟踪的条目或字段，请在原网页用悬浮球重新分析选区。</small>}
        {rows.length>0 && <strong>{cfg.name} · {cfg.mode==="list"?`识别到 ${rows.length} 条`:cfg.mode==="keyword"?"匹配关键词":"跟踪文字变化"}</strong>}
        {scopeMessage && <small>{scopeMessage}</small>}
        {rows.length>0 && cfg.intelligent && cfg.list_fields?.length ? <small>关注：{cfg.list_fields.map(fieldName).join("、")}</small> : null}
        {rows.length>0 && Object.entries(choices).map(([key,columns])=>{
          const current=cfg.list_rule?.metrics[key]
          const selected=current?.basis==="user"?columns.findIndex(c=>c.column.path.join("/")===current.path.join("/") && c.column.adjacent===current.adjacent):-1
          return <label key={key}>请核对「{fieldName(key)}」的数值
            <select value={selected} onChange={e=>void chooseColumn(key,Number(e.target.value))}>
              <option disabled value={-1}>请选择网页上对应的一列</option>
              {columns.map((c,i)=><option key={i} value={i}>第 {i+1} 列 · {c.values.join(" / ")}</option>)}
            </select>
          </label>
        })}
        {rows.length>0 && <pre>{previewRows(rows,cfg)}</pre>}
      </fieldset>
      : <>
      <MonitorNotificationSettings/>
      {listError && <div className="watch-background-hint" role="alert">
        <span>{listError}</span>
        <button type="button" disabled={busy} onClick={()=>{setListError("");setRefresh(v=>v+1)}}>重新加载</button>
      </div>}
      {!loaded && !listError && <div role="status">正在加载监控列表…</div>}
      {loaded && !listError && !tasks.length && !busy && <div className="watch-empty">暂无监控，点击「新建监控」添加关注的网页。</div>}
      {tasks.map(t=>{
        const warning=t.binding_warning || ""
        const pendingCount=t.detected-t.notified-t.ignored
        return <article key={t.id}>
        <div className="watch-title"><a target="_blank" rel="noreferrer" href={t.config.url}>{t.config.name}</a><span>{t.paused?"已暂停":t.expires*1000>Date.now()?"正在检查":t.due*1000<=Date.now()?(t.config.client?"等待浏览器":"等待检查"):"下次 "+date(t.due*1000)}</span></div>
        <small>{new URL(t.config.url).hostname} · 每 {t.config.minutes} 分钟{t.last_checked_at && " · 上次检查 "+date(t.last_checked_at)}</small>
        {t.config.intent && <p>{t.config.intent}</p>}
        {t.config.intelligent && t.detected!=null && <div className="watch-counts">
          <span>检测到 {t.detected} 条变化</span><span>已提醒 {t.notified}</span><span>已忽略 {t.ignored}</span>
          {pendingCount>0 && <span>待处理 {pendingCount}</span>}
        </div>}
        {warning && <p className="watch-warning">{warning}</p>}
        {t.created_at && (warning || tasks.some(other=>other.id!==t.id && other.config.name===t.config.name)) &&
          <small>创建于 {date(t.created_at)}</small>}
        {t.config.intelligent && t.config.list_fields?.length ? <small>关注：{t.config.list_fields.map(fieldName).join("、")}</small> : null}
        {!!t.confirming && !t.paused && !t.last_error && <small>发现变化，正在等待再次检查。</small>}
        {t.last_error && <p>{t.last_error}</p>}
        {Object.values(t.config.list_rule?.metrics || {}).some(c=>c.basis===undefined) && t.config.client &&
          <small>旧规则尚未核对字段。请在原网页用悬浮球选择「更多选项」中的现有监控，重新分析并核对数值。</small>}
        <div className="watch-actions">
        <button disabled={busy || !!t.paused} onClick={()=>void run("check",t.id)}>立即检查</button>
        <button disabled={busy} aria-expanded={checksId===t.id} onClick={()=>{setChecksId(checksId===t.id?"":t.id);showEvents({});setVersionId("")}}>检查记录</button>
        {t.config.intelligent && <button disabled={busy} aria-expanded={!!eventHistory[t.id]} onClick={()=>void run("events",t.id)}>变化记录</button>}
        <button disabled={busy} onClick={()=>start(t)}>编辑</button>
        <button type="button" className="danger watch-delete-action" disabled={busy} aria-haspopup="dialog"
          aria-label={`删除监控：${t.config.name}，创建于 ${date(t.created_at)}`} onClick={()=>setRemove(t)}>
          <Trash2 size={15} aria-hidden="true"/>删除监控
        </button>
        </div>
        <details className="watch-more"><summary>更多操作</summary>
        {t.last_success_at && <small>上次成功检查 · {date(t.last_success_at)}</small>}
        {t.changed && <small>最近变化 · {date(t.changed)}</small>}
        <button disabled={busy} onClick={()=>void run(t.paused?"resume":"pause",t.id)}>{t.paused?"恢复":"暂停"}</button>
        <button disabled={busy} onClick={()=>{void run("history",t.id)}}>版本</button>
        </details>
        {checksId===t.id && <CheckHistory task={t}/>}
        {eventHistory[t.id]?.length===0 && <small>暂无触发智能判断的变化。每次检查的结果可在「检查记录」中查看。</small>}
        {!!eventHistory[t.id]?.length && <>
          <small>最近 50 条变化 · 已提醒的记录不会重复发送</small>
          <Recheck task={t} events={eventHistory[t.id]} warning={warning} busy={busy} submit={ids=>void run("recheck",t.id,ids)}/>
        </>}
        {eventHistory[t.id]?.map(event=><div className="watch-event" key={event.id}>
          <strong>{event.status==="pending"?"等待判断":event.status==="accepted"?"等待汇总":event.status==="superseded"?"设置更新后跳过":event.decision==="ignore"?"已忽略":event.decision==="uncertain"?"不确定，已提醒":"已提醒"} · {event.title}</strong>
          <small>{date(event.created_at)} · {event.summary || event.reason || "等待判断"}</small>
          {event.reason && event.summary && <small>判断依据 · {event.reason}</small>}
          {event.status==="notified" && /^https?:\/\//i.test(event.url) && <a href={event.url} target="_blank" rel="noreferrer">打开原网页</a>}
          {t.config.intelligent && t.config.mode!=="counter" && event.status==="notified" && <button disabled={busy} onClick={()=>refine(t,event)}>以后忽略类似变化…</button>}
        </div>)}
        {versionId===t.id && history.map(v=><details key={v.stamp}><summary>{v.stamp?"变更前 · "+date(v.stamp*1000):"当前版本"}</summary><pre>{previewRows(v.rows,t.config)}</pre></details>)}
      </article>})}

      </>}
      </div>
    </ReaderDialog>}
    {remove && <DeleteMonitorDialog
      target={{id:remove.id,title:remove.config.name,url:remove.config.url,createdAt:remove.created_at,intent:remove.config.intent}}
      onClose={()=>setRemove(null)} onDeleted={(id,message)=>{
        setTasks(list=>list.filter(t=>t.id!==id))
        if(checksId===id) setChecksId("")
        if(versionId===id){setVersionId("");show([])}
        if(eventHistory[id]) showEvents({})
        setRemove(null)
        say(message)
        changed(id)
      }}/>}
  </>
}
