import { useEffect, useState } from "react"
import { backendRequest } from "../../api"
import { Button, Notice, SettingsGroup, Switch } from "../../components"

type Status = {
  enabled: boolean
  documents: number
  pending: number
  errors: number
  scope: string
  approved: boolean
  semantic: boolean
}

export function NoteIndexSettings({ onOpen }: { onOpen: () => void }) {
  const [state, setState] = useState<Status>()
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [unavailable, setUnavailable] = useState(false)

  useEffect(() => {
    let stopped = false
    if (busy) return
    const refresh = async () => {
      try {
        const next = await backendRequest<Status>("GET", "/knowledge/background")
        if (!stopped) { setState(next); setUnavailable(false) }
      } catch {
        if (!stopped) { setState(undefined); setUnavailable(true) }
      }
    }
    void refresh()
    const timer = window.setInterval(refresh, 5000)
    return () => { stopped = true; window.clearInterval(timer) }
  }, [busy])

  const update = async (query = "") => {
    setBusy(true)
    setError("")
    try {
      setState(await backendRequest<Status>("POST", "/knowledge/background" + query))
    } catch {
      setError("未能更新，请确认笔记来源已保存并重试。")
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingsGroup title="智能笔记关联" actions={<Button variant="ghost" onClick={onOpen}>搜索与高级设置</Button>}>
      <div className="tk-panel-body space-y-3">
        <div className="tk-actions-row">
          <p className="tk-muted text-sm">
            {state ? state.enabled
              ? "已收录 " + state.documents + " 篇笔记 · " + (state.pending ? "待处理 " + state.pending + " 项" : "自动同步收藏和指定目录")
              : "已暂停，可在高级设置中启用。"
              : unavailable ? "暂时无法获取笔记状态，请检查桌面服务。" : "正在获取笔记状态…"}
          </p>
          {state?.enabled && <Button variant="secondary" disabled={busy} onClick={() => void update()}>立即同步</Button>}
        </div>
        {state?.enabled && state.scope && <Switch label="同时同步当前 Obsidian 库或思源默认笔记本"
          description={state.semantic ? "笔记内容会发送到已配置的向量模型，可能产生费用。关闭后停止同步新变化，已收录的内容仍保留。" : "在本机建立全文索引。开启语义检索后，笔记内容会发送到向量模型。"}
          checked={state.approved} disabled={busy}
          onChange={(value) => void update("?scope=" + (value ? state.scope : ""))} />}
        {state?.enabled && state.errors > 0 && <Notice tone="error">{state.errors} 项暂未完成，将自动重试。请检查笔记来源和模型连接。</Notice>}
        {error && <Notice tone="error">{error}</Notice>}
      </div>
    </SettingsGroup>
  )
}
