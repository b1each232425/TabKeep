import { useEffect, useState } from "react"
import { backendRequest } from "../api/client"
import { Button, Notice, SelectMenu, SettingsGroup, Switch } from "../components"

type Browser = { id: string; browser: string }
type Preferences = { mode: string; loadPinned: boolean; reuse: boolean }
const modes = [
  { value: "lazy", label: "按需加载", hint: "只加载当前页，切换到其他标签时再打开网页。" },
  { value: "immediate", label: "全部立即加载", hint: "同时加载整套网页，标签较多时可能卡顿。" },
]

async function preferences(id: string, options?: Preferences) {
  const result = await backendRequest<Preferences & { error?: string }>(
    "POST",
    "/tab-groups/tools/" + encodeURIComponent(id),
    { action: "restore-options", options },
  )
  if (!result.mode)
    throw new Error(result.error === "未知操作" ? "请更新并重新加载扩展。" : result.error || "无法读取恢复设置。")
  // 旧版扩展仍可能返回已移除的分批模式。
  return result.mode === "batch" ? { ...result, mode: "lazy" } : result
}

export function RestoreSettings() {
  const [clients, setClients] = useState<Browser[]>([])
  const [target, setTarget] = useState("")
  const [draft, setDraft] = useState<Preferences>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [saved, setSaved] = useState(false)

  async function load(id = "") {
    setBusy(true)
    setSaved(false)
    setError("")
    setDraft(undefined)
    try {
      const list = await backendRequest<Browser[]>("GET", "/tab-groups/clients")
      const selected = list.find((c) => c.id === id) || list[0]
      setClients(list)
      setTarget(selected?.id || "")
      if (!selected) throw new Error("请连接浏览器扩展后刷新。")
      setDraft(await preferences(selected.id))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    void load()
  }, [])

  async function save() {
    setBusy(true)
    setError("")
    try {
      setDraft(await preferences(target, draft))
      setSaved(true)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  function edit(patch: Partial<Preferences>) {
    if (draft) setDraft({ ...draft, ...patch })
    setSaved(false)
  }

  return (
    <SettingsGroup
      title="标签页恢复"
      description="适用于恢复工作空间、标签组和批量打开网页。"
      actions={
        <Button disabled={busy} variant="secondary" onClick={() => void load(target)}>
          刷新
        </Button>
      }
    >
      <div className="tk-panel-body space-y-4">
        {target && clients.length > 1 && (
          <div className="flex items-center gap-3">
            浏览器
            <SelectMenu
              label="浏览器"
              value={target}
              disabled={busy}
              onChange={(id) => void load(id)}
              options={clients.map((c, i) => ({
                value: c.id,
                label: (c.browser === "edge" ? "Edge" : "Chrome") + (clients.length > 1 ? " " + (i + 1) : ""),
              }))}
            />
          </div>
        )}
        {target && clients.length === 1 && (
          <p className="text-sm text-slate-500">当前浏览器 · {clients[0].browser === "edge" ? "Microsoft Edge" : "Google Chrome"}</p>
        )}
        {error && <Notice tone="warning">{error}</Notice>}
        {draft && (
          <>
            <fieldset className="min-w-0" disabled={busy}>
              <legend className="mb-2 text-sm font-medium">恢复方式</legend>
              <div className="tk-restore-choices">
                {modes.map(({ value, label, hint }) => (
                  <label key={value} className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-4 text-sm hover:bg-slate-50 has-[:checked]:border-blue-500 has-[:checked]:bg-blue-50/60">
                    <input type="radio" name="restore-mode" className="mt-1 accent-blue-600"
                      checked={draft.mode === value} onChange={() => edit({ mode: value as Preferences["mode"] })} />
                    <span>
                      <span className="block font-medium">{label}</span>
                      <span className="mt-1 block text-xs leading-5 text-slate-500">{hint}</span>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
            {draft.mode !== "immediate" && (
              <div>
                <Switch
                  label="立即加载工作空间的固定标签页"
                  disabled={busy}
                  checked={draft.loadPinned}
                  onChange={(loadPinned) => edit({ loadPinned })}
                />
              </div>
            )}
            <Switch
              label="优先复用已打开的网页"
              disabled={busy}
              checked={draft.reuse}
              onChange={(reuse) => edit({ reuse })}
              description="恢复到当前窗口时避免重复打开。工作空间仍在新窗口恢复。"
            />
          </>
        )}
      </div>
      {draft && (
        <div className="tk-command-bar">
          <Button disabled={busy} onClick={() => void save()}>
            保存设置
          </Button>
          {saved && <span role="status">已保存</span>}
        </div>
      )}
    </SettingsGroup>
  )
}
