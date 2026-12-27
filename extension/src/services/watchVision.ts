import type { Capture, Clip } from "./watchCapture"

export type Example = {node:Element; value:string; rowId:number; context?:boolean}
type Slot = Clip & {index:number; value:string; node:Element}

function visibleSlot(target:Element, example:Example, index:number):Slot|null {
  const {node,value}=example
  if(!node.isConnected || !target.contains(node) || !/^[\d,.]+(?:[万亿kKmM])?$/.test(value) ||
     value.length>30 || node.closest("input,textarea,select,[contenteditable=true]")) return null
  const bounds=target.getBoundingClientRect()
  const r=node.getBoundingClientRect()
  if(!r.width || !r.height || r.height>60 || r.width>180 ||
     r.left<Math.max(0,bounds.left) || r.right>Math.min(innerWidth,bounds.right) ||
     r.top<Math.max(0,bounds.top) || r.bottom>Math.min(innerHeight,bounds.bottom)) return null
  const point=target.getRootNode() as Document | ShadowRoot
  const over=point.elementFromPoint(r.left+r.width/2,r.top+r.height/2)
  if(!over || (!node.contains(over) && !over.contains(node))) return null
  // 单值候选保留相邻标签与上方说明，蓝框标出本次候选，避免把旁边的数当成目标。
  if(example.context){
    const x=Math.ceil(Math.max(0,bounds.left,r.left-90))
    const y=Math.ceil(Math.max(0,bounds.top,r.top-Math.min(32,80-r.height)))
    const w=Math.floor(Math.min(innerWidth,bounds.right,r.right+40,x+280))-x
    const h=Math.floor(Math.min(innerHeight,bounds.bottom,r.bottom+6,y+84))-y
    const left=Math.max(0,r.left-x), top=Math.max(0,r.top-y)
    if(w<=left || h<=top) return null
    return {x,y,w,h,index,value,node,focus:{left,top,width:Math.min(w-left,r.width),height:Math.min(h-top,r.height)}}
  }
  // 数字和图标可能分别位于相邻节点，保留左侧一小段，但绝不越过选区。
  const extra=node.querySelector("svg,img,i") ? 0 : Math.min(34,180-r.width)
  const x=Math.ceil(Math.max(0,bounds.left,r.left-extra))
  const y=Math.ceil(Math.max(0,bounds.top,r.top-4))
  const w=Math.floor(Math.min(innerWidth,bounds.right,r.right+3,x+180))-x
  const h=Math.floor(Math.min(innerHeight,bounds.bottom,r.bottom+4,y+60))-y
  return w>0 && h>0 ? {x,y,w,h,index,value,node} : null
}

async function ask<T>(type:string,payload:unknown,timeout:number):Promise<T> {
  let timer:ReturnType<typeof setTimeout>|undefined
  try {
    const response=await Promise.race([chrome.runtime.sendMessage({type,payload}),
      new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error("识别超时，请手动选择。")),timeout)})])
    if(!response || response.error) throw Error(response?.error || "请重新加载扩展后刷新网页。")
    return response
  } finally { clearTimeout(timer) }
}

