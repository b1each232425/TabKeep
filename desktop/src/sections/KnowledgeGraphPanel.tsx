import { useEffect, useMemo, useState } from "react"
import "@xyflow/react/dist/style.css"

import { getKnowledgeGraph, rebuildKnowledgeGraph } from "../api"
import type {
  KnowledgeGraphLayer,
  KnowledgeGraphNode,
  KnowledgeGraphResponse,
  NoteAdapterConfig,
} from "../types"
import { SplitPane, Skeleton, EmptyState, Button, ConfirmDialog } from "../components"
import { errorMessage } from "../lib/errors"
import { KnowledgeGraphCanvas } from "./knowledgeGraph/KnowledgeGraphCanvas"
import { KnowledgeGraphDetailsPanel } from "./knowledgeGraph/KnowledgeGraphDetailsPanel"
import { KnowledgeGraphSidebar } from "./knowledgeGraph/KnowledgeGraphSidebar"
import {
  buildGraphRelation,
  buildVisibleGraphData,
  formatGraphEdgeKind,
  graphEdgeKindStats,
  graphFocusCandidates,
  graphNodeKindStats,
  graphNodeRelations,
  type GraphDepth,
  type GraphFlowEdge,
  type GraphSelectedRelation,
} from "./knowledgeGraph/graphModel"

