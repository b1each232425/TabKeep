import type { TabData } from "../types"

export const FLOATING_SAVE_REQUEST_KEY = "tabkeepFloatingSaveRequest"

export interface FloatingSaveRequest {
  mode: "full" | "summary"
  tab: TabData
  createdAt: number
}
