import { useEffect, type RefObject } from "react"
import { request } from "./api"

// 只记录前台持续可见的条目。点击不足 1.5 秒的条目也计入分母。
export function useRecommendationViews(root: RefObject<HTMLElement>, surface: "daily" | "feed", enabled: boolean, version: unknown) {
  useEffect(() => {
    const panel = root.current
    if (!panel || !enabled) return
    const visible = new Map<HTMLElement, number>()
    const sent = new Set<string>()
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
      void request("POST", "/news/interests/events", {events}, {keepalive: true}).catch(() => {
        for (const el of nodes) sent.delete(el.dataset.recId!)
      })
    }
    function reset() {
      for (const el of visible.keys()) visible.set(el, performance.now())
    }
    const timer = window.setInterval(() => {
      if (document.hidden || !document.hasFocus() || document.querySelector("dialog[open]")) return reset()
      const batch: HTMLElement[] = []
      for (const [el, start] of visible) {
        const id = el.dataset.recId!
        if (performance.now() - start < 1500 || sent.has(id)) continue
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
      observer.disconnect()
      clearInterval(timer)
      panel.removeEventListener("click", clicked, true)
      window.removeEventListener("focus", reset)
      document.removeEventListener("visibilitychange", reset)
    }
  }, [root, surface, enabled, version])
}