export function KnowledgeGraphPanel({
  onStatus,
  noteAdapter,
}: {
  onStatus: (message: string) => void
  noteAdapter?: NoteAdapterConfig
}) {
  const [confirm, setConfirm] = useState(false)
  const [details, setDetails] = useState(true)
  const [failure, setFailure] = useState("")
  const [graphLayer, setGraphLayer] = useState<KnowledgeGraphLayer>("all")
  const [graphQuery, setGraphQuery] = useState("")
  const [graphSourceType, setGraphSourceType] = useState("")
  const [graphResult, setGraphResult] = useState<KnowledgeGraphResponse | null>(null)
  const [selectedGraphNode, setSelectedGraphNode] = useState<KnowledgeGraphNode | null>(null)
  const [selectedGraphRelation, setSelectedGraphRelation] = useState<GraphSelectedRelation | null>(null)
  const [graphDepth, setGraphDepth] = useState<GraphDepth>(1)
  const [graphLoading, setGraphLoading] = useState(false)
  const [graphRebuilding, setGraphRebuilding] = useState(false)

  const graphRelation = useMemo(
    () => buildGraphRelation(graphResult?.nodes ?? [], graphResult?.edges ?? []),
    [graphResult],
  )
  const graphNodeMap = useMemo(
    () => new Map((graphResult?.nodes ?? []).map((node) => [node.id, node])),
    [graphResult],
  )

  const selectGraphNode = (node: KnowledgeGraphNode) => {
    setSelectedGraphRelation(null)
    setSelectedGraphNode(node)
  }

  const selectedRelationKey = useMemo(
    () =>
      selectedGraphRelation
        ? `${selectedGraphRelation.source.id}->${selectedGraphRelation.target.id}:${selectedGraphRelation.kind}`
        : null,
    [selectedGraphRelation],
  )

  const graphData = useMemo(
    () =>
      buildVisibleGraphData({
        graphResult,
        relation: graphRelation,
        selectedNodeId: selectedGraphNode?.id ?? null,
        selectedRelationKey,
        depth: graphDepth,
        onSelect: selectGraphNode,
      }),
    [graphDepth, graphRelation, graphResult, selectedGraphNode?.id, selectedRelationKey],
  )

  const focusNodes = useMemo(() => graphFocusCandidates(graphResult?.nodes ?? [], 300), [graphResult])

  const selectedNeighbors = useMemo(() => {
    if (!selectedGraphNode || !graphResult) return []
    const nodeMap = new Map(graphResult.nodes.map((node) => [node.id, node]))
    return (graphRelation.neighborMap.get(selectedGraphNode.id) ?? [])
      .map((nodeId) => nodeMap.get(nodeId))
      .filter((node): node is KnowledgeGraphNode => Boolean(node))
  }, [graphRelation.neighborMap, graphResult, selectedGraphNode])

  const selectedOutgoing = useMemo(
    () => graphNodeRelations(selectedGraphNode?.id ?? null, graphResult, graphRelation, "out"),
    [graphRelation, graphResult, selectedGraphNode],
  )
  const selectedIncoming = useMemo(
    () => graphNodeRelations(selectedGraphNode?.id ?? null, graphResult, graphRelation, "in"),
    [graphRelation, graphResult, selectedGraphNode],
  )
  const graphKindStats = useMemo(() => graphNodeKindStats(graphResult?.nodes ?? []), [graphResult])
  const graphEdgeStats = useMemo(() => graphEdgeKindStats(graphResult?.edges ?? []), [graphResult])

  const loadGraph = async () => {
    setFailure("")
    setGraphLoading(true)
    try {
      const result = await getKnowledgeGraph({
        layer: graphLayer,
        query: graphQuery,
        sourceType: graphSourceType,
        limit: 300,
      })
      if (!result.ok) {
        setFailure(result.error ?? "知识图谱加载失败")
        return
      }
      setGraphResult(result)
      setSelectedGraphRelation(null)
      setSelectedGraphNode(graphFocusCandidates(result.nodes)[0] ?? null)
    } catch (err) {
      setFailure(`知识图谱加载失败: ${errorMessage(err)}`)
    } finally {
      setGraphLoading(false)
    }
  }

  useEffect(() => {
    loadGraph()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const rebuildGraph = async () => {
    setGraphRebuilding(true)
    try {
      const result = await rebuildKnowledgeGraph()
      if (!result.ok) {
        onStatus(result.error ?? "知识图谱重建失败")
        return
      }
      onStatus(`知识图谱已重建：${result.nodes} 个节点，${result.edges} 条关系`)
      await loadGraph()
    } catch (err) {
      onStatus(`知识图谱重建失败: ${errorMessage(err)}`)
    } finally {
      setGraphRebuilding(false)
    }
  }

  const selectGraphEdge = (edge: GraphFlowEdge) => {
    const source = graphNodeMap.get(edge.source)
    const target = graphNodeMap.get(edge.target)
    if (!source || !target) return
    setDetails(true)
    setSelectedGraphRelation({ source, target, kind: edge.data?.kind ?? "related" })
    setSelectedGraphNode(source)
  }

  const copySelectedGraphRelation = async () => {
    if (!selectedGraphRelation) return
    const text = `${selectedGraphRelation.source.label} --${formatGraphEdgeKind(selectedGraphRelation.kind)}--> ${selectedGraphRelation.target.label}`
    try {
      await navigator.clipboard.writeText(text)
      onStatus("关系已复制")
    } catch (err) {
      onStatus(`复制关系失败: ${errorMessage(err)}`)
    }
  }

  return (
    <section className="tk-graph-space space-y-3">
      <KnowledgeGraphSidebar
        graphLayer={graphLayer}
        graphSourceType={graphSourceType}
        graphQuery={graphQuery}
        graphDepth={graphDepth}
        details={details}
        onDetails={() => setDetails(!details)}
        graphData={graphData}
        graphLoading={graphLoading}
        graphRebuilding={graphRebuilding}
        focusNodes={focusNodes}
        selectedGraphNode={selectedGraphNode}
        graphRelation={graphRelation}
        graphKindStats={graphKindStats}
        graphEdgeStats={graphEdgeStats}
        onLayerChange={setGraphLayer}
        onSourceTypeChange={setGraphSourceType}
        onQueryChange={setGraphQuery}
        onLoadGraph={loadGraph}
        onRebuildGraph={() => setConfirm(true)}
        onDepthChange={setGraphDepth}
        onSelectNode={selectGraphNode}
      />
      {failure ? (
        <EmptyState
          title="无法加载图谱"
          description={failure}
          action={<Button onClick={loadGraph}>重试</Button>}
        />
      ) : graphLoading || graphRebuilding ? (
        <Skeleton label={graphRebuilding ? "正在重建图谱" : "正在读取关系"} rows={7} />
      ) : !graphData.nodes.length ? (
        <EmptyState
          title="暂无匹配的关系"
          description="调整关键词或来源后再试。首次使用请先同步知识库并重建图谱。"
        />
      ) : (
        <SplitPane
          className={"tk-map-grid" + (!details ? " tk-map-wide" : "")}
          label="图谱画布宽度"
          initial={68}
          min={42}
          max={77}
          first={
            <KnowledgeGraphCanvas
              graphData={graphData}
              graphDepth={graphDepth}
              selectedGraphNode={selectedGraphNode}
              onSelectNode={selectGraphNode}
              onSelectEdge={selectGraphEdge}
            />
          }
        >
          <div hidden={!details} className="tk-graph-info" key={selectedGraphNode?.id}>
            <KnowledgeGraphDetailsPanel
              selectedGraphNode={selectedGraphNode}
              selectedGraphRelation={selectedGraphRelation}
              selectedNeighbors={selectedNeighbors}
              selectedOutgoing={selectedOutgoing}
              selectedIncoming={selectedIncoming}
              graphRelation={graphRelation}
              noteAdapter={noteAdapter}
              onStatus={onStatus}
              onSelectNode={selectGraphNode}
              onCopyRelation={copySelectedGraphRelation}
            />
          </div>
        </SplitPane>
      )}
      <ConfirmDialog
        open={confirm}
        title="重新生成图谱？"
        description="将根据当前知识库索引重新计算节点和关系。原笔记会保留。"
        confirmLabel="重建图谱"
        onCancel={() => setConfirm(false)}
        onConfirm={() => {
          setConfirm(false)
          void rebuildGraph()
        }}
      />
    </section>
  )
}
