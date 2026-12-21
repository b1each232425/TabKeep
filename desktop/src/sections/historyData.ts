import { save } from "@tauri-apps/plugin-dialog"
import { backendRequest, writeBase64File } from "../api/client"

export type Visit = {
  id: number
  at: string
  browser: string
  title: string
  url: string
  domain: string
  transition: string | null
}
export type Filter = { q: string; browser: string; domain: string; url: string; start?: string; end?: string; tz?: string; merged?: boolean; cell?: number }
export type Page = {
  rows: Visit[]
  snapshot: number
  more: boolean
  domains: { domain: string; n: number }[]
  total: number
}
export type Settings = {
  history: "off" | "now" | "90days"
  days: number; blocked: string[]; count: number; size: number; first: string | null
  activity: { enabled: boolean; media: boolean; merge: boolean; idle: number }
  firstActivity: number | null
  missing: string[]
}
export const query = (filter: Filter, snapshot?: number, last?: Visit) =>
  backendRequest<Page>("POST", "/history/query", { ...filter, snapshot, before: last && [last.at, last.id] })

export function day(date: Date) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-")
}
export function midnight(value: string, offset = 0) {
  const date = new Date(value + "T00:00:00")
  date.setDate(date.getDate() + offset)
  return date.toISOString()
}
export function timeline(rows: Visit[], compact: boolean) {
  const dates = new Map<string, Visit[][][]>()
  let previous: Visit | undefined
  const recent = new Map<string, Visit[]>()
  for (const row of rows) {
    const date = day(new Date(row.at))
    const groups = dates.get(date) ?? []
    const time = Date.parse(row.at)
    if (!groups.length) recent.clear()
    const same = recent.get(row.url)
    if (compact && same && Date.parse(same[0].at) - time <= 600000) {
      same.push(row)
      continue
    }
    if (
      !compact ||
      !groups.length ||
      previous?.domain !== row.domain ||
      Date.parse(previous.at) - time > 1800000
    ) {
      groups.push([])
    }
    const group = groups[groups.length - 1]
    const visits = [row]
    group.push(visits)
    recent.set(row.url, visits)
    previous = row
    dates.set(date, groups)
  }
  return Array.from(dates)
}

function cell(s: string) {
  const safe = /^[\s]*[=+@-]/.test(s) ? "'" + s : s
  return '"' + safe.replace(/"/g, '""') + '"'
}
export async function exportHistory(filter: Filter, snapshot: number, format: "csv" | "json") {
  const path = await save({
    defaultPath: "浏览记录." + format,
    filters: [{ name: format.toUpperCase(), extensions: [format] }],
  })
  if (!path) return
  const csv = format === "csv"
  const parts = [csv ? "\uFEFF访问时间,浏览器,标题,网址,域名,访问类型\r\n" : "["]
  let last: Visit | undefined
  for (;;) {
    const page: Page = await backendRequest<Page>("POST", "/history/export", {
      ...filter,
      snapshot,
      before: last && [last.at, last.id],
    })
    if (!page.rows.length && last) throw new Error("记录已变更，请刷新后重新导出")
    parts.push(
      page.rows
        .map((v) =>
          csv
            ? [v.at, v.browser, v.title, v.url, v.domain, v.transition || ""].map(cell).join(",") + "\r\n"
            : JSON.stringify(v),
        )
        .join(csv ? "" : ","),
    )
    if (!page.more) break
    if (!csv) parts.push(",")
    last = page.rows[page.rows.length - 1]
  }
  if (!csv) parts.push("]")
  const reader = new FileReader()
  const encoded = await new Promise<string>((resolve, reject) => {
    reader.onload = () => resolve(String(reader.result).split(",")[1])
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(new Blob(parts))
  })
  await writeBase64File(path, encoded)
  return path
}
