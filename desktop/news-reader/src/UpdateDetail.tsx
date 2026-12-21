import type { NewsItem } from "../../src/types"
import type { describeUpdate, monitorChange } from "./updatePresentation"

function ChangeText({ value }: { value: string }) {
  return (
    <div className="reader-item-content reader-monitor-diff">
      {value.split("\n").map((line, index) => (
        <span key={index} className={line.startsWith("+") ? "is-added" : line.startsWith("-") ? "is-removed" : ""}>{line || " "}</span>
      ))}
    </div>
  )
}

export function MonitorDetail({ change }: { change: ReturnType<typeof monitorChange> }) {
  const { summary, reason, evidence, raw, isDiff } = change
  return (
    <>
      {summary && (isDiff
        ? <ChangeText value={summary} />
        : <p className="reader-item-content">{summary}</p>)}
      {reason && <p className="reader-monitor-reason"><strong>提醒原因</strong>{reason}</p>}
      {(evidence || (raw && raw !== summary)) && (
        <details className="reader-disclosure">
          <summary>查看变化详情</summary>
          {evidence && <p className="reader-item-content"><strong>变化证据</strong> {evidence}</p>}
          {raw && raw !== summary && <><strong>原始变化</strong><ChangeText value={raw} /></>}
        </details>
      )}
    </>
  )
}

type ProjectUpdate = Extract<ReturnType<typeof describeUpdate>, { kind: "github" | "model" }>

export function ProjectDetail({ item, update, original }: {
  item: NewsItem
  update: ProjectUpdate
  original: boolean
}) {
  const model = update.kind === "model" ? update.model : null
  const specs = model?.facts.filter(fact => fact.name !== "文件")
  const files = model?.facts.find(fact => fact.name === "文件")
  const highlights = [...new Set(item.agentHighlights?.map(value => value.trim()).filter(Boolean))]
  const summary = item.agentSummary?.trim()
  const content = original ? item.content : item.translatedContent || item.content
  const showSummary = summary && !highlights.includes(summary)
  const digest = item.githubActivityRepositoryDigest || item.githubActivityDay
  const notes = model && model.facts.length && !original && !item.translatedContent ? model.notes : content
  const showNotes = notes && (original || (notes !== summary && !highlights.includes(notes) && (!digest || !summary)))
  return (
    <div className="reader-project-detail">
      {specs && specs.length > 0 && !original && (
        <dl className="reader-model-facts">
          {specs.map(({ name, value }) => (
            <div key={name}><dt>{name}</dt><dd>{value}</dd></div>
          ))}
        </dl>
      )}
      {!original && highlights.length > 0 && (
        <section>
          <h3>{digest ? "近期进展" : "更新要点"}</h3>
          <ul>{highlights.map(line => <li key={line}>{line}</li>)}</ul>
        </section>
      )}
      {!original && showSummary && (highlights.length
        ? <details className="reader-disclosure"><summary>完整摘要</summary><p className="reader-item-content">{summary}</p></details>
        : <p className="reader-item-content">{summary}</p>)}
      {showNotes && (!original && (summary || highlights.length)
        ? <details className="reader-disclosure">
            <summary>{model ? "版本说明" : digest ? "动态详情" : "发布说明"}</summary>
            <p className="reader-item-content">{notes}</p>
          </details>
        : <p className="reader-item-content">{notes}</p>)}
      {files && !original && (
        <details className="reader-disclosure">
          <summary>版本文件</summary>
          <p className="reader-item-content">{files.value}</p>
        </details>
      )}
    </div>
  )
}
