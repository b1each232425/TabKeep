// 只处理单个指标的完整条件，多个对象或复合条件仍沿用原有分析。
const metrics: Record<string, RegExp> = {
  下载量: /下载(?:量|次数|数)?|\bdownloads?\b/i,
  点赞数: /点赞数?|获赞数?|\blikes?\b|\bthumbs?-up\b/i,
  评论数: /评论数?|\bcomments?\b/i,
  回复数: /回复数?|\breplies\b|\breply\b/i,
  收藏数: /收藏[数量]?|\bbookmarks?\b|\bfavou?rites?\b/i,
  浏览量: /浏览量?|阅读量?|\bviews?\b|\breads?\b/i,
  播放量: /播放量?|\bplays?\b/i,
  粉丝数: /粉丝数?|\bfollowers?\b/i,
  价格: /价格|售价|现价|到手价|\bprice\b/i,
  好评率: /好评率|positive reviews/i,
  折扣: /折扣|\bdiscount\b/i,
  进度: /进度|\bprogress\b/i,
  星标数: /星标数?|\bstars?\b/i,
  数值: /数字|数值|计数|百分比/
}
type Intent = {label:string;step:number;op:"up"|"down"|"gt"|"lt"|"ge"|"le";unit:string}
export type CounterRule = Intent & {signal:string}

function amount(text:string) {
  const m=/^(¥|\$|€|£)?\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,6})?)([万亿kKmM]?)\s*(元|美元|%|个百分点)?$/.exec(text)
  if(!m || (m[1] && m[4])) return
  const unit=m[4]==="元"?"¥":m[4]==="美元"?"$":m[4]==="个百分点"?"%":m[1] || m[4] || ""
  // 按十进制移动小数点，避免缩写换算引入浮点误差。
  const powers:Record<string,number>={k:3,m:6,万:4,亿:8}
  const [whole,frac=""]=m[2].replace(/,/g,"").split(".")
  const shift=powers[m[3].toLowerCase()] || 0
  const digits=whole+frac.padEnd(shift,"0")
  const at=whole.length+shift
  const value=digits.slice(0,at).replace(/^0+(?=\d)/,"") + ("."+digits.slice(at)).replace(/0+$/,"").replace(/\.$/,"")
  if(value.split(".")[0].length>15) return
  return {value,unit,raw:m[2]+m[3]}
}

export function counterIntent(text:string):Intent|null {
  const input=text.normalize("NFKC").replace(/\s/g,"")
  const match=/^(?:请)?(?:帮我)?(?:监控|关注|当|如果)?(?:Steam|游戏|商品|作品|GitHub)?(?:的)?(下载次数|下载量|下载数|点赞数|获赞数|评论数|回复数|收藏量|收藏数|浏览量|阅读量|播放量|粉丝数|数字|数值|计数|价格|售价|现价|到手价|进度|好评率|折扣|百分比|星标数|Stars?)(?:每(?:累计)?(增加|增长|新增|多|涨|下降|减少|降低|降|跌)|(达到|涨到|升至|突破|超过|高于|大于|低于|小于|跌破|降至|降到|跌到|不高于|不低于|>=|<=|>|<))([¥$€£]?[\d,.]+[万亿km]?(?:元|美元|%|个百分点)?)(?:次|个|条|人)?(以下|以上)?(?:时|后)?[,]?(?:就|则)?(?:提醒|通知)?我?(?:一次)?[。!]?$/.exec(input)
  if(!match) return null
  const [,name,each,compare,num,suffix]=match
  const label=/^stars?$/i.test(name)?"星标数":name
  const op=each ? (/下降|减少|降低|降|跌/.test(each)?"down":"up")
    : /^(超过|高于|突破|大于|>)$/.test(compare)?"gt"
    : /^(低于|小于|跌破|<)$/.test(compare)?"lt"
    : /^(降至|降到|跌到|不高于|<=)$/.test(compare)?"le":"ge"
  if(suffix && (each || (suffix==="以下" ? op!=="le" : op!=="ge"))) return null
  const parsed=amount(num)
  if(!parsed || (each && Number(parsed.value)===0) || Number(parsed.value)>1e12 ||
    Number(parsed.value).toString()!==parsed.value)
    throw Error("请检查数值，变化步长须大于零，数值最多支持一万亿。")
  const rate=/好评率|折扣|进度|百分比/.test(label)
  if(parsed.unit==="%" && ((!rate && !metrics.数值.test(label)) || (each && num.endsWith("%"))))
    throw Error("相对涨跌幅暂不支持。请填写目标值，或用「好评率每增加 2 个百分点」指定差值。")
  if(rate && parsed.unit && parsed.unit!=="%") throw Error("请使用百分比。")
  return {label,step:Number(parsed.value),op,unit:parsed.unit || (rate?"%":"")}
}

