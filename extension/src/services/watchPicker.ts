import { counterIntent, readCounter, counterCandidates, type CounterRule, type Candidate } from "./watchCounter"
import { addVisualChoice, type Example } from "./watchVision"

type RuleColumn = {path:string[]; adjacent:boolean; basis?:""|"label"|"pending"|"user"|"vision"}
type ListRule = {parent:string[]; item:string; title:RuleColumn; link?:RuleColumn|null; nested?:boolean; prefix?:string; title_label?:string; metrics:Record<string,RuleColumn>}
type Region = { url:string; selector:string; ignore:string; mode:string; counter?:CounterRule|null; intelligent?:boolean; list_rule?:ListRule|null }

function cleanRegion(copy:Element,keepMetadata:boolean) {
  copy.querySelectorAll("script,style,template,noscript,nav,footer,[hidden],#tabkeep-floating-actions-host,[data-tk-watch],.tktranslator-translation").forEach(node=>{
    if(keepMetadata && node.matches("footer:not([hidden])") && node.closest("article,li")) return
    node.remove()
  })
}

// 仅在首次分析时向本机传递选区结构。去掉真实链接和表单内容，保留定位所需的结构信息。
function describeRegion(element:Element):string {
  const root=element.cloneNode(true) as Element
  // SVG 清空前只保留指标名称，不发送图形、地址和完整提示。
  const counter=/浏览|阅读|閲覧|表示回数|播放|再生|图片数|张数|页数|枚数|评论|评论数|回复|点赞|收藏|下载|ブックマーク|いいね|コメント|ダウンロード|(?<![a-z])(?:views?|eye|visibility|reads?|plays?|images?|pictures?|pages?|layers?|gallery|photos?|bookmarks?|favou?rites?|saves?|comments?|replies|likes?|thumbs?[-_]up|downloads?)(?![a-z])/i
  for(const node of Array.from(root.querySelectorAll("svg,img,i,[aria-label],[title],[data-icon],[data-testid]"))){
    const use=node.localName==="svg" ? node.querySelector("use") : null
    const hints=["aria-label","title","alt","data-icon","data-testid"].map(k=>node.getAttribute(k))
    if(node.localName==="svg") hints.push(node.querySelector("title")?.textContent || "",(use?.getAttribute("href") || use?.getAttribute("xlink:href") || "").split("#").pop() || "")
    const name=hints.join(" ").replace(/([a-z])([A-Z])/g,"$1 $2").match(counter)?.[0]
    if(name) node.setAttribute("aria-label",name)
    else node.removeAttribute("aria-label")
  }
  root.querySelectorAll("input,textarea,select,script,style,template,noscript,iframe,svg,object").forEach(node=>node.replaceChildren())
  const keep=new Set(["class","datetime","data-price","data-label","itemprop","colspan"])
  for(const node of [root,...Array.from(root.querySelectorAll("*"))]){
    const hint=node.getAttribute("aria-label")?.match(counter)?.[0]
    for(const attr of Array.from(node.attributes)){
      if(attr.name==="href" && node.localName==="a") node.setAttribute("href","#")
      else if(!keep.has(attr.name)) node.removeAttribute(attr.name)
    }
    if(hint) node.setAttribute("aria-label",hint)
  }
  const comments=document.createTreeWalker(root,NodeFilter.SHOW_COMMENT)
  const remove:Node[]=[]
  while(comments.nextNode()) remove.push(comments.currentNode)
  remove.forEach(node=>node.parentNode?.removeChild(node))
  let fragment=root.outerHTML
  if(fragment.length>300000){
    // 大列表只缩减分析副本的重复行。预览和定时检查始终读取完整选区。
    for(const parent of [root,...Array.from(root.querySelectorAll("*"))]){
      if(parent.childElementCount<12 || !root.contains(parent)) continue
      const counts=new Map<string,number>()
      for(const child of Array.from(parent.children)){
        if(!child.matches("article,li,tr,dt,dd,a,div,section")) continue
        const key=child.localName+"."+ (child.classList[0] || "")
        const count=(counts.get(key) || 0)+1
        counts.set(key,count)
        if(count>6) child.remove()
      }
    }
    fragment=root.outerHTML
  }
  return fragment.length<=300000 ? fragment : ""
}

// 与本机服务的逐层定位规则一致。限制在选区内，不执行模型提供的选择器。
function ruleChildren(root:Element,step:string,nested=false):Element[] {
  const [token,position]=step.split(":")
  const [tag,...names]=token.split(".")
  const matches=Array.from(nested ? root.getElementsByTagName(tag) : root.children).filter(node=>node.localName===tag && names.every(name=>node.classList.contains(name)))
  return position ? matches.slice(Number(position)-1,Number(position)) : matches
}

function ruleNode(root:Element|null,path:string[]):Element|null {
  let node=root
  for(const step of path){
    if(!node) return null
    const children=ruleChildren(node,step)
    node=children.length===1?children[0]:null
  }
  return node
}

