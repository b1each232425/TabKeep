import { apiFetch, NEWS_READER_URL } from "../config/api"
import { getClientId } from "./browserHistorySync"
import { checking } from "./watchTabs"
import { captureMetrics } from "./watchCapture"

type Job = { id:string; token:string; config:{url:string} }
async function post(path:string, data:unknown) {
  const res = await apiFetch("/news/"+path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(data)})
  if(!res.ok) {
    const detail = (await res.json().catch(()=>null))?.detail
    if(typeof detail==="string") throw Error(detail)
    if(Array.isArray(detail)){
      const field=detail[0]?.loc?.at(-1)
      if(field==="minutes") throw Error("检查间隔须为 5 到 43200 分钟的整数。")
      if(field==="name") throw Error("请在更多选项中填写监控名称，最多 200 个字符。")
      if(field==="include" || field==="exclude") throw Error("关键词和排除词各不能超过 500 个字符。")
      throw Error("无法读取监控内容，请缩小选区后重新分析。")
    }
    throw Error("监控请求失败，请稍后重试（HTTP "+res.status+"）。")
  }
  return res.json()
}

chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
  if(msg.type==="WATCH_CAPTURE" || msg.type==="WATCH_IDENTIFY"){
    if(!sender.tab?.active || sender.tab.incognito || sender.frameId!==0 || !sender.url ||
       !/^https?:\/\//i.test(sender.url) || sender.url!==sender.tab.url) return
    if(msg.type==="WATCH_CAPTURE"){
      void captureMetrics(sender,msg.payload).then(image=>reply({image}))
        .catch(()=>reply({error:"无法截取指标，请让数字完整显示在当前窗口，或手动选择。"}))
    }else{
      void post("monitor-worker/identify-metric",msg.payload).then(reply)
        .catch(()=>reply({error:"图片识别未成功，请确认模型支持图片，或手动选择。"}))
    }
    return true
  }
  if(msg.type==="WATCH_BACKGROUND" && sender.tab && !sender.tab.incognito){
    void apiFetch("/news/background").then(async res=>{
      if(!res.ok) return null
      const {mode}=await res.json()
      return {mode}
    }).then(reply).catch(()=>reply(null))
    return true
  }
  if(msg.type==="WATCH_PREVIEW" && sender.tab && !sender.tab.incognito){
    void post("monitor-worker/preview",msg.payload).then(reply).catch(e=>reply({error:String(e)}))
    return true
  }
  if(msg.type==="WATCH_LIST"){
    void getClientId().then(client=>apiFetch("/news/monitors").then(async res=>{
      if(!res.ok) throw Error("无法读取监控列表")
      return res.json()
    }).then((items:any[])=>items.filter(item=>item.config?.client===client))).then(reply).catch(e=>reply({error:String(e)}))
    return true
  }
  if(msg.type==="WATCH_PLAN" && sender.tab && !sender.tab.incognito){
    void getClientId().then(client=>post("monitors/plan",{...msg.payload,client}))
      .then(reply).catch(e=>reply({error:String(e)}))
    return true
  }
  if(msg.type!=="WATCH_CREATE" || !sender.tab || sender.tab.incognito) return
  void getClientId().then(client=>post("monitors",{...msg.payload,config:{...msg.payload.config,client}}))
    .then(reply).catch(e=>reply({error:String(e)}))
  return true
})

