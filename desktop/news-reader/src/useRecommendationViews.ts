import { useEffect, type RefObject } from "react"
import { NewsApiError, request } from "./api"

// 只记录前台持续可见的条目。点击不足 1.5 秒的条目也计入分母。
export function useRecommendationViews(root: RefObject<HTMLElement>, surface: "daily" | "feed", enabled: boolean, version: unknown) {
  useEffect(() => {
    const panel = root.current
    if (!panel || !enabled) return
    const visible = new Map<HTMLElement, number>()
    const sent = new Set<string>()
    const retries = new Map<string, { count: number; after: number }>()
    const controller = new AbortController()
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const el = entry.target as HTMLElement
        if (entry.isIntersecting && entry.intersectionRatio >= .5) visible.set(el, performance.now())
        else visible.delete(el)
      }
    }, { threshold: .5 })
    panel.querySelectorAll<HTMLElement>("[data-rec-id]").forEach(el => observer.observe(el))
    function send(nodes: HTMLElement[], click = false) {
      const events = nodes.map(el => ({
        itemId: el.dataset.recId, topic: el.dataset.recTopic?.slice(0, 120) || null, surface,
        eventType: click ? "recommendation_click" : "reader_impression", eventKey: crypto.randomUUID(),
      }))
      if (!events.length) return
      const options = click ? { keepalive: true } : { signal: controller.signal }
      void request("POST", "/news/interests/events", { events }, options).catch(error => {
        // 点击与曝光分开处理。仅在临时故障时重试曝光，避免每个可见条目每半秒都重发。
        if (click || controller.signal.aborted || (error instanceof NewsApiError && error.status < 500)) return
        for (const el of nodes) {
          const id = el.dataset.recId!
          const count = retries.get(id)?.count ?? 0
          if (count >= 2) continue
          retries.set(id, { count: count + 1, after: performance.now() + (count ? 8000 : 2000) })
          sent.delete(id)
        }
      })
    }
    function reset() {
      for (const el of visible.keys()) visible.set(el, performance.now())
    }
    const timer = window.setInterval(() => {
      if (document.hidden || !document.hasFocus() || document.querySelector("dialog[open]")) return reset()
      const batch: HTMLElement[] = []
      const now = performance.now()
      for (const [el, start] of visible) {
        const id = el.dataset.recId!
        if (now - start < 1500 || sent.has(id) || now < (retries.get(id)?.after ?? 0)) continue
        sent.add(id)
        batch.push(el)
      }
      send(batch)
    }, 500)
    function clicked(e: MouseEvent) {
      if (!(e.target instanceof Element) || !e.target.closest(".reader-item-row-button, h3 a, .daily-sources a")) return
      const el = e.target.closest<HTMLElement>("[data-rec-id]")
      if (el) send([el], true)
    }
    panel.addEventListener("click", clicked, true)
    window.addEventListener("focus", reset)
    document.addEventListener("visibilitychange", reset)
    return () => {
      controller.abort()
      observer.disconnect()
      clearInterval(timer)
      panel.removeEventListener("click", clicked, true)
      window.removeEventListener("focus", reset)
      document.removeEventListener("visibilitychange", reset)
    }
  }, [root, surface, enabled, version])
}
