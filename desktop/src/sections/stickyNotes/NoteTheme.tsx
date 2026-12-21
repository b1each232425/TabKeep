import { useEffect, useRef, useState } from "react"
import { Check, Trash2 } from "lucide-react"
import { backendRequest } from "../../api/client"
import { Dialog } from "../../components/overlays"
import { themeLibrary, themeRecord, type ArchivedTheme, type NoteTheme, type Palette } from "../../api/noteTheme"
import "./noteTheme.css"

const names = { cover: "角色封面", immersive: "沉浸背景", minimal: "极简配色" }

function ThemeLibrary({ theme, applied, select, back, close }: {
  theme?: NoteTheme
  applied?: NoteTheme
  select: (theme: NoteTheme) => void
  back: () => void
  close: () => void
}) {
  const [items, setItems] = useState<ArchivedTheme[]>()
  const [remove, setRemove] = useState("")
  const [message, setMessage] = useState("")
  const [writing, setWriting] = useState(false)
  useEffect(() => {
    const channel = new BroadcastChannel("note-theme-library")
    const refresh = () => themeLibrary().then(setItems).catch(() => setMessage("无法读取主题存档"))
    void refresh()
    channel.onmessage = refresh
    return () => channel.close()
  }, [])

  async function deleteArchive() {
    setWriting(true)
    try {
      setItems(await themeLibrary({ remove }))
      setRemove("")
      setMessage("主题已删除，已应用的便签不受影响")
    } catch {
      setMessage("删除失败，请重试")
    } finally {
      setWriting(false)
    }
  }
  const matches = items?.filter(({ theme: candidate }) => applied && (
    applied.archiveId ? applied.archiveId === candidate.archiveId :
      candidate.image === applied.image && JSON.stringify(candidate.palettes) === JSON.stringify(applied.palettes)
  ))
  const active = matches?.length === 1 ? matches[0] : undefined
  return <Dialog open title="我的主题" className="tk-theme-library" onClose={close}
    footer={<><span>{items && items.length > 0 ? `共 ${items.length} 套` : ""}</span>
      <button type="button" onClick={back}>{theme ? "返回预览" : "图片生成主题"}</button></>}>
    {(message || !items?.length) && <p role="status">{message ||
      (!items ? "正在读取…" : "生成的主题会自动保存在这里。")}</p>}
    <div className="tk-library-grid">
    {items?.map(item => {
      const current = item === active
      const value = current && applied ? applied : item.theme
      const palette = value.palettes[value.index]
      const suffix = item.name.match(/ · \d+$/)?.[0] ?? ""
      return <div className="tk-library-row" key={item.name} data-current={current}>
        <button type="button" className="tk-library-preview" disabled={remove === item.name}
          aria-current={current} title={item.name} onClick={() => select(value)}>
          <span className="tk-library-art" style={{ backgroundColor: palette.background }}>
            <img alt="" loading="lazy" src={value.image}
              style={{ objectPosition: palette.x + "% " + palette.y + "%" }} />
            {current && <span><Check size={12} />使用中</span>}
          </span>
          <span className="tk-library-info">
            <strong><span>{item.name.slice(0, item.name.length - suffix.length)}</span>{suffix}</strong>
            <small>{names[palette.mode]}
              {[palette.background, palette.accent, palette.controls?.highlight].map((color, i) =>
                color && <i key={i} style={{ backgroundColor: color }} />)}
            </small>
          </span>
        </button>
        {remove === item.name ? <div className="tk-library-confirm">
          <button type="button" onClick={() => setRemove("")}>取消</button>
          <button type="button" disabled={writing} onClick={() => void deleteArchive()}>确认删除</button>
        </div> : <button type="button" className="tk-library-delete" aria-label={"删除主题 " + item.name}
          onClick={() => setRemove(item.name)}><Trash2 size={15} /></button>}
      </div>
    })}
    </div>
  </Dialog>
}

async function resize(file: File | Blob) {
  if (file.size > 32 * 1024 * 1024) throw new Error("请选择 32 MB 以内的图片")
  const bitmap = await createImageBitmap(file)
  try {
    function jpeg(size: number) {
      const scale = Math.min(1, size / Math.max(bitmap.width, bitmap.height))
      const canvas = document.createElement("canvas")
      canvas.width = Math.max(1, Math.round(bitmap.width * scale))
      canvas.height = Math.max(1, Math.round(bitmap.height * scale))
      canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
      return canvas.toDataURL("image/jpeg", 0.82)
    }
    return { image: jpeg(1600), thumbnail: jpeg(768) }
  } finally {
    bitmap.close()
  }
}

