import { useEffect, useState } from "react"
import { invoke } from "@tauri-apps/api/core"
import "./settings.css"
import { Pencil, Plus, RotateCcw, Trash2 } from "lucide-react"
import { GroupPreview } from "./GroupPreview"

import {
  BackendRequestError,
  DEFAULT_MODEL_CONFIG,
  backendRequest,
  getStickyNoteShortcutConfig,
  getKnowledgeConfig,
  loadModelConfig,
  loadNoteSettings,
  loadTabCategories,
  DEFAULT_KNOWLEDGE_CONFIG,
  setStickyNoteShortcutConfig,
  syncConfigToBackend,
} from "../api"
import type {
  ModelConfig,
  StickyShortcutConfig,
  TabCategory,
} from "../types"
import {
  SelectMenu,
  Button,
  Notice,
  Switch,
  TextField,
  ShortcutRecorder,
  PageHeader,
  Tabs,
  SettingsGroup,
  FormRow,
} from "../components"
import { errorMessage } from "../lib/errors"
import { useSettingsData } from "../lib/useSettingsData"
import { ModelExamples } from "./ModelExamples"
import { TranslationConfigPanel } from "./TranslationConfigPanel"
import { NotesConfigPanel } from "./NotesSection"
import { RestoreSettings } from "./RestoreSettings"
import { NoteIndexSettings } from "./knowledge/NoteIndexSettings"
import { SummarySettings, GroupStyleSettings } from "./BrowserPreferences"
import { CollectionPanel } from "./CollectionPanel"
import { Updates, type useUpdates } from "./Updates"

export function SettingsSection({
  updates,
  revision,
  initialTarget,
}: {
  updates: ReturnType<typeof useUpdates>
  revision: number
  initialTarget?: "model-settings" | "note-settings" | "updates"
}) {
  const [tab, selectTab] = useState(initialTarget === "updates" ? "关于与更新" : initialTarget === "note-settings" ? "笔记集成" : "模型与服务")
  // 首次访问再挂载面板。切回已访问的标签时保留未保存的输入。
  const [visited, setVisited] = useState([tab])
  function setTab(next: string) {
    selectTab(next)
    setVisited(previous => previous.includes(next) ? previous : [...previous, next])
  }
  const model = useSettingsData(loadModelConfig, visited.includes("模型与服务") || visited.includes("网页摘要") ? revision : 0)
  const notes = useSettingsData(loadNoteSettings, visited.includes("笔记集成") ? revision : 0)
  const modelConfig = model.value
  const noteAdapter = notes.value?.adapter
  return (
    <div className="tk-preferences space-y-4 [&_.tk-field]:block">
      <PageHeader title="设置" />
      <Tabs
        label="设置分组"
        value={tab}
        onChange={setTab}
        tabs={["通用", "模型与服务", "标签页恢复", "笔记集成", "网页摘要", "关于与更新"].map((label) => ({ label, value: label }))}
      >
        {(tab === "模型与服务" || tab === "网页摘要") && model.message}
        {visited.includes("模型与服务") && <div hidden={tab !== "模型与服务"}>
          <div className="tk-settings-columns">
            {modelConfig && <ModelApiConfigPanel config={modelConfig} setConfig={model.setValue} />}
            <TranslationConfigPanel />
          </div>
        </div>}
        {visited.includes("网页摘要") && modelConfig && <div hidden={tab !== "网页摘要"}>
          <SummarySettings modelReady={Boolean(modelConfig.enabled !== false && (modelConfig.provider === "chatgpt" ? modelConfig.chatgptAccount && modelConfig.chatgptModel : modelConfig.model.trim() && modelConfig.baseURL.trim() && modelConfig.apiKey))} onModel={() => setTab("模型与服务")} />
        </div>}
        {tab === "标签页恢复" && <RestoreSettings />}
        {tab === "笔记集成" && notes.message}
        {noteAdapter && <div hidden={tab !== "笔记集成"} className="space-y-4">
          <NotesConfigPanel active={tab === "笔记集成"} config={noteAdapter}
            setConfig={adapter => notes.setValue({ configured: true, adapter })} />
          {notes.value?.configured && <CollectionPanel active={tab === "笔记集成"} note={noteAdapter}
            reloadLocation={async () => notes.setValue(await loadNoteSettings())}
            key={JSON.stringify([noteAdapter.provider, noteAdapter.vault, noteAdapter.defaultNotebook, noteAdapter.defaultTargetDoc])} />}
          {tab === "笔记集成" && <NoteIndexSettings key={JSON.stringify([noteAdapter.provider, noteAdapter.vault, noteAdapter.defaultNotebook])} />}
        </div>}
        {visited.includes("通用") && <div hidden={tab !== "通用"} className="space-y-4">
          {tab === "通用" && <StartupSettings />}
          <NewsOpeningSettings />
          <StickyShortcutConfigPanel />
        </div>}
        {tab === "关于与更新" && <Updates state={updates} />}
      </Tabs>
    </div>
  )
}

