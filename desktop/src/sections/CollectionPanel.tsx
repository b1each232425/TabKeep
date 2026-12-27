import { useEffect, useRef, useState } from "react"
import { Check, FolderCheck, FolderInput } from "lucide-react"
import { BackendRequestError, backendRequest } from "../api/client"
import type { NoteAdapterConfig } from "../types"
import { Button, Checkbox, Disclosure, FormRow, Notice, TagInput, SelectMenu, Switch } from "../components"

type Rule = { domain: string; kind: string; folder: string; tags: string }
type Settings = {
  enabled: boolean
  confirm: boolean
  similar: boolean
  learn: boolean
  create: boolean
  fallback: string
  preferences: string
  templates: boolean
  tags: boolean
  dedupe: boolean
  related: boolean
  rules: Rule[]
}
type Config = { settings: Settings; kinds: string[]; folders: string[]; obsidian: boolean; siyuan?: boolean; revision?: string }
const path = "/notes/collection"
const version = (data?: Config) => data?.revision ? "?revision=" + encodeURIComponent(data.revision) : ""

type Preview = { folder: string; reason: string; create?: boolean; needsConfirmation?: boolean; kind: string }

function CollectionPreview({ data, conflict }: { data: Config; conflict: () => void }) {
  const [title, setTitle] = useState("")
  const [url, setUrl] = useState("")
  const [result, setResult] = useState<Preview>()
  const [error, setError] = useState("")
  const [waiting, setWaiting] = useState(false)
  const request = useRef(0)

  // 改过示例或任一设置后，之前的推荐不再对应当前表单。
  useEffect(() => {
    setResult(undefined)
    setError("")
    setWaiting(false)
    return () => { request.current++ }
  }, [title, url, data])

  async function preview() {
    const id = ++request.current
    setWaiting(true)
    setError("")
    setResult(undefined)
    try {
      const info = await backendRequest<Preview>("POST", path + "/preview" + version(data), {
        settings: data.settings, title: title.trim(), url: url.trim(),
      })
      if (id === request.current) setResult(info)
    } catch (err) {
      if (id !== request.current) return
      if (err instanceof BackendRequestError && err.status === 409) conflict()
      else setError(err instanceof Error ? err.message : "暂时无法预览，请重试。")
    } finally {
      if (id === request.current) setWaiting(false)
    }
  }

  return (
    <Disclosure title="预览整理效果" className="border-t border-border pt-4 text-sm">
      <form className="mt-3 space-y-3" onSubmit={event => { event.preventDefault(); if (!waiting) void preview() }}>
        <p className="text-xs leading-5 text-slate-500">
          使用当前设置，不会打开网页或写入笔记。
          {data.settings.similar && "主模型和语义检索均开启时，标题和候选目录名可能会发送给已配置的模型。"}
        </p>
        <div className="grid min-w-0 items-end gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
          <label className="grid min-w-0 gap-1">网页标题
            <input className="tk-input" value={title} maxLength={1024} placeholder="例如 Java 面试题" onChange={e => setTitle(e.target.value)} />
          </label>
          <label className="grid min-w-0 gap-1">网页地址
            <input type="url" required className="tk-input" value={url} maxLength={8192} placeholder="https://example.org/" onChange={e => setUrl(e.target.value)} />
          </label>
          <Button type="submit" variant="secondary" disabled={waiting || !url.trim()}>{waiting ? "预览中…" : "预览"}</Button>
        </div>
        <div aria-live="polite">
          {error && <Notice tone="warning">{error}</Notice>}
          {result && <div className="space-y-1 break-words rounded-md bg-slate-50 px-3 py-2">
            <p className="font-medium">{result.folder
              ? (result.create ? "将新建目录" : "保存目录") + "　" + result.folder
              : data.siyuan ? "收藏时选择笔记本或父文档" : "按日期保存"}</p>
            <p className="text-xs text-slate-600">{[result.kind, result.reason, result.needsConfirmation && "保存前会请你确认"].filter(Boolean).join(" · ")}</p>
          </div>}
        </div>
      </form>
    </Disclosure>
  )
}