export function useNoteTheme(id: string) {
  const [saved, setSaved] = useState<NoteTheme>()
  const [preview, setPreview] = useState<NoteTheme>()
  const [open, setOpen] = useState(false)
  const [library, setLibrary] = useState(false)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [direction, setDirection] = useState("")
  const [archived, setArchived] = useState(false)
  const generation = useRef(0)
  const file = useRef<HTMLInputElement>(null)
  function close() {
    generation.current++
    setOpen(false)
    setArchived(false)
    setLibrary(false)
    setBusy(false)
    setPreview(undefined)
    setDirection("")
    setError("")
  }
  useEffect(() => {
    close()
    setSaved(undefined)
    if (!id) return
    let current = true
    const load = () => themeRecord(id).then(value => {
      if (current) setSaved(value)
    }).catch(() => { if (current) setError("无法读取本地主题") })
    void load()
    const channel = new BroadcastChannel("note-themes")
    channel.onmessage = e => { if (e.data === id) void load() }
    return () => { current = false; generation.current++; channel.close() }
  }, [id])

  async function generate(input: File | string) {
    const token = ++generation.current
    setArchived(false)
    setError("")
    setBusy(true)
    try {
      const source = typeof input === "string" ? await (await fetch(input)).blob() : input
      const { image, thumbnail } = await resize(source)
      if (token !== generation.current) return
      const palettes = await backendRequest<Palette[]>("POST", "/notes/sticky-themes", {
        image: thumbnail, direction: direction.trim(),
      })
      if (token !== generation.current) return
      setDirection("")
      const generated = {
        archiveId: crypto.randomUUID(),
        image: typeof input === "string" ? input : image, palettes, index: theme?.index ?? 0,
      }
      setPreview(generated)
      const name = typeof input === "string" ? names[palettes[generated.index].mode]
        : input.name.replace(/\.[^.]+$/, "").trim().slice(0, 24) || "图片主题"
      try {
        await themeLibrary({ add: { name, theme: generated, created: Date.now() } })
        if (token === generation.current) setArchived(true)
      } catch {
        if (token === generation.current) setError("主题已生成，但未能存入「我的主题」。请检查本地空间。")
      }
    } catch (e) {
      if (token === generation.current) setError(e instanceof Error ? e.message : "图片生成失败")
    } finally {
      if (token === generation.current) setBusy(false)
    }
  }
  async function save(value: NoteTheme | null) {
    const token = ++generation.current
    try {
      await themeRecord(id, value)
      if (token === generation.current) { setSaved(value ?? undefined); close() }
    } catch {
      if (token === generation.current) { setOpen(true); setError("无法保存主题，请检查可用空间") }
    }
  }

  const theme = preview ?? saved
  const palette = theme?.palettes[theme.index]
  const controls = theme?.simple ? null : palette?.controls
  const style: Record<string, string> = palette && theme ? {
    "--art": palette.mode === "minimal" ? "none" : 'url("' + theme.image + '")',
    "--paper": palette.background,
    "--ink-accent": palette.accent,
    "--focus": palette.x + "% " + palette.y + "%",
    "--shade": (100 - (theme.visibility ?? 42)) + "%",
    ...(controls && {
      "--bar": controls.bar,
      "--secondary": controls.highlight,
      "--divider": controls.divider === "dots" ? "dotted" : controls.divider,
    }),
  } : {}
  const panel = !open ? null : library ? (
    <ThemeLibrary theme={theme} applied={saved} close={close} back={() => setLibrary(false)}
      select={value => { setPreview(value); setLibrary(false); setDirection(""); setError("") }} />
  ) : (
    <section className="tk-theme-panel" role="dialog" aria-label="图片生成主题"
      onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); close() } }}>
      {theme && <div>{theme.palettes.map((p, index) =>
        <button type="button" key={p.mode} aria-pressed={index === theme.index}
          onClick={() => setPreview({ ...theme, index })}>{names[p.mode]}</button>)}</div>}
      {palette?.controls && theme && <div className="tk-theme-switches"><label>
        <input type="checkbox" checked={!theme.simple}
          onChange={e => setPreview({ ...theme, simple: !e.target.checked })} /> 角色按钮
      </label>
      </div>}
      {theme && palette?.mode === "immersive" && <label className="tk-theme-visibility">
        背景浓度
        <input type="range" min="15" max="58" value={theme.visibility ?? 42}
          onChange={e => setPreview({ ...theme, visibility: e.target.valueAsNumber })} />
      </label>}
      <details className="tk-theme-ai" key={theme ? "adjust" : "create"} open={!!direction.trim()}>
        <summary>{theme ? "AI 调整主题" : "外观偏好（可选）"}</summary>
        <label>
          {theme ? "想调整哪些地方？" : "外观偏好（可选）"}
          <input type="text" value={direction} maxLength={160} disabled={busy}
            placeholder="例如，把按钮改成圆角，选中时用粉色" onChange={e => setDirection(e.target.value)} />
        </label>
        {theme && <><p>生成时只向模型发送缩略图和偏好。</p>
        <div>
          <button className="tk-theme-generate" type="button" disabled={busy}
            onClick={() => void generate(theme.image)}>重新生成</button>
          <button type="button" disabled={busy} onClick={() => file.current?.click()}>
            换图生成</button>
        </div></>}
      </details>
      {!theme && <p>选图后只向模型发送缩略图和偏好，生成后自动保存。</p>}
      {archived && !direction.trim() && !error && <p role="status">已保存到「我的主题」</p>}
      {(error || busy || (theme && direction.trim())) && <p role="status">
        {error || (busy ? "正在生成三套主题…" : "偏好还未生成。点「应用」只会保存当前预览。")}
      </p>}
      <input hidden ref={file} type="file" accept="image/jpeg,image/png,image/webp"
        onChange={e => {
          const input = e.target.files?.[0]
          e.target.value = ""
          if (input) void generate(input)
        }} />
      <div className="tk-theme-actions">
        {theme && <button type="button" disabled={busy} onClick={() => { setArchived(false); setLibrary(true) }}>我的主题</button>}
        <button type="button" onClick={close}>取消</button>
        {!theme && <button className="tk-theme-apply" type="button" disabled={busy}
          onClick={() => file.current?.click()}>选择图片并生成</button>}
        {theme && <button className="tk-theme-apply" type="button" disabled={busy} onClick={() => void save(theme)}>应用</button>}
      </div>
    </section>
  )
  return { panel, style, controls, mode: palette?.mode, label: palette && names[palette.mode],
    open: () => setOpen(true), library: () => { setLibrary(true); setOpen(true) },
    reset: () => { if (theme) void save(null) } }
}
