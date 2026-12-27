import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { Maximize2, Minimize2, Type } from "lucide-react"
import { SegmentedControl } from "../../src/components/controls"
import { request } from "./api"
import { ReaderDialog } from "./ReaderDialog"

const defaults = { theme: "system", family: "sans", size: "normal", spacing: "normal", width: "normal" }
type Preferences = typeof defaults
const groups = {
  theme: ["外观", { system: "跟随系统", light: "浅色", dark: "深色" }],
  family: ["正文字体", { sans: "无衬线", serif: "衬线" }],
  size: ["正文字号", { normal: "标准", large: "大字", larger: "特大" }],
  spacing: ["行距", { compact: "紧凑", normal: "标准", loose: "宽松" }],
  width: ["正文宽度", { narrow: "窄", normal: "适中", wide: "宽" }],
} as const
const keys = Object.keys(groups) as (keyof Preferences)[]
const path = "/news/reader-preferences"

function valid(data: Preferences) {
  return data && keys.every(key => Object.prototype.hasOwnProperty.call(groups[key][1], data[key]))
}

function initial() {
  try {
    const saved = JSON.parse(localStorage.getItem(path) || "null")
    if (valid(saved)) return saved as Preferences
  } catch { /* 未允许本地存储 */ }
  return defaults
}

// 字号或分栏改变时，以正在看的段落为锚点，避免按旧的像素偏移跳到别处。
function reflow(change: () => void) {
  const panel = document.querySelector<HTMLElement>(".reader-detail-panel")
  if (!panel || !panel.scrollTop) return change()
  const top = panel.getBoundingClientRect().top + 50
  const line = Array.from(panel.querySelectorAll<HTMLElement>(".reading-body > *"))
    .find(node => node.getBoundingClientRect().bottom > top)
  if (line && line.getBoundingClientRect().top - top > 24) return change()
  const offset = line ? (top - line.getBoundingClientRect().top) / Math.max(1, line.offsetHeight) : 0
  change()
  if (line) requestAnimationFrame(() => {
    if (line.isConnected) panel.scrollTop += line.getBoundingClientRect().top + offset * line.offsetHeight
      - panel.getBoundingClientRect().top - 50
  })
}

export function useReaderAppearance(ready: boolean) {
  const [values, setValues] = useState(initial)
  const [failed, setFailed] = useState(false)
  const revision = useRef(0)
  const writes = useRef(Promise.resolve())
  useLayoutEffect(() => {
    const root = document.documentElement
    const system = matchMedia("(prefers-color-scheme: dark)")
    const theme = () => {
      root.dataset.theme = values.theme === "system" ? (system.matches ? "dark" : "light") : values.theme
    }
    theme()
    system.addEventListener("change", theme)
    for (const key of keys) if (key !== "theme") root.dataset[key] = values[key]
    try { localStorage.setItem(path, JSON.stringify(values)) } catch { /* 仍可通过服务保存 */ }
    return () => system.removeEventListener("change", theme)
  }, [values])
  useEffect(() => {
    if (!ready) return
    const sync = async () => {
      const current = ++revision.current
      await writes.current
      if (revision.current !== current) return
      try {
        const prefs = await request<Preferences>("GET", path)
        if (revision.current === current && valid(prefs)) {
          reflow(() => setValues(old => keys.every(key => old[key] === prefs[key]) ? old : prefs))
          setFailed(false)
        }
      } catch { /* 离线时保留本次阅读设置 */ }
    }
    void sync()
    window.addEventListener("focus", sync)
    return () => { revision.current++; window.removeEventListener("focus", sync) }
  }, [ready])
  function change(patch: Partial<Preferences>) {
    const next = { ...values, ...patch }
    revision.current++
    reflow(() => setValues(next))
    writes.current = writes.current.then(async () => {
      try {
        await request("PUT", path, next, { keepalive: true })
        setFailed(false)
      } catch { setFailed(true) }
    })
  }
  return { values, change, failed }
}

