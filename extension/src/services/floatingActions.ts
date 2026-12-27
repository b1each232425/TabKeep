import type { TabData } from "../types"

export const FLOATING_SAVE_REQUEST_KEY = "tabkeepFloatingSaveRequest"

export function groupingMessage(response?: {
  error?: string
  mode?: string
  createdGroups?: number
  failedGroups?: number
}): string {
  if (response?.error) throw new Error(response.error)
  if (typeof response?.createdGroups !== "number") throw new Error("没有收到建组结果，请刷新页面后重试")
  const { createdGroups, failedGroups = 0 } = response
  if (!createdGroups) {
    if (failedGroups) throw new Error("未能完成分组，请稍后重试")
    return response.mode === "domain" ? "当前窗口没有同一网站的多个标签页" : "当前窗口没有可按主题分组的标签页"
  }
  const message = `已按${response.mode === "domain" ? "域名" : "主题"}分为 ${createdGroups} 组`
  return failedGroups ? `${message}，另有 ${failedGroups} 组未完成` : message
}

export interface FloatingSaveRequest {
  mode: "full" | "summary"
  tab: TabData
  createdAt: number
}
