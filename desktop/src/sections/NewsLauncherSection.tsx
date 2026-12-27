import { useEffect, useState } from "react"
import { isTauriRuntime, type ReaderTarget } from "../api/client"
import { ArrowUpRight, PanelsTopLeft } from "lucide-react"
import { listNewsSources } from "../api/news"
import type { NewsSourceListResponse } from "../types"
import { PageHeader, StatCard, Skeleton } from "../components"
import { Button, Notice } from "../components/primitives"

export function NewsLauncherSection({
  opening,
  message,
  error,
  onOpen,
}: {
  opening: boolean
  message: string
  error: string
  onOpen: (target: ReaderTarget) => void
}) {
  const [sources, setSources] = useState<NewsSourceListResponse>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    function refresh() {
      void listNewsSources()
        .then((result) => {
          if (active) {
            setSources(result)
            setFailed(false)
          }
        })
        .catch(() => {
          if (active) setFailed(true)
        })
    }
    refresh()
    window.addEventListener("focus", refresh)
    return () => {
      active = false
      window.removeEventListener("focus", refresh)
    }
  }, [])
  const errors = sources?.items.filter((source) => source.lastError) ?? []
  return (
    <section className="space-y-5">
      <PageHeader
        title="资讯"
        description="可在「设置 → 通用」中更改资讯的默认打开方式。"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {isTauriRuntime() && <Button type="button" disabled={opening} onClick={() => onOpen("window")}>
              <PanelsTopLeft aria-hidden="true" className="h-4 w-4" />打开独立窗口
            </Button>}
            <Button variant="secondary" type="button" disabled={opening} onClick={() => onOpen("browser")}>
              <ArrowUpRight aria-hidden="true" className="h-4 w-4" />在浏览器中打开资讯
            </Button>
          </div>
        }
      />
      {error ? <Notice tone="warning">{error}</Notice> : message && <Notice tone="success">{message}</Notice>}
      {failed ? (
        <Notice tone="warning">暂时无法读取订阅概况。</Notice>
      ) : !sources ? (
        <Skeleton rows={3} />
      ) : (
        <>
          <div className="grid grid-cols-3 gap-3">
            <StatCard title="订阅源" value={sources.items.length} />
            <StatCard title="已收录资讯" value={sources.totalItemCount.toLocaleString("zh-CN")} />
            <StatCard title="最近检查失败的来源" value={errors.length} warning={!!errors.length} />
          </div>
          {!!errors.length && (
            <Notice tone="warning">
              请在阅读页检查以下来源的订阅状态。
              {errors
                .slice(0, 4)
                .map((source) => source.title)
                .join("、")}
              {errors.length > 4 && "等"}
            </Notice>
          )}
        </>
      )}
    </section>
  )
}
