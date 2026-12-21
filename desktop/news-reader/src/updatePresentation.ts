import type { NewsItem, NewsSource } from "../../src/types"

export function projectName(title: string): string {
  return title.replace(/^Release notes from\s+/i, "").trim() || title
}

// 智能监控将各段合并存入正文。只有完整的结尾标记才触发拆分，普通列表和文字差异保留原貌。
export function monitorChange(content: string, title: string) {
  const marker = "\n\n原始变化：\n"
  const index = content.indexOf(marker)
  const raw = (index < 0 ? content : content.slice(index + marker.length)).trim()
  const parts = index < 0 ? [] : content.slice(0, index).split(/\n\n(?=判断依据：|变化证据：)/)
  const summary = parts.shift()?.trim() || ""
  const reason = parts.find(part => part.startsWith("判断依据："))?.slice(5).trim()
  const evidence = parts.find(part => part.startsWith("变化证据："))?.slice(5).trim()
  const headline = summary || raw
  return {
    summary: headline === title.trim() ? "" : headline,
    reason,
    evidence: evidence === raw ? "" : evidence,
    raw: index < 0 ? "" : raw,
    isDiff: !summary || summary === raw,
  }
}

// 使用采集器保存的原始字段，避免翻译改变模型名、底模或触发词。
function modelInfo(content: string) {
  const [fields, ...notes] = content.split("\n\n更新说明：\n")
  const facts = fields.split("\n\n").flatMap(line => {
    const match = /^(模型类型|底模|触发词|文件)：(.+)$/s.exec(line)
    return match ? [{ name: match[1], value: match[2] }] : []
  })
  const specs = facts.filter(fact => fact.name === "模型类型" || fact.name === "底模")
  return { facts, specs: specs.map(fact => fact.value).join(" · "), notes: notes.join("\n\n") }
}

export function describeUpdate(item: NewsItem, type: NewsSource["sourceType"] | undefined, original: boolean) {
  const title = original ? item.title : item.translatedTitle || item.title
  const content = original ? item.content : item.translatedContent || item.content
  const activity = Boolean(item.githubActivityRepositoryDigest || item.githubActivityDay)
  if (type === "web_monitor") {
    const change = monitorChange(item.content, item.title)
    const added = change.isDiff && change.summary.split("\n").find(line => line.startsWith("+"))
    return {
      kind: "monitor", title, label: item.sourceTitle, change,
      preview: added ? added.slice(1).trim() : change.summary,
      action: "打开原网页",
    } as const
  }
  const preview = original ? content : item.agentHighlights?.find(value => value.trim()) || item.agentSummary
  if (type === "github" || activity) {
    const project = projectName(item.sourceTitle)
    const name = project.split("/").pop() || project
    const release = title.replace(/^release\s+(?=v?\d)/i, "")
    const count = item.githubActivityEventCount
    const label = activity ? "GitHub · 项目动态" + (count ? " · " + count + " 条" : "") : "GitHub · 版本发布"
    return {
      kind: "github", label,
      title: activity || title.toLowerCase().includes(name.toLowerCase()) ? title : project + " " + release,
      preview: preview || content,
      action: activity ? "在 GitHub 查看" : "查看发布页",
    } as const
  }
  if (type === "huggingface" || type === "steam") {
    const steam = type === "steam"
    return { kind: "article", title, label: (steam ? "Steam" : "Hugging Face") + " · " + item.sourceTitle,
      preview: preview || content, action: steam ? "在 Steam 查看" : "在 Hugging Face 查看" } as const
  }
  if (type === "civitai") {
    const model = modelInfo(item.content)
    return {
      kind: "model", title, model,
      label: "Civitai · " + (model.specs || "模型版本"),
      preview: preview || model.notes || (model.facts.length ? "" : content),
      action: "查看模型版本",
    } as const
  }
  return { kind: "article", title, label: item.sourceTitle, preview: item.agentSummary || content, action: "阅读原文" } as const
}