function ruleValue(node:Element|null):string {
  if(!node) return ""
  if(node.getAttribute("datetime")) return node.getAttribute("datetime")!
  if(node.getAttribute("data-price")) return node.getAttribute("data-price")!
  const walker=document.createTreeWalker(node,NodeFilter.SHOW_TEXT)
  const parts:string[]=[]
  while(walker.nextNode()){
    if(!walker.currentNode.parentElement?.closest("svg")) parts.push(walker.currentNode.textContent || "")
  }
  return parts.join(" ").replace(/\s+/g," ").trim()
}

function collectRule(root:Element,rule:ListRule,visit?:(row:ListRow,key:string,node:Element)=>void):ListRow[] {
  const parent=ruleNode(root,rule.parent)
  const output:ListRow[]=[]
  for(const item of parent ? ruleChildren(parent,rule.item,rule.nested) : []){
    const field=(col:RuleColumn)=>ruleNode(col.adjacent?item.nextElementSibling:item,col.path)
    const title=field(rule.title)
    let text=ruleValue(title)
    if(rule.title_label && text.startsWith(rule.title_label)) text=text.slice(rule.title_label.length).trim()
    if(!title || !text || !text.startsWith(rule.prefix || "")) continue
    const source=rule.link ? field(rule.link) : title
    const link=source?.matches("a[href]") ? source as HTMLAnchorElement : source?.querySelector<HTMLAnchorElement>("a[href]")
    if(rule.link && !link?.getAttribute("href")) continue
    const row:ListRow={text,url:link?.href || "",id:""}
    for(const [name,col] of Object.entries(rule.metrics)){
      const node=field(col)
      const value=ruleValue(node)
      if(node && value){
        row[name]=value.slice(0,100)
        visit?.(row,name,node)
      }
    }
    output.push(row)
    if(output.length>3000) break
  }
  if(!output.length || Object.keys(rule.metrics).some(key=>!output.some(row=>row[key])))
    throw Error("未找到原来的条目或字段，请重新分析监控范围。")
  return output
}
const fieldNames: Record<string,string> = {new_item:"新增条目",title:"标题",comments:"评论数",likes:"点赞数",bookmarks:"收藏数",price:"价格",published:"发布时间"}
type ListRow = {text:string; url:string; id:string} & Record<string,string>
function fieldName(field:string):string {
  return fieldNames[field] || field.replace(/^field:/,"")
}

function putField(row:ListRow, label:string, raw:string) {
  const name=label.trim().replace(/[:：]$/,"").trim()
  const value=raw.replace(/\s+/g," ").trim().slice(0,100)
  if(!value || !/^[\p{L}\p{N}_][\p{L}\p{N}_ .()（）%/-]{0,31}$/u.test(name) || Object.keys(row).length>=27) return
  row["field:"+name] ??= value
}

// 只传递选区里的可见文字、链接和字段，标签如何归并由本机服务统一决定。
function collectList(root:Element, limit=3001):ListRow[] {
  const rows:ListRow[]=[]
  const consumed=new Set<Element>()
  const tables=root.matches("table") ? [root] : Array.from(root.querySelectorAll("table"))
  for(const table of tables){
    const headers=Array.from(table.querySelector("tr")?.querySelectorAll(":scope > th") || [],cell=>cell.textContent?.trim() || "")
    if(headers.length<2) continue
    for(const tr of Array.from(table.querySelectorAll("tr")).slice(1)){
      const cells=Array.from(tr.querySelectorAll(":scope > td,:scope > th"))
      if(cells.length!==headers.length || tr.closest("table")!==table) continue
      const link=tr.querySelector<HTMLAnchorElement>('a[href]:not([href^="#"])')
      const text=(link || cells[0]).textContent?.trim()
      if(!text) continue
      const row:ListRow={text,url:link?.href || "",id:""}
      cells.forEach((cell,i)=>{
        if(link ? !cell.contains(link) : i!==0) putField(row,headers[i],cell.textContent || "")
      })
      consumed.add(tr)
      rows.push(row)
      if(rows.length>=limit) return rows
    }
  }
  for(const a of root.querySelectorAll<HTMLAnchorElement>('a[href]:not([href^="#"])')){
    const tr=a.closest("tr")
    const text=a.textContent?.trim()
    if(!text || (tr && consumed.has(tr))) continue
    const row:ListRow={text,url:a.href,id:a.id}
    let card:Element=a
    for(let p=a.parentElement;p;p=p.parentElement){
      if(p.matches("li,article,tr,[itemscope]") || (p.matches("div") && (p===root || (p.parentElement?.querySelectorAll(":scope > div").length ?? 0)>1))){
        if(p.querySelectorAll("a[href]").length===1 || a.closest("h1,h2,h3,h4")) card=p
        break
      }
      if(p===root) break
    }
    for(const node of card.querySelectorAll("[itemprop],[data-price],time[datetime],[data-label],dt,[aria-label],span,p")){
      const value=node.textContent?.trim() || ""
      const label=node.getAttribute("data-label") || node.getAttribute("itemprop")
      if(node.matches("dt") && node.nextElementSibling?.matches("dd")) putField(row,value,node.nextElementSibling.textContent || "")
      else if(node.hasAttribute("data-price")) putField(row,"price",node.getAttribute("data-price") || value)
      else if(node.matches("time[datetime]")) putField(row,"published",node.getAttribute("datetime") || value)
      else if(label && !["name","url","image"].includes(label)) putField(row,label,node.getAttribute("content") || value)
      else if(!label && /^[\d,.%]+$/.test(value)) putField(row,node.getAttribute("aria-label") || "",value)
      else if(!label && node.matches("span,p") && !node.children.length && !node.closest("a")){
        const pair=value.match(/^([^:：]{1,32})[:：]\s*(.{1,100})$/)
        if(pair && !/^https?$/i.test(pair[1])) putField(row,pair[1],pair[2])
      }
    }
    rows.push(row)
    if(rows.length>=limit) break
  }
  return rows
}

