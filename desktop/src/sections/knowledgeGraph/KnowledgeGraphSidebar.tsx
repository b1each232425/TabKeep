import { RefreshCw, Search } from "lucide-react"

import {
  Button,
  FilterBar,
  Toolbar,
  SelectMenu,
  SearchBox,
  Popover,
  SegmentedControl,
} from "../../components"
import type { KnowledgeGraphLayer, KnowledgeGraphNode } from "../../types"
import {
  formatGraphEdgeKind,
  formatGraphNodeKind,
  graphEdgeColor,
  graphNodeColor,
  type GraphDepth,
  type GraphFlowEdge,
  type GraphFlowNode,
  type GraphRelation,
} from "./graphModel"

export function KnowledgeGraphSidebar({
  graphLayer,
  graphSourceType,
  graphQuery,
  graphDepth,
  details,
  onDetails,
  graphData,
  graphLoading,
  graphRebuilding,
  focusNodes,
  selectedGraphNode,
  graphRelation,
  graphKindStats,
  graphEdgeStats,
  onLayerChange,
  onSourceTypeChange,
  onQueryChange,
  onLoadGraph,
  onRebuildGraph,
  onDepthChange,
  onSelectNode,
}: {
  graphLayer: KnowledgeGraphLayer
  graphSourceType: string
  graphQuery: string
  graphDepth: GraphDepth
  details: boolean
  onDetails: () => void
  graphData: { nodes: GraphFlowNode[]; edges: GraphFlowEdge[] }
  graphLoading: boolean
  graphRebuilding: boolean
  focusNodes: KnowledgeGraphNode[]
  selectedGraphNode: KnowledgeGraphNode | null
  graphRelation: GraphRelation
  graphKindStats: Record<string, number>
  graphEdgeStats: Record<string, number>
  onLayerChange: (value: KnowledgeGraphLayer) => void
  onSourceTypeChange: (value: string) => void
  onQueryChange: (value: string) => void
  onLoadGraph: () => void
  onRebuildGraph: () => void
  onDepthChange: (value: GraphDepth) => void
  onSelectNode: (node: KnowledgeGraphNode) => void
}) {
  const busy = graphLoading || graphRebuilding
  const choices =
    selectedGraphNode && !focusNodes.some((node) => node.id === selectedGraphNode.id)
      ? [selectedGraphNode, ...focusNodes]
      : focusNodes
  return (
    <>
      <FilterBar
        label="图谱筛选"
        filters={
          <>
            <SelectMenu<KnowledgeGraphLayer>
              label="关系层级"
              value={graphLayer}
              onChange={onLayerChange}
              disabled={busy}
              options={[
                { value: "all", label: "全部关系" },
                { value: "documents", label: "文档关系" },
                { value: "concepts", label: "概念关系" },
              ]}
            />
            <SelectMenu
              label="笔记来源"
              value={graphSourceType}
              onChange={onSourceTypeChange}
              disabled={busy}
              options={[
                { value: "", label: "全部来源" },
                { value: "tabkeep_note", label: "TabKeep" },
                { value: "markdown", label: "Markdown / Obsidian" },
                { value: "siyuan", label: "思源笔记" },
              ]}
            />
            <Button variant="secondary" onClick={onRebuildGraph} disabled={busy}>
              <RefreshCw size={15} />
              重建
            </Button>
          </>
        }
      >
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (!busy) onLoadGraph()
          }}
        >
          <SearchBox
            label="搜索图谱"
            value={graphQuery}
            onChange={onQueryChange}
            placeholder="搜索标题、标签、概念或路径"
          />
          <Button type="submit" disabled={busy}>
            <Search size={15} />
            应用
          </Button>
        </form>
      </FilterBar>
      <Toolbar
        label="图谱显示"
        actions={
          <>
            <Popover label="图例与统计" button="图例与统计" width={294}>
              <GraphNodeStats stats={graphKindStats} />
              <GraphEdgeStats stats={graphEdgeStats} />
            </Popover>
            <Button variant="secondary" aria-expanded={details} onClick={onDetails}>
              {details ? "收起详情" : "展开详情"}
            </Button>
          </>
        }
      >
        {!!choices.length && (
          <SelectMenu
            className="tk-center-select"
            label="中心节点"
            searchLabel="查找中心节点"
            value={selectedGraphNode?.id ?? ""}
            options={choices.map((node) => ({
              value: node.id,
              label: node.label + " · " + (graphRelation.neighborMap.get(node.id)?.length ?? 0) + " 个关联",
            }))}
            onChange={(id) => {
              const node = choices.find((n) => n.id === id)
              if (node) onSelectNode(node)
            }}
          />
        )}
        <SegmentedControl<GraphDepth>
          label="关系范围"
          value={graphDepth}
          options={[
            { value: 1, label: "一跳" },
            { value: 2, label: "二跳" },
          ]}
          onChange={onDepthChange}
        />
        {!busy && (
          <span className="text-xs text-muted-foreground">
            {graphData.nodes.length} 个节点 · {graphData.edges.length} 条关系
          </span>
        )}
      </Toolbar>
    </>
  )
}

function GraphNodeStats({ stats }: { stats: Record<string, number> }) {
  return (
    <div className="rounded-md border border-slate-200 bg-white p-3">
      <h3 className="mb-2 text-sm font-semibold text-slate-900">关系摘要</h3>
      <div className="grid grid-cols-2 gap-2 text-xs">
        {["source", "document", "tag", "heading", "concept"].map((kind) => (
          <div key={kind} className="flex items-center justify-between rounded-md bg-slate-50 px-2 py-1.5">
            <span className="flex items-center gap-1.5 text-slate-600">
              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: graphNodeColor(kind) }} />
              {formatGraphNodeKind(kind)}
            </span>
            <span className="font-medium text-slate-900">{stats[kind] ?? 0}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

function GraphEdgeStats({ stats }: { stats: Record<string, number> }) {
  return (
    <div className="rounded-md border border-slate-200 bg-white p-3">
      <h3 className="mb-2 text-sm font-semibold text-slate-900">关系类型</h3>
      <div className="grid gap-2 text-xs">
        {[
          "belongs_to_source",
          "links_to_document",
          "semantic_similar",
          "has_tag",
          "has_heading",
          "mentions_concept",
        ].map((kind) => (
          <div key={kind} className="flex items-center justify-between rounded-md bg-slate-50 px-2 py-1.5">
            <span className="flex min-w-0 items-center gap-1.5 text-slate-600">
              <span className="h-2 w-4 rounded-full" style={{ backgroundColor: graphEdgeColor(kind) }} />
              <span className="truncate">{formatGraphEdgeKind(kind)}</span>
            </span>
            <span className="font-medium text-slate-900">{stats[kind] ?? 0}</span>
          </div>
        ))}
      </div>
    </div>
  )
}