function NewsOpeningSettings() {
  const [mode, setMode] = useState(() => localStorage.getItem("news.openMode") || "window")
  return <SettingsGroup title="资讯">
    <FormRow label="默认打开方式">
      <SelectMenu label="资讯打开方式" value={mode}
        options={[{ value: "window", label: "独立窗口" }, { value: "browser", label: "默认浏览器" }, { value: "last", label: "记住上次选择" }]}
        onChange={value => {
          localStorage.setItem("news.openMode", value)
          setMode(value)
        }} />
    </FormRow>
  </SettingsGroup>
}

function StartupSettings() {
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")

  async function sync(value: boolean | null = null) {
    setBusy(true)
    try {
      setEnabled(await invoke<boolean>("startup_setting", { enabled: value }))
      setError("")
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => { void sync() }, [])
  return (
    <SettingsGroup title="启动设置">
      <div className="tk-panel-body space-y-3">
        <Switch label="开机自动启动 TabKeep" checked={enabled === true}
          disabled={busy || enabled === null} onChange={value => void sync(value)}
          description="登录 Windows 后在后台启动，可从系统托盘打开主窗口。" />
        {import.meta.env.DEV && <Notice>开发版需要先启动开发服务，建议在安装版中开启。</Notice>}
        {error && <Notice>{error} <Button variant="secondary" disabled={busy} onClick={() => void sync()}>重新读取</Button></Notice>}
      </div>
    </SettingsGroup>
  )
}

function StickyShortcutConfigPanel() {
  const [draft, setDraft] = useState<StickyShortcutConfig>({
    newNoteHotkey: "Ctrl+Alt+N",
    toggleWindowHotkey: "Ctrl+Alt+M",
  })
  const [status, setStatus] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let cancelled = false
    async function load() {
      try {
        const config = await getStickyNoteShortcutConfig()
        if (!cancelled) setDraft(config)
      } catch (err) {
        if (!cancelled) setStatus(errorMessage(err))
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [])

  const save = async () => {
    setSaving(true)
    setStatus(null)
    try {
      const saved = await setStickyNoteShortcutConfig(draft)
      setDraft(saved)
      setStatus("便签快捷键已保存，重启桌面端后生效")
    } catch (err) {
      setStatus(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingsGroup title="便签快捷键">
      <div className="tk-panel-body space-y-4">
        {status && <Notice>{status}</Notice>}
        <div className="tk-form-grid">
          <ShortcutRecorder
            label="新建便签"
            value={draft.newNoteHotkey}
            conflicts={[draft.toggleWindowHotkey, "Ctrl+Alt+T", "Ctrl+K"]}
            onChange={(newNoteHotkey) => setDraft({ ...draft, newNoteHotkey })}
          />
          <ShortcutRecorder
            label="显示或隐藏最近的便签"
            value={draft.toggleWindowHotkey}
            conflicts={[draft.newNoteHotkey, "Ctrl+Alt+T", "Ctrl+K"]}
            onChange={(toggleWindowHotkey) => setDraft({ ...draft, toggleWindowHotkey })}
          />
        </div>
        <p className="text-xs text-muted-foreground">
          点击输入框录制快捷键，保存后重启 TabKeep 生效。
        </p>
      </div>
      <div className="tk-command-bar">
        <Button onClick={save} disabled={saving}>
          {saving ? "保存中..." : "保存快捷键"}
        </Button>
        <Button
          variant="ghost"
          onClick={() => setDraft({ newNoteHotkey: "Ctrl+Alt+N", toggleWindowHotkey: "Ctrl+Alt+M" })}
        >
          <RotateCcw className="h-4 w-4" />
          重置
        </Button>
      </div>
    </SettingsGroup>
  )
}

function ModelApiConfigPanel({
  config,
  setConfig,
}: {
  config: ModelConfig
  setConfig: (config: ModelConfig) => void
}) {
  const [draft, setDraft] = useState(config)
  const [status, setStatus] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const [embedding, setEmbedding] = useState(DEFAULT_KNOWLEDGE_CONFIG.embedding)
  const [ready, setReady] = useState(false)
  useEffect(() => {
    let cancelled = false
    getKnowledgeConfig()
      .catch((error) => {
        // 首次启动尚未配对时只展示默认值，等用户保存再初始化连接。
        if (
          error instanceof BackendRequestError &&
          error.status === 401 &&
          error.message.includes("未初始化")
        ) {
          return DEFAULT_KNOWLEDGE_CONFIG
        }
        throw error
      })
      .then(({ embedding }) => {
        if (!cancelled) {
          setEmbedding(embedding)
          setReady(true)
        }
      })
      .catch((error) => {
        if (!cancelled) setStatus(errorMessage(error))
      })
    return () => {
      cancelled = true
    }
  }, [])

  type PlanStatus = {
    accounts: { id: string; label: string; connected: boolean }[]
    pending: boolean; notice: string; recent: string
  }
  const plan = draft.provider === "chatgpt"
  const [adding, setAdding] = useState(false)
  const account = draft.chatgptAccount || ""
  const [session, setSession] = useState<PlanStatus>()
  const [models, setModels] = useState<{ id: string; name: string }[]>([])
  const [busy, setBusy] = useState(false)
  const [revision, refresh] = useState(0)
  const connected = session?.accounts.some(a => a.id === account && a.connected)
  const blocked = busy || saving || Boolean(session?.pending)

  useEffect(() => {
    if (!plan) return
    let cancelled = false
    let timer: number
    async function poll() {
      try {
        const info = await backendRequest<PlanStatus>("GET", "/chatgpt/status")
        if (cancelled) return
        setSession(info)
        if (info.pending) timer = window.setTimeout(poll, 1200)
        else if (info.notice) setStatus(info.notice)
        else if (info.recent && info.accounts.some(a => a.id === info.recent && a.connected)) {
          setDraft(prev => prev.chatgptAccount && !adding ? prev : { ...prev, chatgptAccount: info.recent, chatgptModel: "" })
          setAdding(false)
        }
      } catch (error) {
        if (!cancelled) setStatus(errorMessage(error))
      }
    }
    void poll()
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [plan, revision, adding])

  useEffect(() => {
    setModels([])
    if (!plan || !connected || session?.pending) return
    let cancelled = false
    void backendRequest<typeof models>("POST", "/chatgpt/models", { account }).then(list => {
      if (cancelled) return
      setModels(list)
      if (!list.length) setStatus("此账号暂无可用的订阅模型")
      else setDraft(prev => prev.chatgptAccount === account && !list.some(m => m.id === prev.chatgptModel)
        ? { ...prev, chatgptModel: list[0].id } : prev)
    }).catch(error => { if (!cancelled) setStatus(errorMessage(error)) })
    return () => { cancelled = true }
  }, [account, connected, plan, revision, session?.pending])

  async function authorize(action: "login" | "logout" | "cancel", id: string) {
    setBusy(true)
    setStatus(null)
    try {
      const info = await backendRequest<PlanStatus>("POST", "/chatgpt/" + action, { account: id })
      setSession(info)
      setAdding(action === "login" && !id)
      refresh(n => n + 1)
    } catch (error) { setStatus(errorMessage(error)) }
    finally { setBusy(false) }
  }

  const [needsKey, setNeedsKey] = useState(false)
  const localEmbedding = embedding.customEndpoint && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(embedding.baseURL.trim())
  const embeddingIncomplete = ready && embedding.enabled && (
    !embedding.baseURL.trim() || !embedding.model.trim() || (!localEmbedding && !embedding.apiKey.trim())
  )

  useEffect(() => {
    setNeedsKey(false)
    setDraft(config)
  }, [config])

  const save = async () => {
    setSaving(true)
    setStatus(null)
    try {
      const savedEmbedding = !embedding.enabled && embedding.customEndpoint && (!embedding.baseURL.trim() || !embedding.model.trim())
        ? DEFAULT_KNOWLEDGE_CONFIG.embedding : embedding
      await syncConfigToBackend({ modelConfig: draft, ...(ready ? { embedding: savedEmbedding } : {}) })
      if (ready) setEmbedding({ ...savedEmbedding, apiKey: savedEmbedding.apiKey.trim() ? "••••••••" : "" })
      setConfig({ ...draft, apiKey: draft.apiKey.trim() ? "••••••••" : "" })
      setStatus(ready ? "模型设置已保存" : "已保存主模型，语义检索设置未更改")
    } catch (err) {
      setStatus(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingsGroup
      id="model-settings"
      title="AI 与语义检索"
      actions={
        !plan && <ModelExamples
          disabled={saving}
          baseURL={draft.baseURL}
          onApply={(example, sameService) => {
            setDraft({
              ...draft,
              model: example.model,
              baseURL: sameService ? draft.baseURL.trim() : example.baseURL,
              apiKey: sameService ? draft.apiKey : "",
            })
            if (!sameService) setNeedsKey(true)
            setStatus(null)
          }}
        />
      }
    >
      <div className="tk-panel-body grid gap-3">
        {status && <Notice>{status}</Notice>}
        <Switch label="启用主模型" checked={draft.enabled !== false} disabled={saving}
          onChange={(enabled) => setDraft({ ...draft, enabled })} />
        <FormRow label="主模型来源">
          <SelectMenu label="主模型来源" value={draft.provider ?? "api"} disabled={busy || saving}
            options={[{ value: "api", label: "API 服务" }, { value: "chatgpt", label: "ChatGPT 订阅" }]}
            onChange={value => {
              setDraft(prev => ({ ...prev, provider: value === "chatgpt" ? "chatgpt" : "api" }))
              setStatus(null)
            }} />
        </FormRow>
        {plan ? <div className="grid gap-3 rounded-lg border border-slate-200 p-4">
          {config.provider === "chatgpt" && config.enabled !== false &&
            <p className="text-sm">当前设置使用 ChatGPT 订阅 · {config.chatgptModel}</p>}
          <p className="text-sm text-muted-foreground">
            保存后，主模型请求（包括已开启的后台任务）会将相关内容发送至 OpenAI，消耗 ChatGPT 额度或可用积分。额度不足时不会自动切换到 API。向量检索与重排序仍单独计费。
          </p>
          {Boolean(session?.accounts.length) && <FormRow label="ChatGPT 账号">
            <SelectMenu label="ChatGPT 账号" value={account} disabled={blocked}
              options={session!.accounts.map(a => ({ value: a.id, label: a.label + (a.connected ? "" : "（已退出）") }))}
              onChange={id => { setDraft({ ...draft, chatgptAccount: id, chatgptModel: "" }); setStatus(null) }} />
          </FormRow>}
          {connected && models.length > 0 && <FormRow label="订阅模型">
            <SelectMenu label="订阅模型" value={draft.chatgptModel || ""} disabled={blocked}
              options={models.map(m => ({ value: m.id, label: m.name }))}
              onChange={id => setDraft({ ...draft, chatgptModel: id })} />
          </FormRow>}
          <div className="flex flex-wrap gap-2">
            {session?.pending ? <>
              <p className="w-full text-sm text-muted-foreground">正在等待浏览器授权。如果已关闭授权页，请取消后重新登录。</p>
              <Button disabled={busy || saving} onClick={() => void authorize("cancel", "")}>取消授权</Button>
            </> : <>
              <Button disabled={blocked} onClick={() => void authorize("login", account)}>
                {account ? "重新登录" : "使用 ChatGPT 登录"}
              </Button>
              {account && <Button variant="ghost" disabled={blocked} onClick={() => void authorize("login", "")}>添加账号</Button>}
              {connected && <Button variant="ghost" disabled={blocked} onClick={() => void authorize("logout", account)}>退出登录</Button>}
            </>}
            <Button variant="ghost" disabled={busy || saving} onClick={() => { setStatus(null); refresh(n => n + 1) }}>刷新</Button>
            <Button variant="ghost" onClick={() => void invoke("open_external_target", {
              target: "https://chatgpt.com/settings/usage"
            }).catch(error => setStatus(errorMessage(error)))}>管理用量</Button>
          </div>
        </div> : <div className="tk-service-fields">
        <FormRow label="模型名称">
          <input
            className="tk-input"
            value={draft.model}
            onChange={(event) => setDraft({ ...draft, model: event.target.value })}
            placeholder="Qwen/Qwen3.5-4B"
          />
        </FormRow>
        <FormRow label={<>API Key{draft.apiKey === "••••••••" ? "（已保存）" : ""}</>}>
          <input
            className="tk-input"
            type="password"
            autoComplete="new-password"
            onFocus={(event) => event.target.select()}
            value={draft.apiKey}
            onChange={(event) => setDraft({ ...draft, apiKey: event.target.value.replace(/•/g, "") })}
            placeholder={needsKey ? "请输入所选平台的 API Key" : "输入 API Key"}
          />
        </FormRow>
        <FormRow label="服务地址（Base URL）">
          <input
            className="tk-input"
            value={draft.baseURL}
            onChange={(event) => setDraft({ ...draft, baseURL: event.target.value })}
            placeholder="https://api.siliconflow.cn/v1"
          />
        </FormRow>
        </div>}
        {ready && <div className="mt-1 grid min-w-0 gap-3 border-t border-slate-200 pt-4">
          <Switch label="启用语义检索（可选）" checked={embedding.enabled} disabled={saving}
            description="关闭后仍可使用关键词检索、资讯推荐和智能日报。开启后，笔记、收藏和资讯内容会发送给向量服务，可能产生费用。"
            onChange={(enabled) => setEmbedding({ ...embedding, enabled })} />
          {embedding.enabled && <>
            <Switch label="使用自定义向量服务" checked={!!embedding.customEndpoint}
              description="支持兼容 OpenAI 的向量接口。自定义服务不调用硅基流动重排。"
              onChange={customEndpoint => setEmbedding(customEndpoint
                ? { enabled: true, customEndpoint, baseURL: "", model: "", apiKey: "" }
                : { ...DEFAULT_KNOWLEDGE_CONFIG.embedding, enabled: true, apiKey: "" })} />
            {embedding.customEndpoint && <>
              <TextField label="向量服务地址" value={embedding.baseURL} placeholder="http://localhost:11434/v1"
                onChange={baseURL => setEmbedding({ ...embedding, baseURL, apiKey: "" })} />
              <TextField label="向量模型名称" value={embedding.model}
                onChange={model => setEmbedding({ ...embedding, model })} />
            </>}
            <TextField
            label={(embedding.customEndpoint ? "向量服务" : "硅基流动") + " API Key" + (embedding.apiKey === "••••••••" ? "（已保存）" : "")}
            type="password" value={embedding.apiKey}
            onChange={(apiKey) => setEmbedding({ ...embedding, apiKey: apiKey.replace(/•/g, "") })}
            placeholder={localEmbedding ? "本机服务无需认证时可留空" : "请输入密钥"}
          /></>}
        </div>}
        {draft.enabled !== false && (
          <p className="text-xs leading-5 text-muted-foreground">
            资讯整理和日报可能将兴趣词、资讯节选及监控变化发给服务商并产生费用，可在资讯工作台暂停。
          </p>
        )}
      </div>
      <div className="tk-command-bar">
        <Button onClick={save} disabled={saving || (plan ? (blocked || !connected || !models.some(m => m.id === draft.chatgptModel)) : (needsKey && !draft.apiKey.trim())) || embeddingIncomplete}>
          {saving ? "保存中..." : "保存模型设置"}
        </Button>
        <Button
          variant="ghost"
          onClick={() => {
            setDraft(DEFAULT_MODEL_CONFIG)
            if (ready) setEmbedding(DEFAULT_KNOWLEDGE_CONFIG.embedding)
            setNeedsKey(false)
            setStatus(null)
          }}
        >
          <RotateCcw className="h-4 w-4" />
          重置
        </Button>
      </div>
    </SettingsGroup>
  )
}

export function TabGroupingSettings({ revision }: { revision: number }) {
  const categories = useSettingsData(loadTabCategories, revision)
  return (
    <div className="tk-preferences space-y-4 [&_.tk-field]:block">
      {categories.message}
      {categories.value && <CategoriesConfigPanel categories={categories.value} setCategories={categories.setValue} />}
      <GroupStyleSettings />
    </div>
  )
}

function CategoriesConfigPanel({
  categories,
  setCategories,
}: {
  categories: TabCategory[]
  setCategories: (categories: TabCategory[]) => void
}) {
  const [savedCategories, setSavedCategories] = useState<TabCategory[]>(categories)
  const [draftCategories, setDraftCategories] = useState<TabCategory[]>(categories)
  const [newName, setNewName] = useState("")
  const [newDescription, setNewDescription] = useState("")
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editName, setEditName] = useState("")
  const [editDescription, setEditDescription] = useState("")
  const [status, setStatus] = useState<string | null>(null)

  useEffect(() => {
    const custom = categories.filter(category => category.name.trim() !== "其他")
    setSavedCategories(custom)
    setDraftCategories(custom)
  }, [categories])

  const addCategory = () => {
    const name = newName.trim()
    if (!name || name === "其他") return
    setDraftCategories([
      ...draftCategories,
      {
        id: Date.now().toString(),
        name,
        description: newDescription.trim() || undefined,
      },
    ])
    setNewName("")
    setNewDescription("")
  }

  const save = async () => {
    setStatus(null)
    try {
      await syncConfigToBackend({ tabCategories: draftCategories })
      setSavedCategories(draftCategories)
      setCategories(draftCategories)
      setStatus("分组设置已保存")
    } catch (err) {
      setStatus(errorMessage(err))
    }
  }

  const startEdit = (category: TabCategory) => {
    setEditingId(category.id)
    setEditName(category.name)
    setEditDescription(category.description ?? "")
  }

  const commitEdit = () => {
    const name = editName.trim()
    if (!editingId || !name || name === "其他") return
    setDraftCategories(
      draftCategories.map((category) =>
        category.id === editingId
          ? {
              ...category,
              name,
              description: editDescription.trim() || undefined,
            }
          : category,
      ),
    )
    setEditingId(null)
  }

  return (
    <SettingsGroup
      title="标签分组"
      actions={
        <div className="flex flex-wrap gap-2">
          <GroupPreview categories={draftCategories} disabled={!!editingId || !!newName.trim()} />
          <Button disabled={!!editingId || !!newName.trim()} onClick={save}>保存分组</Button>
          <Button
            variant="ghost"
            onClick={() => {
              setDraftCategories(savedCategories)
              setNewName("")
              setNewDescription("")
              setEditingId(null)
            }}
          >
            <RotateCcw className="h-4 w-4" />
            重置
          </Button>
        </div>
      }
    >
      <div className="tk-panel-body space-y-4">
        {status && <Notice>{status}</Notice>}
        <div className="tk-category-add">
          <FormRow label="分组名称">
            <input
              className="tk-input"
              value={newName}
              onChange={(event) => setNewName(event.target.value)}
              onKeyDown={(event) => event.key === "Enter" && addCategory()}
              placeholder="学习"
            />
          </FormRow>
          <FormRow label="描述（可选）">
            <input
              className="tk-input"
              value={newDescription}
              onChange={(event) => setNewDescription(event.target.value)}
              onKeyDown={(event) => event.key === "Enter" && addCategory()}
              placeholder="技术文档、教程"
            />
          </FormRow>
          <Button variant="secondary" onClick={addCategory} disabled={!newName.trim() || newName.trim() === "其他"}>
          <Plus className="h-4 w-4" />
            添加
          </Button>
        </div>

        {draftCategories.length === 0 ? (
          <p className="text-sm text-muted-foreground">默认按域名整理同一网站的多个标签页。添加分组并启用主模型后，可按主题整理。</p>
        ) : (
          <div className="grid gap-2 md:grid-cols-2">
            <p className="text-sm text-muted-foreground md:col-span-2">按主题整理时，未匹配的标签页归入「其他」。未启用主模型时按域名整理。</p>
            {draftCategories.map((category) =>
              editingId === category.id ? (
                <div
                  key={category.id}
                  className="space-y-2 rounded-md border border-border p-3 md:col-span-2"
                >
                  <input
                    className="tk-input"
                    value={editName}
                    onChange={(event) => setEditName(event.target.value)}
                    autoFocus
                  />
                  <input
                    className="tk-input"
                    value={editDescription}
                    onChange={(event) => setEditDescription(event.target.value)}
                    placeholder="描述"
                  />
                  <div className="flex gap-2">
                    <Button onClick={commitEdit} disabled={!editName.trim() || editName.trim() === "其他"}>
                      保存
                    </Button>
                    <Button variant="ghost" onClick={() => setEditingId(null)}>
                      取消
                    </Button>
                  </div>
                </div>
              ) : (
                <div
                  key={category.id}
                  className="flex items-center gap-2 rounded-md border border-border px-3 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-slate-900">{category.name}</p>
                    {category.description && (
                      <p className="truncate text-xs text-muted-foreground">{category.description}</p>
                    )}
                  </div>
                  <button className="tk-icon-button" onClick={() => startEdit(category)} title={`编辑「${category.name}」`}>
                    <Pencil className="h-4 w-4" />
                  </button>
                  <button
                    className="tk-icon-button"
                    onClick={() => {
                      setDraftCategories(draftCategories.filter((item) => item.id !== category.id))
                      if (editingId === category.id) setEditingId(null)
                    }}
                    title={`删除「${category.name}」`}
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              ),
            )}
          </div>
        )}
      </div>
    </SettingsGroup>
  )
}
