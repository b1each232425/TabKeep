export type Clip = { x:number; y:number; w:number; h:number; focus?:{left:number;top:number;width:number;height:number} }
export type Capture = { width:number; height:number; clips:Clip[] }

// 整张可视区截图只在扩展后台短暂存在，网页和本机服务都只能拿到编号小图。
export async function captureMetrics(sender:chrome.runtime.MessageSender, data:Capture):Promise<string> {
  const tab=sender.tab
  if(!tab?.active || tab.incognito || tab.id==null || sender.frameId!==0 ||
      !sender.url || !/^https?:\/\//i.test(sender.url) || tab.url!==sender.url)
    throw Error("请在当前网页中识别指标。")
  const {width,height,clips}=data
  if(!Number.isFinite(width) || !Number.isFinite(height) || !Array.isArray(clips) ||
     !clips.length || clips.length>28 || clips.some(({x,y,w,h,focus})=>
       ![x,y,w,h].every(Number.isFinite) || x<0 || y<0 || w<1 || w>(focus?280:180) || h<1 || h>(focus?84:60) ||
       (focus && (![focus.left,focus.top,focus.width,focus.height].every(Number.isFinite) || focus.left<0 || focus.top<0 || focus.width<=0 || focus.height<=0 || focus.left+focus.width>w || focus.top+focus.height>h)) ||
       x+w>width || y+h>height)) throw Error("请将指标滚动到屏幕内再试。")
  let changed=false
  const switchTab=({windowId}:chrome.tabs.TabActiveInfo)=>{if(windowId===tab.windowId) changed=true}
  async function verify(){
    const current=await chrome.tabs.get(tab!.id!)
    if(changed || !current.active || current.windowId!==tab!.windowId || current.url!==sender.url)
      throw Error("页面已切换，请重新截取。")
  }
  chrome.tabs.onActivated.addListener(switchTab)
  let frame:string
  try {
    await verify()
    frame=await chrome.tabs.captureVisibleTab(tab.windowId,{format:"png"})
    await verify()
  } finally {
    chrome.tabs.onActivated.removeListener(switchTab)
  }
  const bitmap=await createImageBitmap(await (await fetch(frame)).blob())
  try {
    const sx=bitmap.width/width, sy=bitmap.height/height
    if(Math.abs(sx-sy)>0.03) throw Error("页面缩放已变化，请重新截取。")
    const canvas=new OffscreenCanvas(640,88*Math.ceil(clips.length/2))
    const ctx=canvas.getContext("2d")!
    ctx.fillStyle="#fff"
    ctx.fillRect(0,0,canvas.width,canvas.height)
    ctx.font="bold 26px sans-serif"
    ctx.fillStyle="#116fba"
    clips.forEach(({x,y,w,h,focus},i)=>{
      const left=(i%2)*320, top=Math.floor(i/2)*88
      ctx.fillText(String(i+1),left+8,top+53)
      const scale=Math.min(252/w,76/h,3)
      const y0=top+44-h*scale/2
      ctx.drawImage(bitmap,x*sx,y*sy,w*sx,h*sy,left+56,y0,w*scale,h*scale)
      if(focus){
        ctx.strokeStyle="#1683dd"
        ctx.lineWidth=1.5
        ctx.strokeRect(left+56+focus.left*scale,y0+focus.top*scale,focus.width*scale,focus.height*scale)
      }
    })
    const blob=await canvas.convertToBlob({type:"image/png"})
    if(blob.size>560000) throw Error("截图过大，请手动选择。")
    const bytes=new Uint8Array(await blob.arrayBuffer())
    let binary=""
    for(let pos=0;pos<bytes.length;pos+=8192) binary+=String.fromCharCode(...bytes.subarray(pos,pos+8192))
    return "data:image/png;base64,"+btoa(binary)
  } finally {
    bitmap.close()
  }
}
