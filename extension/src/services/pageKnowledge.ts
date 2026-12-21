import { apiFetch } from "../config/api"
import { collectionPolicy } from "./browserHistorySync"

export const badgeSetting = "tkRelatedNotes"
export type Match = { id: string; title: string; excerpt: string; reason: string; url: string; source: string; target: string }
export type Passage = { text: string; heading: boolean; coveredBy: string; similarBy: string; previous: string }
export type Comparison = { state: "ready" | "empty" | "disabled" | "excluded"; matches: Match[]; passages: Passage[] }

export async function pageKnowledge(tab: { url?: string; title?: string; incognito?: boolean }, content = ""): Promise<Comparison> {
  const excluded: Comparison = { state: "excluded", matches: [], passages: [] }
  if (tab.incognito || !tab.url || !/^https?:\/\//i.test(tab.url) || tab.url.length > 32768) return excluded
  const url = new URL(tab.url)
  if (url.username || url.password) return excluded
  // 关联笔记与时长统计独立，即使关闭时长也要遵守排除域名和当前配对状态。
  const policy = await collectionPolicy()
  if (!policy || policy.blocked.some(d => url.hostname === d || url.hostname.endsWith("." + d))) return excluded
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), content ? 6500 : 3000)
  try {
    const res = await apiFetch("/knowledge/page", {
      method: "POST", signal: abort.signal,
      body: JSON.stringify({ url: tab.url, title: tab.title?.slice(0, 2048) ?? "", content })
    })
    if (!res.ok) throw new Error("知识库暂时不可用")
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

// 选择正文时保留它所在的章节层级，不生成空标题。
export function selectedMarkdown(parts: Passage[], chosen: Set<number>) {
  const output: string[] = []
  const sections: { text: string; level: number; emitted: boolean }[] = []
  parts.forEach((p, i) => {
    if (p.heading) {
      const level = p.text.match(/^#+/)?.[0].length ?? 1
      while (sections.length && sections[sections.length - 1].level >= level) sections.pop()
      sections.push({ text: p.text, level, emitted: false })
    } else if (chosen.has(i)) {
      for (const section of sections) {
        if (!section.emitted) output.push(section.text)
        section.emitted = true
      }
      output.push(p.text)
    }
  })
  return output.join("\n\n")
}
