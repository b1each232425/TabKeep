import { useEffect, useRef, useState } from "react"
import { noteArchive, recoverNote } from "../../api/stickyNotes"
import type { StickyNote } from "../../types"
import { stickyNoteTitle } from "./stickyNoteModel"

export function NoteArchive({ id, close, restore }: {
  id?: string
  close: () => void
  restore: (note: StickyNote) => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const [items, setItems] = useState<StickyNote[]>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [confirm, setConfirm] = useState("")
  useEffect(() => {
    ref.current?.showModal()
    void noteArchive(id).then(setItems).catch(err => setError(String(err)))
  }, [id])
  async function apply(note: StickyNote, purge = false) {
    setBusy(true)
    try {
      if (!id) await recoverNote(note, purge)
      if (purge) setItems(items?.filter(item => item.id !== note.id))
      else { restore(note); close() }
    } catch (err) { setError(String(err)) }
    finally { setBusy(false) }
  }
  return <dialog ref={ref} className="tk-note-archive" aria-label={id ? "历史版本" : "回收站"} onCancel={close}>
    <header><strong>{id ? "历史版本" : "回收站"}</strong><button onClick={close}>关闭</button></header>
    <p>{id ? "保留最近 20 个版本。恢复标题和正文，保留当前分类与提醒。" : "恢复便签时会一并恢复图片。"}</p>
    {error && <p role="alert">{error}</p>}
    {!items?.length && !error && <p>{items ? "暂无记录" : "正在加载…"}</p>}
    {items?.map(item => <section key={item.id + "-" + item.revision}>
      <strong>{stickyNoteTitle(item)}</strong>
      <p>{item.content}</p>
      <footer><small>{new Date(item.updatedAt).toLocaleString()}</small>
        {!id && <button disabled={busy} data-danger onClick={() => confirm === item.id ? void apply(item, true) : setConfirm(item.id)}>
          {confirm === item.id ? "确认永久删除及所有图片" : "永久删除"}
        </button>}
        <button disabled={busy} onClick={() => void apply(item)}>{id ? "恢复此版本" : "恢复"}</button>
      </footer>
    </section>)}
  </dialog>
}
