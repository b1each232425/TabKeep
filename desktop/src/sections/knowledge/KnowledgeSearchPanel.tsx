import { useState } from "react"
import { Button, DetailLayout, EmptyState, SearchBox, SelectMenu, Skeleton, Toolbar } from "../../components"
import { formatSourceType } from "./knowledgeFormat"
import type { KnowledgeSearchResponse } from "../../types"
import { CitationList } from "./CitationList"

export function KnowledgeSearchPanel({
  searchQuery,
  searchResult,
  searching,
  onQueryChange,
  onSearch,
  onStatus,
}: {
  searchQuery: string
  searchResult: KnowledgeSearchResponse | null
  searching: boolean
  onQueryChange: (value: string) => void
  onSearch: () => void
  onStatus: (message: string) => void
}) {
  return (
    <section className="space-y-4">
      <form
        className="flex min-w-0 gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          if (searchQuery.trim() && !searching) onSearch()
        }}
      >
        <SearchBox
          label="搜索知识库"
          value={searchQuery}
          onChange={onQueryChange}
          placeholder="搜索项目方案、错误信息或笔记主题"
        />
        <Button type="submit" disabled={!searchQuery.trim()} loading={searching}>
          搜索
        </Button>
      </form>
      {searching ? (
        <Skeleton label="正在搜索文档" />
      ) : searchResult && !searchResult.ok ? null : searchResult?.items.length ? (
        <DocumentResults result={searchResult} onStatus={onStatus} />
      ) : searchResult ? (
        <EmptyState
          title="没有匹配的文档"
          description="换个关键词，或在「同步与索引」中检查文档是否已同步。"
        />
      ) : (
        <EmptyState title="在知识库中查找文档" description="输入关键词后按回车，查看相关文档和命中的段落。" />
      )}
      {!searching && searchResult?.rerankMessage && (
        <div className="tk-muted-box">{searchResult.rerankMessage}</div>
      )}
    </section>
  )
}

function DocumentResults({
  result,
  onStatus,
}: {
  result: KnowledgeSearchResponse
  onStatus: (message: string) => void
}) {
  const [source, setSource] = useState("")
  const [selected, setSelected] = useState("")
  const sources = [...new Set(result.items.map((item) => item.sourceType).filter(Boolean))]
  // 按首次命中的顺序展示文档，保留文档内的段落顺序。
  const documents = new Map<string, number[]>()
  result.items.forEach((item, i) => {
    if (source && item.sourceType !== source) return
    const indexes = documents.get(item.documentId) ?? []
    indexes.push(i)
    documents.set(item.documentId, indexes)
  })
  const entries = [...documents]
  const [current, indexes] = entries.find(([id]) => id === selected) ?? entries[0]
  return (
    <>
      <Toolbar
        actions={
          <SelectMenu
            label="文档来源"
            value={source}
            onChange={(value) => {
              setSource(value)
              setSelected("")
            }}
            options={[
              { value: "", label: "全部来源" },
              ...sources.map((value) => ({ value, label: formatSourceType(value) })),
            ]}
          />
        }
      >
        <h2 className="tk-panel-title">{entries.length} 篇文档</h2>
        {result.rerankUsed && <span className="text-xs text-muted-foreground">已按相关性重排</span>}
      </Toolbar>
      <DetailLayout
        list={entries.map(([id, hits]) => {
          const item = result.items[hits[0]]
          return (
            <button
              type="button"
              key={id}
              className="tk-detail-choice"
              aria-pressed={id === current}
              onClick={() => setSelected(id)}
            >
              <span className="truncate font-medium" title={item.title}>
                {item.title || "未命名文档"}
              </span>
              <span className="truncate text-xs text-slate-600">
                {formatSourceType(item.sourceType)} · {hits.length} 处匹配
              </span>
            </button>
          )
        })}
      >
        <CitationList
          key={current}
          items={indexes.map((i) => result.items[i])}
          documentView
          emptyText="暂无匹配段落"
          onStatus={onStatus}
        />
      </DetailLayout>
    </>
  )
}
