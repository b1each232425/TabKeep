import { trackedTypes, isTracked } from "./tracking"
import { useCallback, useEffect, useState } from "react"
import type { NewsSource } from "../../src/types"

export type NewsCollectionId = "all" | "frontier" | "forums" | "subscriptions" | NewsSource["sourceType"]
const subscriptionTypes: NewsSource["sourceType"][] = ["xiaoheihe", "tieba", "nga", "steam_forum", "coolapk", "rss"]
export const NEWS_COLLECTION_SOURCE_TYPES: Record<NewsCollectionId, NewsSource["sourceType"][] | null> = {
  all: [...trackedTypes, ...subscriptionTypes],
  frontier: trackedTypes,
  forums: ["tieba", "xiaoheihe"],
  subscriptions: subscriptionTypes,
  coolapk: ["coolapk"],
  nga: ["nga"],
  steam_forum: ["steam_forum"],
  web_monitor: ["web_monitor"],
  github: ["github"],
  civitai: ["civitai"],
  huggingface: ["huggingface"],
  steam: ["steam"],
  tieba: ["tieba"],
  xiaoheihe: ["xiaoheihe"],
  rss: ["rss"],
}

export type FeedMode = "latest" | "recommended"
type ReaderRoute = {
  page: "feed" | "history" | "search" | "daily" | "board" | "market" | "later" | "favorites" | "sources"
  collection: NewsCollectionId
  source: string | null
  mode: FeedMode
  stopped?: boolean
}

export function supportsRecommendations(collection: NewsCollectionId) {
  return collection !== "web_monitor" && collection !== "frontier" && !isTracked(collection)
}

function readRoute(): ReaderRoute {
  const params = new URLSearchParams(window.location.search)
  const view = params.get("view") === "analysis" ? "search" : params.get("view")
  const monitor = params.get("monitor")
  const legacy = params.get("collection") ?? "all"
  const requested = legacy === "feeds" ? "rss" : legacy
  const collection = Object.prototype.hasOwnProperty.call(NEWS_COLLECTION_SOURCE_TYPES, requested)
    ? requested as NewsCollectionId : "all"
  // 独立页面不使用推荐排序，返回订阅时恢复当前历史条目记住的阅读方式。
  const previous = window.history.state?.feedMode === "recommended" ? "recommended" : "latest"
  if (monitor) return { page: "feed", collection: "web_monitor", source: monitor, mode: previous }
  if (view === "history" || view === "search" || view === "daily" || view === "board" ||
      view === "market" || view === "sources" || view === "later" || view === "favorites") {
    return { page: view, collection: "all", source: null, mode: previous }
  }
  return {
    page: "feed",
    collection,
    source: params.get("source") || null,
    stopped: collection === "web_monitor" && !params.get("source") && params.get("monitorScope") === "stopped",
    mode: !supportsRecommendations(collection) ? previous : view === "recommended" ? "recommended" : "latest",
  }
}

function routeUrl(route: ReaderRoute): string {
  const params = new URLSearchParams()
  if (route.page !== "feed") {
    params.set("view", route.page)
  } else if (route.collection === "web_monitor" && route.source) {
    // 与扩展的监控通知链接共用入口，登录票据不写入历史。
    params.set("monitor", route.source)
  } else {
    if (route.collection !== "all") params.set("collection", route.collection)
    if (route.collection === "web_monitor" && route.stopped) params.set("monitorScope", "stopped")
    if (route.source) params.set("source", route.source)
    if (route.mode === "recommended" && supportsRecommendations(route.collection)) params.set("view", route.mode)
  }
  return window.location.pathname + (params.toString() ? "?" + params.toString() : "")
}

export function useReaderRoute() {
  const [route, setRoute] = useState(readRoute)
  useEffect(() => {
    const restore = () => setRoute(readRoute())
    window.addEventListener("popstate", restore)
    return () => window.removeEventListener("popstate", restore)
  }, [])

  const navigate = useCallback((next: ReaderRoute, replace = false) => {
    const url = routeUrl(next)
    if (!replace && url === window.location.pathname + window.location.search) return
    const state = { feedMode: next.mode }
    if (replace) window.history.replaceState(state, "", url)
    else window.history.pushState(state, "", url)
    setRoute(next)
  }, [])

  return { route, navigate }
}
