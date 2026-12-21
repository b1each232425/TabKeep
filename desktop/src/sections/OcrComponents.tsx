import { useEffect, useRef, useState } from "react"
import { Download } from "lucide-react"
import { backendRequest } from "../api/client"
import { Button, Checkbox, Dialog } from "../components"

type Package = {
  id: "paddle" | "manga"
  size: number
  installed: boolean
  busy?: boolean
  received?: number
  error?: string
}

type Terms = {
  summary: string
  revision: string
  notice: string
  documents: Record<string, string>
}

function componentName(id: Package["id"]) {
  return id === "paddle" ? "PaddleOCR" : "MangaOCR"
}

export function OcrComponents({ only, onReady }: { only?: Package["id"]; onReady?: () => void } = {}) {
  const [packages, setPackages] = useState<Package[]>([])
  const [error, setError] = useState("")
  const [pending, setPending] = useState(false)
  const visible = packages.filter(item => !only || item.id === only)
  const busy = visible.some(item => item.busy)
  const ready = !!only && visible.some(item => item.installed)
  const resumed = useRef(false)
  useEffect(() => {
    if (!ready || resumed.current || !onReady) return
    resumed.current = true
    onReady()
  }, [ready, onReady])
  const [review, setReview] = useState<{ item: Package, terms: Terms } | null>(null)
  const [accepted, setAccepted] = useState(false)

  async function showTerms(item: Package) {
    setPending(true)
    setAccepted(false)
    try {
      const terms = await backendRequest<Terms>("GET", "/ocr/components/" + item.id + "/terms")
      setReview({ item, terms })
      setError("")
    } catch {
      setError("暂时无法读取许可条款，请稍后再试。")
    } finally {
      setPending(false)
    }
  }

  async function load(install?: NonNullable<typeof review>) {
    setPending(true)
    try {
      setPackages(install
        ? await backendRequest<Package[]>("POST", "/ocr/components/" + install.item.id,
            { acceptedRevision: install.terms.revision })
        : await backendRequest<Package[]>("GET", "/ocr/components"))
      setError("")
    } catch (e) {
      setError(e instanceof Error ? e.message : "暂时无法读取组件状态")
    } finally {
      setPending(false)
    }
  }

  useEffect(() => { void load() }, [])
  useEffect(() => {
    if (!busy || pending || error) return
    const timer = setTimeout(() => void load(), 1000)
    return () => clearTimeout(timer)
  }, [busy, pending, error])

  return <section className="tk-panel">
    <div className="tk-panel-header">
      <h2 className="tk-panel-title">{only ? "安装后自动继续识别" : "文字识别组件"}</h2>
      {!only && <span className="text-xs text-muted-foreground">按需安装，可独立使用</span>}
    </div>
    <div className="tk-panel-body space-y-4">
      {error && <div role="alert">{error} <Button variant="secondary" onClick={() => void load()}>重试</Button></div>}
      {only && !error && !visible.length && <p>{pending ? "正在检查组件…" : "当前版本没有可用的组件包"}</p>}
      {visible.map(item => {
        const progress = item.size ? Math.floor(100 * (item.received ?? 0) / item.size) : 0
        return <div key={item.id} className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <strong>{componentName(item.id)}</strong>
            <p className="text-xs text-muted-foreground">{item.id === "paddle" ? "识别普通截图、文档和字幕" : "识别日语漫画中的对白和竖排文字，安装后可离线识别"}</p>
            {item.error && <p role="alert" className="text-sm text-destructive">{item.error}</p>}
          </div>
          {item.installed ? <div className="flex items-center gap-3">
            <span className="text-sm text-muted-foreground">已安装</span>
            <Button variant="secondary" disabled={pending} onClick={() => void showTerms(item)}>查看许可</Button>
          </div>
            : item.busy ? <span role="status">{progress >= 100 ? "正在安装" : `正在下载 ${progress}%`}</span>
            : item.size ? <Button variant="secondary" disabled={pending || busy} onClick={() => void showTerms(item)}>
              <Download className="h-4 w-4" />{item.error ? "重试" : "下载安装"} · {Math.ceil(item.size / 1048576)} MiB
            </Button> : <span className="text-sm text-muted-foreground">暂无可用安装包</span>}
        </div>
      })}
    </div>
    {review && <Dialog open title={componentName(review.item.id) + " 许可条款"}
      onClose={() => setReview(null)}
      footer={<>
        <Button variant="secondary" onClick={() => setReview(null)}>{review.item.installed ? "关闭" : "取消"}</Button>
        {!review.item.installed && <Button disabled={!accepted || pending || busy} onClick={() => {
          setReview(null)
          void load(review)
        }}>下载安装 · {Math.ceil(review.item.size / 1048576)} MiB</Button>}
      </>}>
      <div className="space-y-4 text-sm">
        <p className="leading-relaxed">{review.terms.summary}</p>
        <div className="divide-y rounded-lg border px-3">
          {Object.entries({ "模型来源与修改说明": review.terms.notice, ...review.terms.documents }).map(([file, text]) =>
            <details key={file} className="py-2">
              <summary className="cursor-pointer">{file}</summary>
              <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-all text-xs leading-relaxed" tabIndex={0}>{text}</pre>
            </details>)}
        </div>
        {!review.item.installed && <Checkbox checked={accepted} onChange={setAccepted}
          label={"我已阅读并同意 " + componentName(review.item.id) + " 的组件许可条款"} />}
      </div>
    </Dialog>}
  </section>
}
