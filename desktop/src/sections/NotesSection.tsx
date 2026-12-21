import { useEffect, useRef, useState } from "react"
import { CheckCircle2 } from "lucide-react"

import { DEFAULT_NOTE_ADAPTER, backendRequest, syncConfigToBackend } from "../api"
import type { NoteAdapterConfig, NotebookInfo, NotesTestResponse } from "../types"
import { Button, Disclosure, Notice, TextField, FormRow, SelectMenu, SettingsGroup } from "../components"
import { errorMessage } from "../lib/errors"

export function NotesSection({
  config,
  setConfig,
}: {
  config: NoteAdapterConfig
  setConfig: (config: NoteAdapterConfig) => void
}) {
  return (
    <div className="space-y-5">
      <header className="tk-topbar">
        <div>
          <h1 className="tk-page-title">笔记集成</h1>
          <p className="tk-page-subtitle">保存位置</p>
        </div>
      </header>

      <NotesConfigPanel config={config} setConfig={setConfig} />
    </div>
  )
}

type Discovery = { vaults: string[]; siyuan: string | null; requires_auth: boolean }

function vaultPath(value?: string | null, forComparison = false) {
  const path = value?.trim() ?? ""
  if (!/^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(path)) return path
  // Preserve the UNC prefix and drive roots without rewriting the saved configuration.
  const normalized = (forComparison ? path.toLowerCase() : path).replace(/[\\/]+/g, "\\")
  const full = normalized.startsWith("\\") ? "\\" + normalized : normalized
  return /^[a-z]:\\$/i.test(full) ? full : full.replace(/\\$/, "")
}

