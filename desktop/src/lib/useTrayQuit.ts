import { useEffect } from "react"
import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import { getCurrentWindow } from "@tauri-apps/api/window"
import { isTauriRuntime } from "../api/client"
import { flushStickyDraftsForQuit } from "../sections/stickyNotes/stickyDrafts"

export function useTrayQuit() {
  useEffect(() => {
    if (!isTauriRuntime()) return
    const label = getCurrentWindow().label
    if (label !== "main" && !label.startsWith("sticky-note-")) return
    const root = document.getElementById("root")
    if (!root) return
    let active = true
    let current: string | null = null
    let timer: number | undefined
    let wasInert = false
    const unlock = (attempt: string | null) => {
      if (!current || current !== attempt) return
      current = null
      window.clearTimeout(timer)
      root.inert = wasInert
    }

    const cancel = listen<string>("tray-quit-cancelled", ({ payload }) => unlock(payload))
    const request = listen<string>("tray-quit-request", async ({ payload: attempt }) => {
      if (!active || !attempt || current === attempt) return
      unlock(current)
      current = attempt
      // 所有窗口都确认之前不要接收新输入。通信中断也要保证界面最终能恢复。
      wasInert = root.inert
      root.inert = true
      timer = window.setTimeout(() => unlock(attempt), 12000)
      const ready = await flushStickyDraftsForQuit().catch(() => false)
      if (!active || current !== attempt) return
      const accepted = await invoke<boolean>("finish_sticky_quit", { attempt, ready }).catch(() => false)
      if (!accepted) unlock(attempt)
    })
    return () => {
      active = false
      unlock(current)
      for (const listener of [request, cancel]) void listener.then(stop => stop()).catch(() => undefined)
    }
  }, [])
}
