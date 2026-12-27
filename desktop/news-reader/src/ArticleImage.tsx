import { useState } from "react"
import { ChevronLeft, ChevronRight, ImageOff, ZoomIn, ZoomOut } from "lucide-react"
import type { NewsItem } from "../../src/types"
import { ReaderDialog } from "./ReaderDialog"

export function ArticleImage({ item, items, title }: { item: NewsItem; items: NewsItem[]; title: string }) {
  const [gallery, setGallery] = useState<NewsItem[]>([])
  const [index, setIndex] = useState(0)
  const [zoom, setZoom] = useState(false)
  const [failed, setFailed] = useState(false)
  const [previewFailed, setPreviewFailed] = useState(false)
  const current = gallery[index]
  const step = (offset: number) => {
    setZoom(false)
    setPreviewFailed(false)
    setIndex(old => (old + offset + gallery.length) % gallery.length)
  }
  const toggle = () => setZoom(value => !value)
  if (!item.imageUrl) return null
  if (failed) return <div className="reader-detail-image"><span className="reader-item-thumbnail-fallback" aria-label="图片无法显示"><ImageOff /></span></div>
  return <>
    <button type="button" className="reader-detail-image" aria-label="查看大图" onClick={() => {
      const images = items.filter(row => row.imageUrl)
      const start = images.findIndex(row => row.id === item.id)
      setGallery(start < 0 ? [item] : images)
      setIndex(Math.max(start, 0))
      setZoom(false)
      setPreviewFailed(false)
    }}>
      <img className="reader-detail-image-content" src={item.imageUrl} alt={title + " 的配图"}
        loading="lazy" decoding="async" onError={() => setFailed(true)} />
    </button>
    {current && <ReaderDialog title={gallery.length > 1 ? "列表配图" : "文章配图"} onClose={() => setGallery([])}
      onKeyDown={event => {
        if (gallery.length > 1 && (event.key === "ArrowRight" || event.key === "ArrowLeft")) {
          event.preventDefault()
          event.stopPropagation()
          step(event.key === "ArrowRight" ? 1 : -1)
        }
      }}
      actions={<>
        {gallery.length > 1 && <>
          <button type="button" aria-label="上一张" onClick={() => step(-1)}><ChevronLeft size={17} /></button>
          <span>{index + 1} / {gallery.length}</span>
          <button type="button" aria-label="下一张" onClick={() => step(1)}><ChevronRight size={17} /></button>
        </>}
        <button type="button" disabled={previewFailed} onClick={toggle} aria-label={zoom ? "适应窗口" : "放大图片"}>
          {zoom ? <ZoomOut size={17} /> : <ZoomIn size={17} />}
        </button>
      </>}>
      <figure className="article-gallery">
        <div key={index} data-zoom={zoom}>
          {previewFailed ? "图片无法显示" : <img src={current.imageUrl!} alt="文章配图" onClick={toggle} onError={() => setPreviewFailed(true)} />}
        </div>
        <figcaption aria-live="polite">{current.translatedTitle || current.title}</figcaption>
      </figure>
    </ReaderDialog>}
  </>
}