function pathFor(node: Element): string {
  const root = node.getRootNode() as Document | ShadowRoot
  const prefix = root instanceof ShadowRoot ? pathFor(root.host) + " >>> " : ""
  let path = ""
  for (let el: Element | null = node; el; el = el.parentElement) {
    const id = el.id && "#" + CSS.escape(el.id)
    if (id && root.querySelectorAll(id).length === 1) return prefix + id + path
    const pos = el.parentElement ? Array.from(el.parentElement.children).indexOf(el)+1 : 1
    path = el.localName + (el.parentElement ? ":nth-child("+pos+")" : "") + path
    if (el.parentElement) path = " > " + path
  }
  return prefix + path
}

function checkAccess(url:string,region:Element) {
  const pageText=(document.body?.innerText || "").slice(0,5000)
  const blocked=Array.from(document.querySelectorAll('input[type=password],iframe[src*="captcha"]')).some(node=>{
    if(node.closest("[hidden],template,noscript")) return false
    const rect=node.getBoundingClientRect()
    if(!rect.width || !rect.height || getComputedStyle(node).visibility!=="visible") return false
    // 独立的页头登录栏不影响已显示的公开列表。选区内的表单、验证框和弹窗仍需处理。
    const form=node.closest("form")
    if(node.matches("input") && form && !region.contains(node) && !form.contains(region) &&
        !node.closest("dialog,[role=dialog],[aria-modal=true]") && region.querySelectorAll("a[href]").length>=2){
      for(let el:Element|null=node;el;el=el.parentElement){
        if(getComputedStyle(el).position==="fixed") return true
      }
      return false
    }
    return true
  })
  if (location.origin !== new URL(url).origin || blocked ||
      /\/(login|signin|captcha)(\/|$)/i.test(location.pathname) ||
      /(verify you are human|complete the security check|captcha|安全验证|人机验证|验证后继续)/i.test(pageText)) throw Error("请检查登录或验证状态")
}

function readRegion(cfg: Region) {
  let root: ParentNode = document
  let el: Element | undefined
  for (const part of cfg.selector.split(" >>> ")) {
    const found: NodeListOf<Element> = root.querySelectorAll(part)
    if (found.length !== 1) throw Error("区域已变化，请重新选择")
    el = found[0]
    root = el.shadowRoot || el
  }
  checkAccess(cfg.url,el!)
  if(cfg.mode==="counter"){
    if(!cfg.counter || new URL(cfg.url).pathname!==location.pathname) throw Error("页面或计数条件已变化，请重新选择数字。")
    return [{text:readCounter(el!,cfg.counter)}]
  }
  const copy = el!.cloneNode(true) as Element
  cleanRegion(copy,!!cfg.list_rule)
  if (cfg.ignore) copy.querySelectorAll(cfg.ignore).forEach(n=>n.remove())
  const rows = cfg.mode === "list"
    ? cfg.intelligent ? (cfg.list_rule ? collectRule(copy,cfg.list_rule) : collectList(copy)) : Array.from(copy.querySelectorAll<HTMLAnchorElement>('a[href]:not([href^="#"])')).map(a=>({
        text:a.textContent || "",url:a.href,id:a.id
      }))
    : (() => {
        const walker = document.createTreeWalker(copy, NodeFilter.SHOW_TEXT)
        const lines = []
        while (walker.nextNode()) lines.push({text:walker.currentNode.textContent || ""})
        return lines
      })()
  const clean = rows.filter(r=>r.text.trim())
  if (!clean.length) throw Error("未找到内容，请扩大区域")
  if (new Blob([JSON.stringify(clean)]).size > 204800) throw Error("请缩小区域")
  return clean
}

chrome.runtime.onMessage.addListener((msg,_,reply)=>{
  if (msg.type !== "WATCH_READ") return
  try { reply({rows:readRegion(msg.config)}) }
  catch(e) { reply({error:(e as Error).message}) }
})

type PlanResult = {
  metric_choices?:Record<string,{column:RuleColumn;values:string[]}[]>
  scope_id:string; scope_label:string; name:string; mode:string; keywords:string[]
  list_rule?:ListRule|null; list_fields?:string[]|null; reason?:string
}