async function inspect(jobs:Job[]) {
  const url=jobs[0].config.url
  const win=(await chrome.windows.getAll({windowTypes:["normal"]})).find(w=>!w.incognito)
  if(!win) return
  const tab=await chrome.tabs.create({active:false,url:"about:blank",windowId:win.id})
  const id=tab.id!
  checking.add(id)
  const visits = (await chrome.storage.local.get("watchVisits")).watchVisits || {}
  const onUpdated = (tabId:number, change:chrome.tabs.TabChangeInfo) => {
    if (!checking.has(id) || tabId !== id || !change.url || !/^https?:\/\//i.test(change.url)) return
    const key = change.url + "|" + Date.now()
    visits[key] = Date.now()
    for (const [entry, time] of Object.entries(visits)) {
      if (typeof time !== "number" || time < Date.now() - 90 * 24 * 60 * 60 * 1000) delete visits[entry]
    }
    const keys = Object.keys(visits)
    for (const entry of keys.slice(0, Math.max(0, keys.length - 2000))) delete visits[entry]
    void chrome.storage.local.set({watchVisits:visits})
  }
  chrome.tabs.onUpdated.addListener(onUpdated)
  let taken=false
  const take=(info:chrome.tabs.TabActiveInfo)=>{
    if(info.tabId===id){
      taken=true
      checking.delete(id)
      void chrome.tabs.update(id,{muted:false}).catch(()=>{})
    }
  }
  chrome.tabs.onActivated.addListener(take)
  const start=Date.now()
  const previous=new Map<string,string>()
  const results=new Map<string,any>()
  try {
    await chrome.tabs.update(id,{muted:true})
    if(!taken) await chrome.tabs.update(id,{url})
    while(!taken && Date.now()-start<30000) {
      await new Promise(resolve=>setTimeout(resolve,1200))
      const current=await chrome.tabs.get(id)
      if(current.active){take({tabId:id,windowId:current.windowId});break}
      if(current.status!=="complete") continue
      for(const job of jobs){
        const value=await chrome.tabs.sendMessage(id,{type:"WATCH_READ",config:job.config},{frameId:0}).catch(()=>null)
        if(!value) continue
        const key=JSON.stringify(value)
        if(previous.get(job.id)===key) results.set(job.id,value)
        else results.delete(job.id)
        previous.set(job.id,key)
      }
      if(results.size===jobs.length && Date.now()-start>3500 && [...results.values()].every(v=>!v.error)) break
    }
  } finally {
    const current=await chrome.tabs.get(id).catch(()=>null)
    if(current && !taken && !current.active) await chrome.tabs.remove(id).catch(()=>{})
    chrome.tabs.onActivated.removeListener(take)
    chrome.tabs.onUpdated.removeListener(onUpdated)
    checking.delete(id)
    for(const j of jobs) {
      const value=taken?{error:"已切换至检查页面，本次跳过"}:results.get(j.id) || {error:"页面未能稳定加载"}
      await post("monitor-worker/result",{id:j.id,token:j.token,...value})
    }
  }
}

type WatchNotice = {id:string;title:string;notice:string}
type Receipt = {client:string;batch:string;token:string}

async function announce(notices:WatchNotice[], receipt?:Receipt):Promise<void>{
  if (!notices.length) return
  const first = notices[0]
  const grouped = notices.length > 1
  const id = grouped ? "watch-batch-" + (receipt?.batch ?? "all")
    : receipt ? "watch-one-" + receipt.batch + "-" + first.id : "watch-" + first.id
  const sources = new Set(notices.map(row => row.id)).size
  const names = [...new Set(notices.map(row => row.title))].slice(0, 3).join("、")
  const active = await new Promise<boolean>(resolve => {
    chrome.notifications.getAll(rows => resolve(!chrome.runtime.lastError && Object.hasOwn(rows, id)))
  })
  // 回执可能在网络中丢失。已显示的同一批次只补发回执。
  if (!active || !receipt) {
    const created = await new Promise<boolean>(resolve => {
      chrome.notifications.create(id, {
        type:"basic",iconUrl:chrome.runtime.getURL("assets/icon.png"),
        title:grouped ? "网页监控 · " + sources + " 个来源，" + notices.length + " 条提醒" : first.title,
        message:grouped ? names.slice(0, 100) + "，点击查看汇总" : first.notice,
      }, key => resolve(!chrome.runtime.lastError && key === id))
    })
    if (!created) return
  }
  if (receipt) await post("monitor-worker/ack", receipt)
}

async function tick(){
  const {jobs,notices,receipt}=await post("monitor-worker/poll?reliable=true&client="+encodeURIComponent(await getClientId()),{})
  // 通知失败不影响本轮网页检查，未确认的批次由服务端重新派发。
  await Promise.all([announce(notices,receipt).catch(()=>{}), jobs.length ? inspect(jobs) : null])
}
chrome.alarms.onAlarm.addListener(a=>{
  if(a.name==="web-monitor") void tick().catch(()=>{})
})
void chrome.alarms.get("web-monitor").then(a=>{
  if(!a) chrome.alarms.create("web-monitor",{periodInMinutes:1})
})

chrome.notifications.onClicked.addListener((notificationId)=>{
  if(!notificationId.startsWith("watch-")) return
  const batch = /^watch-batch-([a-f0-9]{32}|all)$/.exec(notificationId)?.[1]
  const sourceId = notificationId.replace(/^watch-(?:one-[a-f0-9]{32}-)?/, "")
  const query = batch ? "collection=web_monitor" + (batch === "all" ? "" : "&watchBatch=" + batch)
    : "monitor=" + encodeURIComponent(sourceId)
  void post("browser-session",{}).then(({ticket}:{ticket:string})=>chrome.tabs.create({
    url:`${NEWS_READER_URL}?${query}#ticket=${encodeURIComponent(ticket)}`,
  })).catch(()=>{})
})
