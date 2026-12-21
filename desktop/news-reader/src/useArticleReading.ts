import { useEffect, useRef } from "react"
import { recordArticleFeedback } from "./api"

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
    function active() {
      lastActivity = performance.now()
    }
    function resetTick() {
      lastTick = performance.now()
    }
    function scroll() {
      active()
      if (element && element.scrollTop > 0 && element.scrollTop + element.clientHeight >= element.scrollHeight * 0.6) {
        progressed = true
      }
    }
    const timer = window.setInterval(() => {
      const now = performance.now()
      const delta = now - lastTick
      lastTick = now
      if (delta > 2500 || now - lastActivity > 60_000 || document.hidden || !document.hasFocus()
          || document.querySelector("dialog[open]")) return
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
      if (next === 3) window.clearInterval(timer)
    }, 1000)
    element.addEventListener("scroll", scroll)
    element.addEventListener("pointerdown", active)
    element.addEventListener("keydown", active)
    window.addEventListener("focus", resetTick)
    document.addEventListener("visibilitychange", resetTick)
    return () => {
      window.clearInterval(timer)
      element.removeEventListener("scroll", scroll)
      element.removeEventListener("pointerdown", active)
      element.removeEventListener("keydown", active)
      window.removeEventListener("focus", resetTick)
      document.removeEventListener("visibilitychange", resetTick)
    }
  }, [itemId, short])
  return panel
}