// 同时限制消息通道的等待时间，避免后台页面未响应时按钮一直锁定。
async function requestAnalysis<T>(type:"WATCH_PLAN"|"WATCH_PREVIEW",payload:unknown):Promise<T> {
  const planning=type==="WATCH_PLAN"
  let timer:ReturnType<typeof setTimeout> | undefined
  try {
    const response=await Promise.race([
      chrome.runtime.sendMessage({type,payload}),
      new Promise<never>((_,reject)=>{
        timer=setTimeout(()=>reject(Error(planning?"分析超时，请缩小选区或稍后重试。":"预览超时，请检查 TabKeep 桌面端是否运行后重试。")),planning?90000:15000)
      })
    ])
    if(!response) throw Error("没有收到分析结果，请刷新网页后重试。")
    if(response.error) throw Error(String(response.error).replace(/^Error:\s*/,""))
    return response
  } finally {
    clearTimeout(timer)
  }
}

function analysisError(error:unknown):string {
  const message=error instanceof Error ? error.message : ""
  if(/context invalidated|receiving end|message (port|channel)|disconnected port/i.test(message))
    return "扩展连接已断开，请刷新网页后重新选择区域。"
  if(/failed to fetch|networkerror/i.test(message)) return "无法连接 TabKeep，请确认桌面端正在运行后重试。"
  return /[\u4e00-\u9fff]/.test(message) ? message : "无法分析这块区域，请缩小选区后重试。"
}

