import { useState } from "react"

import type { NoteAdapterConfig } from "../types"
import { PageHeader, Tabs, Toast } from "../components"
import "./knowledgeGraph/workspace.css"
import { KnowledgeGraphPanel } from "./KnowledgeGraphPanel"
import { TopicMapPanel } from "./TopicMapPanel"

type WorkbenchView = "graph" | "topics"

export function KnowledgeGraphSection({ noteAdapter }: { noteAdapter: NoteAdapterConfig }) {
  const [status, setStatus] = useState<string | null>(null)
  const [view, setView] = useState<WorkbenchView>("graph")
  return (
    <div className="space-y-3">
      <PageHeader title="知识图谱" />
      <Tabs<WorkbenchView>
        label="图谱视图"
        value={view}
        onChange={setView}
        tabs={[
          { value: "graph", label: "关系图谱" },
          { value: "topics", label: "主题目录" },
        ]}
      >
        {view === "graph" ? (
          <KnowledgeGraphPanel onStatus={setStatus} noteAdapter={noteAdapter} />
        ) : (
          <TopicMapPanel onStatus={setStatus} noteAdapter={noteAdapter} />
        )}
      </Tabs>
      <Toast
        message={status ?? ""}
        onClose={() => setStatus(null)}
        tone={/失败|无法|错误|没有/.test(status ?? "") ? "error" : "success"}
      />
    </div>
  )
}
