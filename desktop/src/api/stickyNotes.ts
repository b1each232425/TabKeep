import { invoke } from "@tauri-apps/api/core"
import { themeRecord } from "./noteTheme"

import type {
  StickyNote,
  StickyNoteDraft,
  StickyNoteSurfaceMode,
  StickyShortcutConfig,
} from "../types"

export interface StickyNoteAsset {
  fileName: string
  markdownUrl: string
}

export async function listStickyNotes(): Promise<StickyNote[]> {
  return invoke<StickyNote[]>("sticky_notes_list")
}

export async function getStickyNote(id: string): Promise<StickyNote> {
  return invoke<StickyNote>("sticky_notes_get", { id })
}

export async function saveStickyNote(draft: StickyNoteDraft): Promise<StickyNote> {
  return invoke<StickyNote>("sticky_notes_save", { draft })
}

export async function deleteStickyNote(id: string): Promise<void> {
  await invoke("sticky_notes_delete", { id })
}

export function noteArchive(id?: string) {
  return invoke<StickyNote[]>("sticky_notes_archive", { id: id ?? null })
}

export async function recoverNote(note: StickyNote, purge: boolean) {
  await invoke("sticky_notes_recover", { id: note.id, revision: note.revision, purge })
  if (purge) await themeRecord(note.id, null).catch(() => undefined)
}

export async function saveStickyNoteImage(id: string, dataUrl: string): Promise<StickyNoteAsset> {
  return invoke<StickyNoteAsset>("sticky_notes_save_image", { id, dataUrl })
}

export async function loadStickyNoteImage(id: string, fileName: string): Promise<string> {
  return invoke<string>("sticky_notes_load_image", { id, fileName })
}

export async function openStickyNoteWindow(id: string): Promise<string> {
  return invoke<string>("open_sticky_note_window", { id })
}

export async function toggleStickyNoteTile(id: string): Promise<boolean> {
  return invoke<boolean>("toggle_sticky_note_tile", { id })
}

export async function closeStickyNoteTile(id: string): Promise<void> {
  await invoke("close_sticky_note_tile", { id })
}

export async function listStickyNoteTiles(): Promise<string[]> {
  return invoke<string[]>("list_sticky_note_tiles")
}

export async function setStickyNoteSurfaceMode(
  id: string,
  mode: StickyNoteSurfaceMode,
): Promise<void> {
  await invoke("set_sticky_note_surface_mode", { id, mode })
}

export async function cancelStickyNoteSurfaceModeRequest(id: string): Promise<void> {
  await invoke("cancel_sticky_note_surface_mode_request", { id })
}

export async function startStickyNoteDragWithOffset(
  id: string,
  offsetX: number,
  offsetY: number,
): Promise<void> {
  await invoke("start_sticky_note_drag_with_offset", { id, offsetX, offsetY })
}

export async function createStickyNoteWindow(): Promise<StickyNote> {
  return invoke<StickyNote>("create_sticky_note_window")
}

export async function importStickyNoteMarkdown(path?: string, category?: string): Promise<StickyNote> {
  return invoke<StickyNote>("sticky_notes_import_markdown", { path, category })
}

export async function exportStickyNoteMarkdown(id: string, path?: string, revision?: number): Promise<void> {
  await invoke("sticky_notes_export_markdown", { id, path, revision })
}

export async function listStickyNoteCategories(): Promise<string[]> {
  return invoke<string[]>("sticky_notes_list_categories")
}

export async function createStickyNoteCategory(name: string): Promise<string[]> {
  return invoke<string[]>("sticky_notes_create_category", { name })
}

export async function renameStickyNoteCategory(oldName: string, newName: string): Promise<void> {
  await invoke("sticky_notes_rename_category", { oldName, newName })
}

export async function deleteStickyNoteCategory(name: string): Promise<void> {
  await invoke("sticky_notes_delete_category", { name })
}

export async function moveStickyNoteCategory(id: string, category: string): Promise<StickyNote> {
  return invoke<StickyNote>("sticky_notes_move_category", { id, category })
}

export async function getStickyNoteShortcutConfig(): Promise<StickyShortcutConfig> {
  return invoke<StickyShortcutConfig>("get_sticky_note_shortcut_config")
}

export async function setStickyNoteShortcutConfig(config: StickyShortcutConfig): Promise<StickyShortcutConfig> {
  return invoke<StickyShortcutConfig>("set_sticky_note_shortcut_config", { config })
}

export async function setStickyNoteReminder(id: string, dueAt: string): Promise<StickyNote> {
  return invoke<StickyNote>("sticky_notes_set_reminder", { id, dueAt })
}

export async function cancelStickyNoteReminder(id: string): Promise<StickyNote> {
  return invoke<StickyNote>("sticky_notes_cancel_reminder", { id })
}

export async function snoozeStickyNoteReminder(id: string, minutes: number): Promise<StickyNote> {
  return invoke<StickyNote>("sticky_notes_snooze_reminder", { id, minutes })
}

export async function completeStickyNoteReminder(id: string): Promise<StickyNote> {
  return invoke<StickyNote>("sticky_notes_complete_reminder", { id })
}

export async function refreshDailyPoetryStickyNote(force = true): Promise<StickyNote> {
  return invoke<StickyNote>("sticky_notes_refresh_daily_poetry", { force })
}