export function pickRegion(id = "") {
  if (document.querySelector("[data-tk-watch]")) return
  const host = document.createElement("div")
  host.dataset.tkWatch = "1"
  const ui = host.attachShadow({mode:"closed"})
  ui.innerHTML = `<style>:host{all:initial}aside,section{position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #1673c2;background:#1683dd12}section{pointer-events:auto;top:14px;right:16px;width:min(360px,88vw);max-height:86vh;overflow:auto;background:white;color:#172b43;font:14px/1.6 system-ui;padding:16px;border:1px solid #ccdbea;border-radius:12px;box-shadow:0 6px 30px #15396228}button,input,select,textarea{font:inherit;color:inherit;background:white;border:1px solid #cfdeed;border-radius:6px;padding:5px;margin:3px;max-width:95%;box-sizing:border-box}textarea{width:calc(100% - 6px);min-height:58px}button{cursor:pointer}details{margin-top:10px}summary{cursor:pointer}#analyze,#save{color:white;background:#116fba}pre{font:inherit;white-space:pre-wrap;overflow:auto;max-height:150px;background:#f2f7fc;padding:6px}</style><aside></aside><section><b>监控网页变化</b><p>点击网页选择范围。监控数值可直接点数字，也可选一片区域。截图需确认后发送，其他智能分析会将选区片段发给已配置的模型。</p>
    <div id="backgroundHint" role="status" hidden style="background:#fff7e7;color:#754809;border-radius:8px;padding:10px;margin-bottom:8px"></div>
    <textarea id="intent" maxlength="1000" placeholder="什么变化值得提醒？例如：这位画师发布新作品"></textarea>
    <style>#minutes[aria-invalid=true]{border-color:#b42318}#intervalError{color:#b42318;font-size:13px}button:disabled{opacity:.55;cursor:not-allowed}</style>
    <label>每 <input id="minutes" type="number" required min="5" max="43200" step="1" value="60" aria-describedby="intervalError" style="width:80px"> 分钟检查</label>
    <label><input id="notify" type="checkbox" checked>系统通知</label>
    <div id="intervalError" role="alert"></div>
    <details><summary>更多选项</summary>
      <select id="existing"><option value="">新建监控</option></select>
      <label><input type="checkbox" id="intelligent" checked>智能判断提醒</label>
      <br>名称<input id="name" aria-label="名称">
      <br><button id="body">整页</button><button id="up">扩大</button><button id="down">缩小</button><button id="list">推荐列表</button>
      <div id="rules"><select id="mode"><option value="text">文字变化</option><option value="list">新增或更新列表项</option><option value="keyword">关键词命中</option></select>
      <input id="include" placeholder="关键词，空格分隔"><input id="exclude" placeholder="排除词"><input id="ignore" placeholder="忽略区域 CSS 选择器">
      <br><label><input type="checkbox" id="every">匹配全部关键词</label><br><label><input type="checkbox" id="twice">连续两次确认</label></div>
    </details><pre></pre><button id="exit">取消</button><button id="analyze">分析并预览</button><button hidden id="save">确认并开始监控</button></section>`
  document.documentElement.append(host)
  const get = (key:string)=>ui.querySelector<HTMLInputElement>("#"+key)!
  const preview = ui.querySelector("pre")!
  const choicesPanel=document.createElement("div")
  let visuals:AbortController|undefined
  preview.before(choicesPanel)
  const analyze=ui.querySelector<HTMLButtonElement>("#analyze")!
  const minutes=get("minutes")
  let analyzing=false
  let saving=false
  preview.setAttribute("role","status")
  let revision=0
  function progress(label:string,message:string){
    analyzing=true
    minutes.disabled=true
    analyze.disabled=true
    analyze.textContent=label
    preview.textContent=message
    preview.scrollTop=0
  }
  function finishAnalysis(){
    analyzing=false
    minutes.disabled=false
    syncActions()
    analyze.textContent="分析并预览"
    preview.scrollTop=0
  }
  const box = ui.querySelector("aside")!
  get("name").value = (document.title.trim() || location.hostname).slice(0,200)
  const savedConfigs = new Map<string,any>()
  void chrome.runtime.sendMessage({type:"WATCH_LIST"}).then((items:any[])=>{
    if(!Array.isArray(items)) return
    for(const item of items){
      savedConfigs.set(item.id,item.config)
      const option=document.createElement("option")
      option.value=item.id
      option.textContent=`更新「${item.config.name}」`
      ui.querySelector("#existing")!.append(option)
    }
  }).catch(()=>{})
  ui.querySelector("#existing")!.addEventListener("change",()=>{
    const saved=savedConfigs.get(get("existing").value)
    analyzed=false
    if(!saved){syncActions();return}
    get("name").value=saved.name
    get("minutes").value=String(saved.minutes)
    get("mode").value=saved.mode==="counter"?"text":saved.mode
    get("intelligent").checked=Boolean(saved.intelligent)
    get("intent").value=saved.intent || ""
    get("include").value=saved.include
    get("exclude").value=saved.exclude
    get("ignore").value=saved.ignore
    get("notify").checked=saved.notify
    get("every").checked=saved.every
    get("twice").checked=saved.twice
    syncActions()
    select(selected)
  })
  let selected: Element | null = null
  let stack: Element[] = []
  const abort = new AbortController()
  const opts = {capture:true,signal:abort.signal}
  const draw = (el:Element)=>{
    const r = el.getBoundingClientRect()
    Object.assign(box.style,{top:r.top+"px",left:r.left+"px",width:r.width+"px",height:r.height+"px"})
  }
  let counter: CounterRule | null = null
  let choosingCounter=false
  let counterUrl=""
  let listFields: string[] | null = null
  let listRule: ListRule | null = null
  const config = ()=>({url:location.href,selector:pathFor(selected!),name:get("name").value,
    list_fields:get("intelligent").checked?listFields:null,
    list_rule:get("intelligent").checked?listRule:null,
    minutes:Number(get("minutes").value),mode:counter?"counter":get("mode").value,counter,ignore:get("ignore").value,
    include:get("include").value,exclude:get("exclude").value,every:get("every").checked,
    twice:get("twice").checked,notify:get("notify").checked,
    intelligent:get("intelligent").checked,intent:get("intent").value})
  let rows: ReturnType<typeof readRegion> = []
  let analyzed=false
  const hint=get("backgroundHint")
  let statusRequest=0
  async function refreshBackground(){
    const id=++statusRequest
    const result=await chrome.runtime.sendMessage({type:"WATCH_BACKGROUND"}).catch(()=>null)
    if(abort.signal.aborted || id!==statusRequest) return
    hint.textContent=result?.mode==="off"
      ? "后台处理已暂停。仍会检查网页并提醒变化，但不会用 AI 筛选提醒。可从桌面端打开「资讯」→「后台处理」开启。"
      : result?.mode==="new" || result?.mode==="all" ? "" : "暂时无法确认后台处理状态，请在 TabKeep 资讯页查看。"
    syncActions()
  }
  function syncActions(){
    const smart=get("intelligent").checked
    hint.hidden=!smart || !!counter || !hint.textContent
    get("rules").hidden=smart
    get("intent").hidden=!smart
    get("analyze").hidden=!smart || analyzed
    get("save").hidden=smart && (!analyzed || (choosingCounter && !counter))
    if(!smart || !analyzed){
      visuals?.abort()
      choicesPanel.replaceChildren()
    }
    const invalid=!minutes.validity.valid
    minutes.setAttribute("aria-invalid",String(invalid))
    get("intervalError").textContent=invalid
      ? minutes.validity.rangeUnderflow ? "检查间隔至少为 5 分钟。"
      : minutes.validity.rangeOverflow ? "检查间隔最多为 43200 分钟。"
      : "请输入 5 到 43200 之间的整数分钟。"
      : ""
    analyze.disabled=analyzing || invalid
    get("save").disabled=saving || analyzing || invalid || (smart && (!analyzed || (choosingCounter && !counter) || (!!listRule && Object.values(listRule.metrics).some(col=>col.basis==="pending"))))
  }
  syncActions()
  void refreshBackground()
  window.addEventListener("focus",refreshBackground,{signal:abort.signal})
  function select(el:Element|null) {
    if(!el) return
    revision++
    finishAnalysis()
    listRule=null
    counter=null
    choosingCounter=false
    analyzed=false
    listFields=null
    syncActions()
    selected = el
    draw(el)
    rows = []
    try {
      rows = readRegion(config())
      preview.textContent = rows.map(r=>r.text.trim()).join("\n").slice(0,1800)
    } catch(e) { preview.textContent = (e as Error).message }
  }
  function close(){ visuals?.abort();abort.abort();host.remove() }
  window.addEventListener("keydown",e=>{ if(e.key==="Escape") close() },opts)
  window.addEventListener("scroll",()=>{if(selected) draw(selected)},opts)
  window.addEventListener("mousemove",e=>{
    const el = e.composedPath()[0]
    if(!selected && el instanceof Element && el!==host) draw(el)
  },opts)
  window.addEventListener("click",e=>{
    if(e.target===host) return
    e.preventDefault()
    e.stopImmediatePropagation()
    const el=e.composedPath()[0]
    if(el instanceof Element){stack=[];select(el)}
  },opts)
  ui.addEventListener("input",e=>{
    if(choicesPanel.contains(e.target as Node)) return
    if(e.target===get("intelligent") && get("intelligent").checked) get("ignore").value=""
    if(e.target===minutes){syncActions();return}
    if([get("notify"),get("name")].includes(e.target as HTMLInputElement)) return
    // 输入意图时不必逐字复制整个选区。已有结果或请求时仍需立即让它失效。
    if(e.target===get("intent") && !analyzed && !analyzing) return
    if([get("intent"),get("intelligent"),get("existing")].includes(e.target as HTMLInputElement)) analyzed=false
    syncActions()
    select(selected)
  })
  get("exit").onclick=close
  get("body").onclick=()=>select(document.body)
  get("up").onclick=()=>{if(selected?.parentElement){stack.push(selected);select(selected.parentElement)}}
  get("down").onclick=()=>select(stack.pop() || selected?.firstElementChild || null)
  get("list").onclick=()=>{
    let el=selected || document.querySelector("main") || document.body
    while(el.parentElement && el.querySelectorAll("a[href]").length<2) el=el.parentElement
    get("mode").value="list"
    select(el)
  }
  analyze.onclick=async()=>{
    syncActions()
    if(analyze.disabled) return
    preview.scrollTop=0
    const intent=get("intent").value.trim()
    if(intent.length<3){preview.textContent="先用一句话描述什么变化值得提醒";return}
    if(!selected){preview.textContent="请先点击并高亮要监控的区域";return}
    const original=selected
    const pageUrl=location.href
    const run=++revision
    const current=()=>!abort.signal.aborted && run===revision
    progress("正在读取…","正在读取选中的内容…")
    try{
      // 给浏览器一次绘制机会。选区较大时，复制和清理结构也可能耗时。
      await new Promise<void>(resolve=>requestAnimationFrame(()=>setTimeout(resolve,0)))
      if(!current()) return
      if(!original.isConnected || location.href!==pageUrl) throw Error("页面已更新，请重新选择区域。")
      checkAccess(pageUrl,original)
      const increment=counterIntent(intent)
      if(increment){
        const candidates=counterCandidates(original,increment)
        if(!candidates.length) throw Error("没找到单位匹配的数值。请直接点击数字，并核对价格币种或百分号。")
        const labeled=candidates.filter(c=>c.signal==="label" && !c.element.closest("del,s"))
        const initial=labeled.length===1 ? labeled[0] : candidates.length===1 && candidates[0].element.contains(original) ? candidates[0] : null
        choosingCounter=true
        analyzed=true
        const pick=document.createElement("select")
        pick.setAttribute("aria-label","选择"+increment.label)
        pick.add(new Option("选择"+increment.label,""))
        const display=(c:Candidate)=>c.unit==="%" ? c.value+"%" : c.unit+c.value
        candidates.forEach((c,i)=>pick.add(new Option((i+1)+" · "+display(c),String(i))))
        let attempt=0
        const verify=async(target?:Candidate)=>{
          const number=++attempt
          counter=null
          rows=[]
          selected=target?.element || original
          if(target){
            const rect=selected.getBoundingClientRect()
            if(rect.top<0 || rect.bottom>innerHeight || rect.left<0 || rect.right>innerWidth)
              selected.scrollIntoView({block:"center",inline:"nearest",behavior:"instant"})
          }
          draw(selected)
          syncActions()
          if(!target){
            preview.textContent="请选择对应数字，或直接点击网页上的数字后重新分析。"
            finishAnalysis()
            return
          }
          const rule={...increment,signal:target.signal,unit:target.unit}
          try{
            const proposed={...config(),counter:rule,selector:pathFor(target.element),mode:"counter",
              list_rule:null,list_fields:null,include:"",exclude:"",every:false}
            const captured=readRegion(proposed)
            progress("生成预览…","正在核对数值…")
            const items=await requestAnalysis<ListRow[]>("WATCH_PREVIEW",{config:proposed,rows:captured})
            if(!current() || number!==attempt) return
            if(location.href!==pageUrl || !target.element.isConnected || pathFor(target.element)!==proposed.selector ||
              items?.[0]?.text!==target.value || target.value!==readCounter(target.element,rule))
              throw Error("页面数值已变化，请重新选择并预览。")
            if(!items[0].condition) throw Error("请更新并重启桌面端后重新预览数值条件。")
            rows=captured
            counter=rule
            counterUrl=pageUrl
            get("mode").value="text"
            get("include").value=""
            get("exclude").value=""
            get("every").checked=false
            preview.textContent="当前"+rule.label+"："+display(target)+"\n"+items[0].condition+
              (/[万亿kKmM]/.test(target.raw)?"\n缩写按网页显示值换算，实际数值可能有舍入。":"")+
              "\n请核对蓝框，选错可直接点击其他数字重新分析。"
          }catch(error){
            if(current() && number===attempt) preview.textContent=analysisError(error)
          }finally{
            if(current() && number===attempt) finishAnalysis()
          }
        }
        if(candidates.length>1 || !initial){
          choicesPanel.append(pick)
          pick.onchange=()=>{if(current() && !saving) void verify(pick.value ? candidates[Number(pick.value)] : undefined)}
          visuals=new AbortController()
          if(!/^(数字|数值|计数|百分比)$/.test(increment.label)){
            const byNode=new Map<Element,Candidate>(candidates.map(c=>[c.element,c]))
            addVisualChoice(choicesPanel,host,original,increment.label,increment.label,pick,
              candidates.map(c=>[{node:c.element,value:c.raw,rowId:0,context:true}]),visuals.signal,
              ()=>current() && !saving && original.isConnected && location.href===pageUrl,node=>{
                const c=byNode.get(node)!
                try{return readCounter(node,{...increment,unit:c.unit,signal:c.signal})===c.value ? c.raw : ""}
                catch{return ""}
              })
          }
        }
        pick.value=initial ? String(candidates.indexOf(initial)) : ""
        await verify(initial || undefined)
        return
      }
      const elements=new Map<string,Element>()
      const choices:[string,string,Element][]=[["selected","当前选区",original]]
      const nested:[string,string][]=[["ul","列表"],["table","表格"],["[role=feed]","动态列表"],["article","正文"],["main","主要内容"],["[role=main]","主内容"],["#content","content"],["#main","main"]]
      for(const [selector,label] of nested){
        const matches=Array.from(original.querySelectorAll(selector)).filter(el=>!host.contains(el))
        if(matches.length===1 && choices.length<8) choices.push([selector,label,matches[0]])
      }
      const candidates:{id:string;label:string;text:string;links:number;samples:ListRow[]}[]=[]
      let structure=""
      const seenText=new Set<string>()
      for(const [,label,el] of choices){
        const id="scope-"+candidates.length
        const copy=el.cloneNode(true) as Element
        cleanRegion(copy,true)
        if(get("ignore").value){try{copy.querySelectorAll(get("ignore").value).forEach(n=>n.remove())}catch{preview.textContent="忽略区域格式有误";return}}
        const text=(copy as HTMLElement).innerText || copy.textContent || ""
        if(!text.trim()) continue
        const excerpt=text.replace(/\s+/g," ").slice(0,2000)
        if(seenText.has(excerpt)) continue
        if(el===original){
          structure=describeRegion(copy)
          if(!structure){preview.textContent="选区过大，请缩小到要监控的列表后再分析";return}
        }
        seenText.add(excerpt)
        candidates.push({id,label,text:excerpt,links:copy.querySelectorAll("a[href]").length,samples:collectList(copy,24)})
        elements.set(id,el)
      }
      if(!candidates.length){preview.textContent="没有找到可分析的页面区域，请手动点击选择";return}
      progress("分析中…","正在根据你的要求分析选区，请稍候…")
      const result=await requestAnalysis<PlanResult>("WATCH_PLAN",{url:location.href,title:document.title,intent,candidates,structure})
      if(!current()) return
      const target=elements.get(result.scope_id)
      if(!target?.isConnected || location.href!==pageUrl) throw Error("没有找到推荐区域，请重新选择。")
      // 预览通过后再应用规则，避免请求中途把原始标题列表当成分析结果。
      const proposed={
        ...config(),selector:pathFor(target),mode:result.mode || "text",name:result.name || get("name").value,
        list_rule:result.list_rule || null,list_fields:result.list_fields || null,
        exclude:"",every:false,include:Array.isArray(result.keywords)?result.keywords.join(" "):""
      }
      const captured=readRegion(proposed)
      const fields=proposed.list_fields
      let sample=captured.map(row=>row.text.trim())
      if(proposed.mode==="list"){
        progress("生成预览…","已读取 "+captured.length+" 条，正在核对监控内容…")
        const items=await requestAnalysis<ListRow[]>("WATCH_PREVIEW",{config:proposed,rows:captured})
        if(!current()) return
        if(!Array.isArray(items) || !items.length) throw Error("未找到可监控的条目，请重新选择区域。")
        sample=formatSamples(items)
      }
      function formatSamples(items:ListRow[]){
        const focus=(item:ListRow)=>item.text.length>=2 && intent.toLowerCase().includes(item.text.toLowerCase()) ? item.text.length : 0
        return [...items].sort((a,b)=>focus(b)-focus(a)).map(item=>[
          item.text,...(fields || []).filter(k=>k!=="title" && k!=="new_item").map(k=>
            fieldName(k)+"："+(proposed.list_rule?.metrics[k]?.basis==="pending"?"待确认":item[k] || "未读到"))
        ].join(" · "))
      }
      if(!target.isConnected || pathFor(target)!==proposed.selector || location.href!==proposed.url)
        throw Error("页面已更新，请重新选择区域。")
      selected=target
      draw(target)
      rows=captured
      listRule=proposed.list_rule
      listFields=fields
      get("exclude").value=""
      get("every").checked=false
      get("name").value=proposed.name
      get("mode").value=proposed.mode
      get("include").value=proposed.include
      analyzed=true
      syncActions()
      const labels=fields?.length ? "\n关注："+fields.map(fieldName).join("、") : ""
      const render=()=>{
        preview.textContent=`推荐范围：${result.scope_label}（${sample.length} 条）${labels}\n\n${sample.join("\n").slice(0,1500)}\n\n${result.reason || ""}`
        preview.scrollTop=0
      }
      render()
      const options=Object.entries(result.metric_choices || {})
      if(options.length && listRule){
        const rule=listRule
        visuals=new AbortController()
        // 一次读取所有候选列。额外数值只在本地用于核对，不随保存请求提交。
        const metrics:Record<string,RuleColumn>={}
        for(const [key,columns] of options) columns.forEach(({column},i)=>{metrics[key+"#"+i]=column})
        const copy=target.cloneNode(true) as Element
        // 清理前按克隆顺序映射原元素，避免忽略节点导致编号与实际位置错位。
        const originals=[target,...Array.from(target.querySelectorAll("*"))]
        const live=new WeakMap<Element,Element>()
        ;[copy,...Array.from(copy.querySelectorAll("*"))].forEach((node,i)=>live.set(node,originals[i]))
        cleanRegion(copy,true)
        if(proposed.ignore) copy.querySelectorAll(proposed.ignore).forEach(n=>n.remove())
        const nodes=new Map<ListRow,Map<string,Element>>()
        const examples=collectRule(copy,{...rule,metrics},(row,key,node)=>{
          if(!nodes.has(row)) nodes.set(row,new Map())
          const original=live.get(node)
          if(original) nodes.get(row)!.set(key,original)
        })
        const ordered=[...examples].sort((a,b)=>{
          const score=(r:ListRow)=>r.text.length>=2 && intent.toLowerCase().includes(r.text.toLowerCase()) ? r.text.length : 0
          return score(b)-score(a)
        })
        const sampleRows=ordered.slice(0,3)
        choicesPanel.textContent="请核对指标（"+sampleRows.map(r=>r.text.slice(0,25)).join("、")+"）"
        for(const [key,columns] of options){
          const label=document.createElement("label")
          label.style.display="block"
          label.textContent=fieldName(key)
          const pick=document.createElement("select")
          pick.add(new Option("请选择对应的一列",""))
          columns.forEach((_,i)=>pick.add(new Option("第 "+(i+1)+" 列 · "+sampleRows.map(r=>r[key+"#"+i] || "—").join(" / "),String(i))))
          pick.onchange=(event)=>{
            const choice=columns[Number(pick.value)]
            const basis=event instanceof CustomEvent && event.detail==="vision" ? "vision" : "user"
            rule.metrics[key]={...choice.column,basis:pick.value===""?"pending":basis}
            try{
              rows=readRegion(proposed)
              sample=formatSamples(rows as ListRow[])
              render()
            }catch(e){
              rule.metrics[key].basis="pending"
              pick.value=""
              preview.textContent=analysisError(e)
            }
            syncActions()
          }
          label.append(pick)
          choicesPanel.append(label)
          const samples=columns.map((_,i)=>{
            const examples:Example[]=[]
            const id=key+"#"+i
            for(const [rowId,row] of ordered.entries()){
              const node=nodes.get(row)?.get(id)
              if(node) examples.push({node,value:row[id],rowId})
            }
            return examples
          })
          addVisualChoice(choicesPanel,host,target,key,fieldName(key),pick,samples,visuals.signal,
            ()=>current() && target.isConnected && location.href===pageUrl,ruleValue)
        }
      }
    }catch(e){
      if(current()) preview.textContent=analysisError(e)
    }finally{
      if(current()) finishAnalysis()
    }
  }
  get("save").onclick=async()=>{
    syncActions()
    if(get("save").disabled) return
    if(!selected || !rows.length){preview.textContent="请先选择有内容的区域";return}
    if(get("intelligent").checked && get("intent").value.trim().length<3){preview.textContent="智能判断已开启，请先描述什么变化值得提醒";return}
    saving=true
    get("save").disabled=true
    try {
      const saved=config()
      if(counter && (location.href!==counterUrl || !selected.isConnected || readRegion(saved)[0].text!==rows[0].text)){
        counter=null
        analyzed=false
        syncActions()
        throw Error("数值已变化，请重新分析并预览。")
      }
      const result=await chrome.runtime.sendMessage({type:"WATCH_CREATE",payload:{config:saved,rows,id:get("existing").value || id}})
      if(result.error) throw Error(result.error)
      preview.textContent="已保存，可在资讯中管理"
      setTimeout(close,1200)
    } catch(e){preview.textContent=String(e);saving=false;syncActions()}
  }
}