function inspect(element: Element, label: string) {
  if (!(element instanceof HTMLElement) || !element.getClientRects().length ||
      element.closest("script,style,input,textarea,select,[contenteditable=true],[hidden],[role=tooltip],[data-tk-watch],#tabkeep-floating-actions-host") ||
      getComputedStyle(element).visibility !== "visible") return
  const metric = Object.values(metrics).find(pattern => pattern.test(label))
  if (!metric) return
  // 多个并列徽标的 innerText 可能连成一个数字，不能把整排当单个计数。
  if(element.childElementCount>1 && Array.from(element.children).filter(child=>/[0-9０-９]/.test(child.textContent || "")).length>1) return
  const text = element.innerText.normalize("NFKC").trim()
  if (!text || text.length > 70) return
  const parsed=amount(text.replace(metric,"").trim().replace(/^(?:unique|total)\s*/i,"").replace(/^[:：\s]+|[\s次个条人]+$/g,""))
  if(!parsed) return
  const labels = [text, element.title, element.getAttribute("aria-label"), element.dataset.testid, element.dataset.icon, element.getAttribute("itemprop")]
  for (const icon of element.querySelectorAll("svg, [role=img], i, img")) {
    labels.push(icon.getAttribute("data-icon"),icon.getAttribute("class"), icon.getAttribute("aria-label"), icon.getAttribute("alt"),
      icon.querySelector("title")?.textContent || "")
  }
  const evidence = labels.join(" ")
  const named = metric.test(evidence.replace(/([a-z])([A-Z])/g,"$1 $2"))
  if (!named && !metrics.数值.test(label) && Object.values(metrics).some(pattern => pattern.test(evidence))) return
  // 无文字语义的图标仅作复查时的位置校验，不能据此猜测含义。
  const shape = element.querySelector("svg path")?.getAttribute("d")?.slice(0, 96)
  return { element, ...parsed, signal: named ? "label" : shape ? "icon:" + shape : "manual" }
}

export function readCounter(element: Element, rule: CounterRule) {
  const result = inspect(element, rule.label)
  if (!result || rule.signal !== result.signal || (rule.unit || "") !== result.unit) throw Error("计数位置或格式已变化，请重新选择对应的数字。")
  return result.value
}

export type Candidate = NonNullable<ReturnType<typeof inspect>>

export function counterCandidates(selected:Element,intent:Intent) {
  const {label,unit}=intent
  const root=selected.closest("svg")?.parentElement || selected
  function candidate(node:Element,direct=false) {
    let found:Candidate|undefined
    for(let depth=0;node && depth<5;depth++,node=node.parentElement!){
      if(node.childElementCount>8) break
      const hit=inspect(node,label)
      if(hit && (!found || found.value===hit.value)){
        if(!found || hit.unit || hit.signal!=="manual") found=hit
      }else if(found) break
      if(!direct && node===root) break
    }
    if(!found || (unit && found.unit!==unit)) return
    if(metrics.价格.test(label) && found.unit==="%") return
    if(!direct && found.signal==="manual" && found.element.closest("del,s")) return
    if(found.unit && !/价格|售价|现价|到手价|数字|数值|百分比|进度|折扣|好评率/.test(label)) return
    return found
  }
  if(root.childElementCount<=8 && inspect(root,label)){
    const direct=candidate(root,true)
    return direct ? [direct] : []
  }
  const matches=new Map<Element,Candidate>()
  const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT)
  let visited=0
  while(walker.nextNode()){
    if(++visited>10000 || matches.size>28) throw Error("候选过多，请缩小范围或直接点击数字。")
    if(!/[0-9０-９]/.test(walker.currentNode.textContent || "")) continue
    const node=walker.currentNode.parentElement
    if(!node) continue
    const hit=candidate(node)
    if(hit) matches.set(hit.element,hit)
  }
  if(matches.size>28) throw Error("候选过多，请缩小范围或直接点击数字。")
  return [...matches.values()]
}