export function NotesConfigPanel({
  config,
  setConfig,
  active = true,
}: {
  active?: boolean
  config: NoteAdapterConfig
  setConfig: (config: NoteAdapterConfig) => void
}) {
  const [draft, setDraft] = useState<NoteAdapterConfig>(config)
  const [status, setStatus] = useState<string | null>(null)
  const [testing, setTesting] = useState(false)
  const [notebooks, setNotebooks] = useState<NotebookInfo[]>([])
  const [found, setFound] = useState<Discovery>()
  const [checking, setChecking] = useState(false)
  const [discoveryError, setDiscoveryError] = useState(false)
  const request = useRef(0)

  async function discover() {
    const id = ++request.current
    setChecking(true)
    setDiscoveryError(false)
    try {
      const result = await backendRequest<Discovery>("GET", "/notes/discover")
      if (id === request.current) setFound(result)
    } catch {
      if (id === request.current) {
        setFound(undefined)
        setDiscoveryError(true)
      }
    } finally {
      if (id === request.current) setChecking(false)
    }
  }

  useEffect(() => {
    if (active) void discover()
    return () => { request.current++ }
  }, [active])

  function choose(next: NoteAdapterConfig) {
    setDraft(next)
    setNotebooks([])
    setStatus(null)
  }

  useEffect(() => {
    setDraft(config)
  }, [config])

  const save = async () => {
    setStatus(null)
    try {
      await syncConfigToBackend({ noteAdapter: draft })
      setConfig({ ...draft, token: draft.token?.trim() ? "••••••••" : undefined })
      setStatus("已保存")
    } catch (err) {
      setStatus(errorMessage(err))
    }
  }

  const test = async () => {
    setTesting(true)
    setStatus(null)
    setNotebooks([])
    try {
      const result = await backendRequest<NotesTestResponse & { notebooks?: NotebookInfo[] }>(
        "POST", "/notes/test-draft", draft,
      )
      if (!result.ok) {
        setStatus(result.error ?? "连接失败")
        return
      }
      setNotebooks(result.notebooks ?? [])
      setStatus("连接成功。点击「保存设置」后生效。")
    } catch (err) {
      setStatus(errorMessage(err))
    } finally {
      setTesting(false)
    }
  }

  const provider = draft.provider
  const localEndpoint = "http://127.0.0.1:6806"
  const key = (item: NoteAdapterConfig) =>
    item.provider === "obsidian"
      ? "vault:" + vaultPath(item.vault, true)
      : item.provider === "siyuan"
        ? "siyuan:" + (item.endpoint || localEndpoint).replace(/\/+$/, "")
        : "local"
  const locations = new Map<string, NoteAdapterConfig>()
  for (const vault of found?.vaults ?? []) {
    const item: NoteAdapterConfig = { provider: "obsidian", vault, defaultFolder: "TabKeep Inbox", writeMode: "new_file" }
    locations.set(key(item), item)
  }
  if (found?.siyuan || found?.requires_auth) {
    const item: NoteAdapterConfig = { provider: "siyuan", endpoint: localEndpoint }
    locations.set(key(item), item)
  }
  locations.set("local", DEFAULT_NOTE_ADAPTER)
  locations.set(key(config), config)
  locations.set(key(draft), draft)
  const missingVault = provider === "obsidian" && !draft.vault?.trim()

  return (
    <div className="space-y-5">
      <SettingsGroup id="note-settings" title="笔记集成">
        <div className="tk-panel-body space-y-3">
          <div className="flex items-center justify-between gap-2 text-sm">
            <span className="font-medium">选择收藏位置</span>
            <Button variant="ghost" disabled={checking || testing} onClick={discover}>
              {checking ? "正在检测…" : "重新检测"}
            </Button>
          </div>
          <div className="tk-note-choices" role="group" aria-label="收藏位置">
            {Array.from(locations, ([id, item]) => {
              const selected = id === key(draft)
              const path = vaultPath(item.vault)
              const title = item.provider === "local" ? "本地 Markdown"
                : item.provider === "siyuan" ? "思源笔记"
                : "Obsidian · " + (path.split(/[\\/]/).pop() || path || "自定义文件夹")
              const description = item.provider === "local" ? "TabKeep 默认收件箱"
                : item.provider === "siyuan" ? item.endpoint || localEndpoint
                : path || "请在高级设置中填写路径"
              return (
                <button key={id} type="button" className="tk-detail-choice" aria-pressed={selected}
                  disabled={testing} onClick={() => { if (!selected) choose(item) }}>
                  <span className="flex min-w-0 items-center gap-3">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{title}</span>
                      <span className="block break-all text-xs text-slate-500">{description}</span>
                    </span>
                    {id === key(config) && <span className="text-xs text-slate-500">当前使用</span>}
                    {selected && <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />}
                  </span>
                </button>
              )
            })}
          </div>
          {discoveryError || (found && !found.vaults.length && !found.siyuan && !found.requires_auth) ? (
            <p className="text-xs text-slate-500">
              {discoveryError ? "自动检测失败。" : "未发现可用的 Obsidian 库或思源服务。"}
              可重新检测，或在高级设置中手动指定。
            </p>
          ) : null}
          {key(config) !== key(draft) && <p className="text-xs text-slate-500">保存设置后切换收藏位置。</p>}
          <fieldset className="min-w-0 space-y-3" disabled={testing}>
            {provider === "siyuan" && (
              <>
                {found?.requires_auth && key(draft) === "siyuan:" + localEndpoint &&
                  <p className="text-xs text-slate-500">本机端口需要验证，请确认是思源服务后再输入 Token。</p>}
                <TextField label="思源 API Token" type="password" value={draft.token ?? ""}
                  onChange={token => choose({ ...draft, token })} placeholder="未开启鉴权时可留空" />
                {!!notebooks.length && (
                  <FormRow label="默认笔记本">
                    <SelectMenu label="默认笔记本" value={draft.defaultNotebook ?? ""}
                      onChange={defaultNotebook => setDraft({ ...draft, defaultNotebook, defaultTargetDoc: undefined })}
                      options={[{ value: "", label: "收藏时选择" }, ...notebooks.map(n => ({ value: n.id, label: n.name }))]} />
                  </FormRow>
                )}
              </>
            )}
            <Disclosure title="高级设置">
              <div className="mt-3 space-y-4">
                <FormRow label="保存到">
                  <SelectMenu<NoteAdapterConfig["provider"]>
                    label="保存到"
                    value={provider}
                    options={[
                      { value: "local", label: "本地 Markdown" },
                      { value: "siyuan", label: "思源笔记" },
                      { value: "obsidian", label: "Obsidian / Markdown 文件夹" },
                    ]}
                    onChange={(next) => {
                      if (next === config.provider) return choose(config)
                      choose({
                        provider: next,
                        endpoint: next === "siyuan" ? draft.endpoint ?? "http://127.0.0.1:6806" : undefined,
                        token: next === "siyuan" ? draft.token : undefined,
                        vault: next === "obsidian" ? draft.vault : undefined,
                        defaultFolder: next === "obsidian" ? draft.defaultFolder ?? "TabKeep Inbox" : undefined,
                        writeMode: next === "obsidian" ? draft.writeMode ?? "new_file" : undefined,
                        defaultNotebook: next === "siyuan" ? draft.defaultNotebook : undefined,
                      })
                    }}
                  />
                </FormRow>

                {provider === "siyuan" && (
                  <div className="tk-form-grid">
                    <TextField
                      label="思源服务地址"
                      value={draft.endpoint ?? ""}
                      onChange={(value) => choose({ ...draft, endpoint: value, token: undefined, defaultNotebook: undefined, defaultTargetDoc: undefined })}
                      placeholder="http://127.0.0.1:6806"
                    />
                    {!notebooks.length && <TextField
                      label="默认笔记本 ID"
                      value={draft.defaultNotebook ?? ""}
                      onChange={(value) => setDraft({ ...draft, defaultNotebook: value })}
                      placeholder="留空则每次选择"
                    />}
                    <TextField
                      label="默认目标文档"
                      value={draft.defaultTargetDoc ?? ""}
                      onChange={(value) => setDraft({ ...draft, defaultTargetDoc: value })}
                      placeholder="留空 = 新建"
                    />
                  </div>
                )}

                {provider === "obsidian" && (
                  <div className="tk-form-grid">
                    <TextField
                      label="笔记库或 Markdown 文件夹路径"
                      value={draft.vault ?? ""}
                      onChange={(value) => choose({ ...draft, vault: value, defaultTargetDoc: undefined })}
                      placeholder="E:\Notes\MyVault"
                    />
                    <TextField
                      label="默认保存目录"
                      value={draft.defaultFolder ?? ""}
                      onChange={(value) => setDraft({ ...draft, defaultFolder: value })}
                      placeholder="TabKeep Inbox"
                    />
                    <FormRow label="写入模式">
                      <SelectMenu<NonNullable<NoteAdapterConfig["writeMode"]>>
                        label="写入模式"
                        value={draft.writeMode ?? "new_file"}
                        onChange={(writeMode) => setDraft({ ...draft, writeMode })}
                        options={[
                          { value: "new_file", label: "每天目录下新建 Markdown 文件" },
                          { value: "append", label: "追加到选中的 Markdown 文件" },
                        ]}
                      />
                    </FormRow>
                    <TextField
                      label="默认目标 Markdown"
                      value={draft.defaultTargetDoc ?? ""}
                      onChange={(value) => setDraft({ ...draft, defaultTargetDoc: value })}
                      placeholder="相对路径，可留空"
                    />
                  </div>
                )}
              </div>
            </Disclosure>
          </fieldset>
          {status && (
            <Notice tone={status.startsWith("连接成功") || status === "已保存" ? "success" : "warning"}>
              {status}
            </Notice>
          )}
        </div>
        <div className="tk-command-bar">
          <Button onClick={save} disabled={testing || missingVault}>保存设置</Button>
          <Button variant="secondary" onClick={test} disabled={testing || missingVault}>
            {testing ? "测试中…" : "测试连接"}
          </Button>
          {draft !== config && (
            <Button variant="ghost" disabled={testing} onClick={() => choose(config)}>取消修改</Button>
          )}
        </div>
      </SettingsGroup>
    </div>
  )
}
