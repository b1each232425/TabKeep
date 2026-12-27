import { loadStickyNoteImage } from "../../api/stickyNotes"

interface ImageEntry {
  request: Promise<string>
  readers: number
}

// 预览和富文本共用当前仍在显示的附件，移除最后一处引用后释放大图。
const visibleImages = new Map<string, ImageEntry>()

export function watchStickyImage(
  noteId: string,
  fileName: string,
  ready: (url: string) => void,
  failed: () => void,
): () => void {
  const key = JSON.stringify([noteId, fileName])
  const entry = visibleImages.get(key) ?? { request: loadStickyNoteImage(noteId, fileName), readers: 0 }
  visibleImages.set(key, entry)
  entry.readers++
  let active = true
  void entry.request.then(
    url => { if (active) ready(url) },
    () => {
      if (visibleImages.get(key) === entry) visibleImages.delete(key)
      if (active) failed()
    },
  )

  return () => {
    if (!active) return
    active = false
    if (--entry.readers) return
    // 正文重新排版时同一轮渲染会先卸载再挂载图片，不要重复读取。
    queueMicrotask(() => {
      if (!entry.readers && visibleImages.get(key) === entry) visibleImages.delete(key)
    })
  }
}