export function addVisualChoice(panel:HTMLElement, host:HTMLElement, target:Element, key:string, name:string,
  pick:HTMLSelectElement, columns:Example[][], signal:AbortSignal, current:()=>boolean, read:(node:Element)=>string) {
  const single=!!columns[0]?.[0]?.context
  const action=document.createElement("button")
  const message=document.createElement("div")
  message.setAttribute("role","status")
  message.style.cssText="font-size:13px;color:#435d74"
  const img=document.createElement("img")
  img.alt="将发送给模型的编号指标截图"
  img.style.width="100%"
  const markers=document.createElement("div")
  const root=panel.getRootNode() as ShadowRoot
  root.append(markers)
  signal.addEventListener("abort",()=>markers.remove(),{once:true})
  const paint=()=>{
    markers.replaceChildren()
    if(single) return
    if(!current() || !pick.value) return
    let count=0
    for(const example of columns[Number(pick.value)]){
      if(count===3) break
      if(!visibleSlot(target,example,0) || read(example.node)!==example.value) continue
      const r=example.node.getBoundingClientRect()
      const mark=document.createElement("span")
      mark.style.cssText="position:fixed;pointer-events:none;z-index:2147483646;outline:2px solid #116fba;border-radius:4px;background:#1683dd24;"
        +"left:"+r.x+"px;top:"+r.y+"px;width:"+r.width+"px;height:"+r.height+"px"
      markers.append(mark)
      count++
    }
  }
  window.addEventListener("scroll",paint,{signal,capture:true})
  window.addEventListener("resize",paint,{signal})
  panel.append(action,img,message)
  let slots:Slot[]=[]
  const unchanged=({node,value}:Slot)=>node.isConnected && target.contains(node) && read(node)===value
  let revision=0
  const valid=()=>!signal.aborted && current() && panel.isConnected
  function reset(text=""){
    revision++
    img.removeAttribute("src")
    img.hidden=true
    action.textContent="用图标识别"+name
    action.disabled=false
    slots=[]
    message.textContent=text
    paint()
  }
  reset()
  pick.addEventListener("change",()=>reset(),{signal})
  // 只在同一条目内横向比较，避免把不同条目的数值拼成一条记录。
  const byRow=new Map<number,Map<number,Example>>()
  columns.forEach((examples,index)=>{
    for(const example of examples){
      if(!byRow.has(example.rowId)) byRow.set(example.rowId,new Map())
      byRow.get(example.rowId)!.set(index,example)
    }
  })
  function locate():Slot[]{
    const found:Slot[]=[]
    const limit=columns.length<=14 ? 2 : 1
    for(const row of byRow.values()){
      if(row.size!==columns.length) continue
      const group:Slot[]=[]
      for(const [index,example] of row){
        const slot=visibleSlot(target,example,index)
        if(single && !slot) continue
        if(!slot || read(example.node)!==example.value){
          if(single) throw Error("数字已变化，请重新分析。")
          break
        }
        group.push(slot)
      }
      if(single || group.length===columns.length) found.push(...group)
      if(found.length===limit*columns.length) break
    }
    return found
  }
  action.onclick=async()=>{
    if(!valid() || action.disabled) return
    const run=++revision
    const active=()=>valid() && revision===run
    action.disabled=true
    try {
      if(img.hidden){
        action.textContent="正在截取图标…"
        const view=window.visualViewport
        if(document.visibilityState!=="visible" || (view && view.scale!==1))
          throw Error("请在当前网页恢复正常缩放后再试。")
        // 隐藏扩展面板和高亮，避免遮住网页指标。
        const previous=host.style.visibility
        let image:string
        try {
          host.style.visibility="hidden"
          await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())))
          if(!active()) return
          slots=locate()
          if(!slots.length) throw Error(single?"请将目标数字滚动到当前窗口，或直接点击数字。":"请让同一条目的所有候选数字完整显示，或手动选择。")
          const capture:Capture={width:innerWidth,height:innerHeight,clips:slots.map(({x,y,w,h,focus})=>({x,y,w,h,focus}))}
          image=(await ask<{image:string}>("WATCH_CAPTURE",capture,5500)).image
          if(!active()) return
          const latest=locate()
          if(innerWidth!==capture.width || innerHeight!==capture.height || latest.length!==slots.length || slots.some((s,i)=>{
            const t=latest[i]
            return !t || s.node!==t.node || s.index!==t.index || s.x!==t.x || s.y!==t.y || s.w!==t.w || s.h!==t.h || JSON.stringify(s.focus)!==JSON.stringify(t.focus)
          }))
            throw Error("页面发生变化，请重新截取。")
        } finally { host.style.visibility=previous }
        if(!image?.startsWith("data:image/png;base64,")) throw Error("无法读取截图，请手动选择。")
        img.src=image
        await img.decode()
        if(!active()) return
        img.hidden=false
        action.textContent="发送上图并识别"+name
        message.textContent=single?"只截取当前可见的候选项。确认后会将上图和指标名称发送给已配置的模型。":(slots.length>columns.length?"已选两条数据交叉核对。":"当前只能核对一条数据。")+"确认后只发送上图和指标名称。"
        panel.insertBefore(img,action)
        action.disabled=false
        return
      }
      if(!slots.every(unchanged)) throw Error("数字已变化，请重新分析。")
      action.textContent="正在识别图标…"
      const result=await ask<{index:number|null}>("WATCH_IDENTIFY",{field:key,image:img.src,rows:single?1:slots.length/columns.length,values:slots.map(s=>s.value)},42000)
      if(!active()) return
      const hit=result.index!=null && Number.isInteger(result.index) && result.index<columns.length ? slots[result.index] : null
      if(!hit) throw Error("未能确定对应图标，请核对网页后手动选择。")
      if(!slots.every(unchanged))
        throw Error("数字已变化，请重新分析。")
      pick.value=String(hit.index)
      pick.dispatchEvent(new CustomEvent("change",{detail:"vision"}))
      if(single) message.textContent="模型建议第 "+(hit.index+1)+" 项，请核对蓝框或手动改选。"
      else if(pick.value) message.textContent="模型建议第 "+(hit.index+1)+" 列。请核对网页蓝框中的"+name+"，选错可手动切换。"
    } catch(error) {
      if(active()) reset(error instanceof Error && /[\u4e00-\u9fff]/.test(error.message) ? error.message : "识别失败，请手动选择。")
    }
  }
}