export function CollectionPanel({
  note,
  active,
  reloadLocation,
}: {
  active: boolean
  note: NoteAdapterConfig | null
  reloadLocation: () => Promise<void>
}) {
  const needsSetup = !note || (note.provider === "obsidian" && !note.vault?.trim())
  const provider =
    note?.provider === "siyuan"
      ? "思源笔记"
      : note?.provider === "obsidian"
        ? "Obsidian / Markdown 文件夹"
        : "本地 Markdown"
  const [data, setData] = useState<Config>()
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState<Settings>()
  const [error, setError] = useState("")
  const [changed, setChanged] = useState(false)
  const running = useRef(false)
  const options = data?.settings

  const dirty = options !== saved

  async function request(action: "load" | "save" | "reload") {
    if (running.current) return
    running.current = true
    setBusy(true)
    setError("")
    try {
      if (action === "reload") await reloadLocation()
      const result = action === "save"
        ? await backendRequest<Config>("POST", path + version(data), options)
        : await backendRequest<Config>("GET", path)
      setData(result)
      setSaved(result.settings)
      setChanged(false)
    } catch (err) {
      if (err instanceof BackendRequestError && err.status === 409) setChanged(true)
      else setError(err instanceof Error ? err.message : String(err))
    } finally {
      running.current = false
      setBusy(false)
    }
  }

  useEffect(() => {
    if (active && !dirty) void request("load")
  }, [active])

  function change(patch: Partial<Settings>) {
    if (!data) return
    setData({ ...data, settings: { ...data.settings, ...patch } })
    setError("")
  }

  function edit(index: number, patch: Partial<Rule>) {
    change({ rules: options?.rules.map((rule, i) => (i === index ? { ...rule, ...patch } : rule)) })
  }

  return (
    <section className="tk-panel">
      <div className="tk-panel-header">
        <div>
          <h2 className="tk-panel-title">智能归档</h2>
          {!needsSetup && <p className="mt-1 text-xs text-slate-500">新收藏保存到 {provider}</p>}
        </div>
        {!needsSetup && options && (
          <Switch label="整理新收藏" checked={options.enabled} disabled={busy}
            onChange={(enabled) => change({ enabled })} />
        )}
      </div>
      <div className="tk-panel-body space-y-3">
        {error && <Notice tone="warning">{error}</Notice>}
        {changed && <Notice tone="warning">
          收藏位置或归档设置已更改。{dirty && "请先复制要保留的内容。"}
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => request("reload")}>
            {dirty ? "放弃本次修改并重新加载" : "重新加载"}
          </Button>
        </Notice>}
        {!data && busy && <p className="text-sm text-slate-500">正在读取归档位置…</p>}
        {!data && !busy && !changed && <Button onClick={() => request("load")}>重新加载</Button>}
        {data && options && (
          <>
            {needsSetup && (
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span>请先在笔记集成中选择收藏的保存位置。</span>
              </div>
            )}
            {!needsSetup && !options.enabled && (
              <p className="text-sm text-slate-600">{data.obsidian || data.siyuan
                ? "开启后，TabKeep 会为新收藏推荐保存目录，可在保存前确认。"
                : "开启后，TabKeep 会根据网页类型调整摘要重点。"}</p>
            )}
            {!needsSetup && options.enabled && (
              <fieldset disabled={busy} className="min-w-0 space-y-5">
                {data.obsidian || data.siyuan ? (
                  <>
                    <fieldset className="min-w-0">
                      <legend className="mb-2 text-sm font-medium">保存方式</legend>
                      <div className="grid gap-3 sm:grid-cols-2">
                        {[
                          { confirm: true, icon: FolderCheck, title: "确认后保存", hint: "先看推荐目录，可以改选其他位置。" },
                          { confirm: false, icon: FolderInput, title: "自动保存", hint: "匹配明确时直接保存，拿不准时由你选择。按住 Shift 可手动选择。" },
                        ].map(({ confirm, icon: Icon, title, hint }) => (
                          <label key={title} className="relative cursor-pointer">
                            <input type="radio" name="collection-mode" className="peer sr-only"
                              checked={options.confirm === confirm} onChange={() => change({ confirm })} />
                            <span className="flex h-full items-start gap-3 rounded-lg border border-border p-4 hover:bg-slate-50 peer-checked:border-blue-500 peer-checked:bg-blue-50/60 peer-focus-visible:ring-2 peer-focus-visible:ring-blue-500">
                              <Icon size={19} aria-hidden className="mt-0.5 shrink-0 text-blue-700" />
                              <span className="min-w-0 flex-1">
                                <span className="block text-sm font-medium">{title}</span>
                                <span className="mt-1 block text-xs leading-5 text-slate-500">{hint}</span>
                              </span>
                              {options.confirm === confirm && <Check size={17} aria-hidden className="shrink-0 text-blue-700" />}
                            </span>
                          </label>
                        ))}
                      </div>
                    </fieldset>
                    <p className="text-xs leading-5 text-slate-500">
                      指定的规则和整理偏好优先。{options.similar && "主模型和语义检索均开启时，推荐会将网页标题、部分正文和候选目录名发送给已配置的模型，可能产生费用。已有笔记正文仅在本地匹配。"}
                    </p>
                    <div className="space-y-2">
                      <label htmlFor="collection-prefs" className="block text-sm font-medium">
                        整理偏好 <span className="text-xs font-normal text-slate-500">可选</span>
                      </label>
                      <textarea id="collection-prefs" rows={3} maxLength={3000}
                        className="tk-textarea resize-y"
                        placeholder={"面试资料放到 求职/面试\nLoRA 和 ComfyUI 放到 AI 绘画"}
                        value={options.preferences} onChange={e => change({ preferences: e.target.value })} />
                      <p className="text-xs leading-5 text-slate-500">
                        每行写一条，优先匹配靠前的偏好。留空时自动推荐目录。
                        {data.siyuan && "路径从笔记本名称开始，匹配会读取思源文档标题和正文片段。选择父文档会新建子文档。"}
                      </p>
                    </div>
                    {options.fallback && !data.folders.includes(options.fallback) && (
                      <Notice tone="warning">默认目录已失效，请在「保存选项」中重新选择。</Notice>
                    )}
                    <Disclosure title="保存选项" className="border-t border-border pt-4 text-sm">
                      <div className="mt-3 space-y-3">
                        <FormRow label="没有匹配时保存到">
                          <SelectMenu label="默认目录" searchLabel="搜索目录" value={options.fallback}
                            onChange={fallback => change({ fallback })}
                            options={[{ value: "", label: data.siyuan ? "默认笔记本或收藏时选择" : "按日期保存" },
                              ...(options.fallback && !data.folders.includes(options.fallback)
                                ? [{ value: options.fallback, label: "目录已失效，请重新选择" }] : []),
                              ...data.folders.map(value => ({ value, label: value }))]} />
                        </FormRow>
                        {data.siyuan && <Button variant="ghost" disabled={dirty} onClick={() => request("load")}>刷新文档列表</Button>}
                        <div className="grid gap-2 sm:grid-cols-2">
                          <Checkbox label="允许新建偏好中的目录" checked={options.create} onChange={create => change({ create })} />
                          <Checkbox label="参考相似笔记和语义匹配" checked={options.similar} onChange={similar => change({ similar })} />
                          <Checkbox label="记住手动选择的目录" checked={options.learn} onChange={learn => change({ learn })} />
                          <Checkbox label="自动添加标签" checked={options.tags} onChange={tags => change({ tags })} />
                          <Checkbox label="添加关联笔记" checked={options.related} onChange={related => change({ related })} />
                        </div>
                      </div>
                    </Disclosure>
                    {!changed && <CollectionPreview data={data} conflict={() => setChanged(true)} />}
                  </>
                ) : (
                  <Checkbox label="按网页类型调整摘要重点" checked={options.templates} onChange={templates => change({ templates })} />
                )}
                <Disclosure title={options.rules.length ? `自定义规则（${options.rules.length}）` : "自定义规则"} className="space-y-3 border-t border-border pt-4 text-sm">
                  <p className="text-xs text-slate-500">留空域名时按网页类型匹配。{(data.obsidian || data.siyuan) && "指定目录优先于整理偏好。"}</p>
                  {options.rules.map((rule, i) => (
                    <div key={i} className="grid min-w-0 gap-3 rounded-lg border border-border p-3 sm:grid-cols-2">
                      <label className="grid min-w-0 gap-1">
                        域名
                        <input
                          className="tk-input"
                          value={rule.domain}
                          placeholder="例如 github.com"
                          onChange={(e) => edit(i, { domain: e.target.value })}
                        />
                      </label>
                      <label className="grid min-w-0 gap-1">
                        网页类型
                        <SelectMenu
                          label="网页类型"
                          value={rule.kind}
                          onChange={(kind) => edit(i, { kind })}
                          options={data.kinds.map((value) => ({ label: value, value }))}
                        />
                      </label>
                      {(data.obsidian || data.siyuan) && (
                        <label className="grid min-w-0 gap-1">
                          指定目录（可选）
                          <SelectMenu
                            label="指定目录"
                            searchLabel="搜索目录"
                            value={rule.folder}
                            onChange={(folder) => edit(i, { folder })}
                            options={[
                              { value: "", label: "自动匹配" },
                              ...(rule.folder && !data.folders.includes(rule.folder)
                                ? [{ value: rule.folder, label: "目录已失效" }]
                                : []),
                              ...data.folders.map((value) => ({ label: value, value })),
                            ]}
                          />
                        </label>
                      )}
                      {(data.obsidian || data.siyuan) && options.tags && (
                        <div className="grid min-w-0 gap-1">
                          附加标签
                          <TagInput
                            label="附加标签"
                            value={rule.tags.split(/\s+/).filter(Boolean)}
                            suggestions={options.rules.flatMap((r) => r.tags.split(/\s+/))}
                            onChange={(tags) => edit(i, { tags: tags.join(" ") })}
                          />
                        </div>
                      )}
                      <Button
                        className="justify-self-end sm:col-span-2" variant="ghost"
                        onClick={() => change({ rules: options.rules.filter((_, n) => i !== n) })}
                      >
                        移除
                      </Button>
                    </div>
                  ))}
                  <Button
                    disabled={options.rules.length >= 100}
                    onClick={() =>
                      change({
                        rules: [...options.rules, { domain: "", kind: data.kinds[0], folder: "", tags: "" }],
                      })
                    }
                  >
                    添加规则
                  </Button>
                </Disclosure>
              </fieldset>
            )}
          </>
        )}
      </div>
      {dirty && saved && (
        <div className="tk-command-bar">
          <Button disabled={busy || changed} onClick={() => request("save")}>
            {busy ? "处理中…" : "保存归档设置"}
          </Button>
          <Button
            disabled={busy}
            variant="ghost"
            onClick={() => {
              if (data) setData({ ...data, settings: saved })
              setError("")
            }}
          >
            取消修改
          </Button>
        </div>
      )}
    </section>
  )
}
