import { useEffect, useRef } from "react"
import { recordArticleFeedback } from "./api"

const IDLE_MS = 60_000

// 仅上报达到的阅读阶段，鼠标、键盘、滚动位置和精确停留时间均不上传。
export function useArticleReading(itemId: string | null, short: boolean) {
  const panel = useRef<HTMLElement>(null)
  useEffect(() => {
    const element = panel.current
    if (!element || !itemId) return
    let elapsed = 0
    let lastTick = performance.now()
    let lastActivity = lastTick
    let level = 0
    let progressed = false
    let timer: number | undefined
    function foreground() {
      return !document.hidden && document.hasFocus()
    }
    function pause() {
      window.clearInterval(timer)
      timer = undefined
    }
    // 保留已累计的前台阅读时间和上报阶段，恢复时从新的时刻开始计时。
    function resume() {
      if (timer !== undefined || level === 3 || !foreground()) return
      lastTick = performance.now()
      if (lastTick - lastActivity <= IDLE_MS) timer = window.setInterval(tick, 1000)
    }
    function visibilityChanged() {
      if (document.hidden) pause()
      else resume()
    }
    const active = (event: Event) => {
      // 后台页面恢复滚动位置也会触发 scroll，不能据此推断用户读到了正文末尾。
      if (level === 3 || !foreground()) return
      const now = performance.now()
      if (now - lastActivity > IDLE_MS) lastTick = now
      lastActivity = now
      if (timer === undefined) resume()
      if (event.type === "scroll" && !progressed && element.scrollTop > 0) {
        progressed = element.scrollTop + element.clientHeight >= element.scrollHeight * 0.6
      }
    }
    const tick = () => {
      const now = performance.now()
      const delta = now - lastTick
      lastTick = now
      if (now - lastActivity > IDLE_MS || !foreground()) return pause()
      if (delta > 2500 || document.querySelector("dialog[open]")) return
      const rect = element.getBoundingClientRect()
      if (Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0) < Math.min(120, rect.height)
          || !rect.height) return
      elapsed += delta
      const next = elapsed >= 60_000 && progressed ? 3
        : elapsed >= (short ? 8_000 : 15_000) ? 2
        : elapsed >= 3_000 ? 1 : 0
      if (next <= level) return
      level = next
      void recordArticleFeedback(itemId, next === 3 ? "reader_deep_read" : next === 2 ? "reader_read" : "reader_select")
        .catch(() => undefined)
      if (next === 3) pause()
    }
    resume()
    element.addEventListener("scroll", active)
    element.addEventListener("pointerdown", active)
    element.addEventListener("keydown", active)
    window.addEventListener("blur", pause)
    window.addEventListener("focus", resume)
    document.addEventListener("visibilitychange", visibilityChanged)
    return () => {
      pause()
      element.removeEventListener("scroll", active)
      element.removeEventListener("pointerdown", active)
      element.removeEventListener("keydown", active)
      window.removeEventListener("blur", pause)
      window.removeEventListener("focus", resume)
      document.removeEventListener("visibilitychange", visibilityChanged)
    }
  }, [itemId, short])
  return panel
}