type Appearance = ReturnType<typeof useReaderAppearance>

export function AppearanceButton({ appearance }: { appearance: Appearance }) {
  const [open, setOpen] = useState(false)
  const { values, change, failed } = appearance
  return <>
    <button type="button" className="reader-button reader-button-secondary appearance-button"
      aria-label="阅读设置" title="阅读设置" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <Type size={16} aria-hidden="true" /><span>阅读设置</span>
    </button>
    {open && <ReaderDialog title="阅读设置" onClose={() => setOpen(false)}
      footer={<>
        <button type="button" onClick={() => change(defaults)}>恢复默认</button>
        <button type="button" className="primary" onClick={() => setOpen(false)}>完成</button>
      </>}>
      <div className="appearance-settings">
        {keys.map(key => {
          const [label, options] = groups[key]
          return <div key={key}><span>{label}</span>
            <SegmentedControl label={label} value={values[key]} onChange={v => change({ [key]: v })}
              options={Object.entries(options).map(([value, label]) => ({ value, label }))} />
          </div>
        })}
        <p className="appearance-example">清晨，第一束阳光穿过树梢。<br />新的一天，从阅读开始。</p>
        {failed && <span role="alert">阅读设置未能同步到其他窗口，请稍后重试。</span>}
      </div>
    </ReaderDialog>}
  </>
}

export function ArticleBar({ appearance }: { appearance: Appearance }) {
  const [focus, setFocus] = useState(false)
  const bar = useRef<HTMLDivElement>(null)
  const progress = useRef<HTMLProgressElement>(null)
  const toggle = () => reflow(() => setFocus(old => !old))

  useLayoutEffect(() => {
    const article = bar.current!.closest("article")!
    const panel = article.parentElement!
    const indicator = progress.current!
    const update = () => {
      const length = panel.scrollHeight - panel.clientHeight
      indicator.hidden = length < 1
      indicator.value = length > 0 ? panel.scrollTop / length : 0
    }
    const observer = new ResizeObserver(update)
    observer.observe(article)
    observer.observe(panel)
    panel.addEventListener("scroll", update, { passive: true })
    update()
    return () => { observer.disconnect(); panel.removeEventListener("scroll", update) }
  }, [])

  useLayoutEffect(() => {
    if (!focus) return
    const panel = bar.current!.closest<HTMLElement>(".reader-detail-panel")!
    const hidden: HTMLElement[] = []
    for (let node: HTMLElement | null = panel; node?.parentElement && !node.matches("dialog, .reader-shell"); node = node.parentElement) {
      for (const other of node.parentElement.children) {
        if (other !== node && other instanceof HTMLElement && !other.inert) {
          other.inert = true
          hidden.push(other)
        }
      }
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || document.querySelector(".article-explain") ||
        document.querySelector("dialog[open]:not(:has(.shelf-article))")) return
      event.preventDefault()
      event.stopPropagation()
      reflow(() => setFocus(false))
    }
    window.addEventListener("keydown", escape, true)
    return () => {
      hidden.forEach(element => { element.inert = false })
      window.removeEventListener("keydown", escape, true)
    }
  }, [focus])

  return <div className="article-bar" ref={bar} data-focus={focus}>
    <SegmentedControl label="正文字号" value={appearance.values.size}
      options={[{ value: "normal", label: "标准" }, { value: "large", label: "大字" }, { value: "larger", label: "特大" }]}
      onChange={size => appearance.change({ size })} />
    {focus && <AppearanceButton appearance={appearance} />}
    <button className="reader-button reader-button-secondary" type="button" onClick={toggle}
      aria-pressed={focus} title={focus ? "退出专注阅读 (Esc)" : "专注阅读"}>
      {focus ? <Minimize2 size={15} /> : <Maximize2 size={15} />}{focus ? "退出专注" : "专注阅读"}
    </button>
    <progress ref={progress} aria-label="阅读进度" max={1} />
  </div>
}
