import type { StickyNote, StickyNoteDraft } from "../../types"

// 草稿只留在当前窗口。独立于编辑器模块，避免概览提前加载富文本编辑器。
export const pendingDrafts = new Map<string, StickyNoteDraft>()
export type StickySave = Promise<StickyNote | null>
export const editorFlushes = new Map<string, (() => StickySave) | StickySave>()

export async function flushStickyDraftsForQuit(): Promise<boolean> {
  // 主动退出要催写还在等待自动保存的编辑器，也要等已经卸载的编辑器写完。
  const previous = new Map(editorFlushes)
  const results = await Promise.allSettled([...previous.values()].map(async flush =>
    typeof flush === "function" ? flush() : flush))
  if (pendingDrafts.size || results.some(result => result.status !== "fulfilled" || !result.value)) return false
  for (const [id, flush] of editorFlushes) {
    if (previous.get(id) !== flush) return false
  }
  return true
}

export async function canReleaseStickyDrafts(): Promise<boolean> {
  // 已卸载的编辑器可能还在保存，只有收尾成功且没有新的编辑时才能释放窗口。
  const pending = [...editorFlushes.values()]
  if (pending.some(flush => typeof flush === "function")) return false
  const results = await Promise.allSettled(pending)
  return !pendingDrafts.size && !editorFlushes.size &&
    results.every(result => result.status === "fulfilled" && result.value !== null)
}
