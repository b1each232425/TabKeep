import { useCallback, useEffect, useRef, useState } from "react"
import { SlidersHorizontal } from "lucide-react"
import { request } from "./api"
import { ReaderDialog } from "./ReaderDialog"
import "./newsBackground.css"

const modes = {
  off: "暂停",
  new: "仅处理新内容",
  all: "包括积压任务",
}
type Mode = keyof typeof modes
type Policy = { mode: Mode; queued: number; canManage: boolean }
export type MonitorBackground = {
  mode?: Mode
  unavailable: boolean
  refresh: () => void
  open: () => void
}

export function useNewsBackground(ready: boolean) {
  const [policy, setPolicy] = useState<Policy>()
  const [opened, setOpened] = useState(false)
  const [choice, setChoice] = useState<Mode>()
  const [error, setError] = useState("")
  const [saving, setSaving] = useState(false)
  const submitting = useRef(false)
  const pending = useRef<AbortController>()

  const refresh = useCallback(async () => {
    if (!ready || submitting.current) return
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    try {
      const status = await request<Policy>("GET", "/news/background", undefined, { signal: controller.signal })
      if (controller.signal.aborted) return
      setPolicy(status)
      setError("")
    } catch {
      if (controller.signal.aborted) return
      setPolicy(undefined)
      setError("暂时无法获取后台处理状态。")
    }
  }, [ready])

  useEffect(() => {
    if (ready) {
      void refresh()
      window.addEventListener("focus", refresh)
      return () => {
        window.removeEventListener("focus", refresh)
        pending.current?.abort()
      }
    }
  }, [ready, refresh])

  function open() {
    setChoice(undefined)
    setOpened(true)
    void refresh()
  }

  async function save() {
    if (!choice || !policy?.canManage || choice === policy.mode || saving) return
    pending.current?.abort()
    submitting.current = true
    setError("")
    setSaving(true)
    try {
      setPolicy(await request<Policy>("POST", "/news/background", { mode: choice }))
      setOpened(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : "未能保存设置，请重试。")
    } finally {
      submitting.current = false
      setSaving(false)
    }
  }

  const label = policy ? "后台处理 · " + (policy.mode === "off" ? "已暂停" : modes[policy.mode]) : "后台处理"
  const descriptions = {
    off: "暂停自动提炼今日日报，网页变化仍会提醒。已发出的请求仍可能完成。",
    new: "从开启时开始处理新资讯和监控变化，跳过之前积压的任务。",
    all: "处理新内容，同时处理之前积压的任务，可能产生额外费用。",
  }
  const monitor: MonitorBackground = { mode: policy?.mode, unavailable: !policy && !!error, refresh, open }
  return {
    monitor,
    trigger: <button type="button" className="reader-button reader-button-secondary reader-background"
      title={label} aria-label={label} aria-haspopup="dialog" onClick={open}>
      <SlidersHorizontal aria-hidden="true"/><span>{policy?.mode === "off" ? "后台已暂停" : "后台处理"}</span>
    </button>,
    dialog: opened && <ReaderDialog title="资讯后台处理" onClose={() => { if (!saving) setOpened(false) }}
      footer={<>
        <button disabled={saving} onClick={() => setOpened(false)}>{policy?.canManage ? "取消" : "关闭"}</button>
        {policy?.canManage && <button className="primary" disabled={saving || !choice || choice === policy.mode}
          onClick={() => void save()}>{saving ? "保存中…" : "保存设置"}</button>}
      </>}>
      {policy && <>
      <p className="background-explanation">启用主模型后默认仅处理新内容。未配置向量模型时，按关键词和阅读偏好推荐。资讯、兴趣词和监控变化可能发送给模型或翻译服务并产生费用。当前有 {policy.queued} 项待处理。</p>
        <fieldset className="background-options" aria-label="处理范围" disabled={!policy.canManage || saving}>
          {(Object.keys(modes) as Mode[]).map(mode => <label key={mode}>
            <input type="radio" name="background" value={mode} checked={(choice ?? policy.mode) === mode}
              onChange={() => setChoice(mode)}/>
            <span><strong>{modes[mode]}</strong><small>{descriptions[mode]}</small></span>
          </label>)}
        </fieldset>
        {!policy.canManage && <p>请从 TabKeep 桌面端重新打开资讯工作台后修改。</p>}
      </>}
      {error ? <div role="alert">{error} <button onClick={() => void refresh()}>重新获取</button></div>
        : !policy && <div role="status">正在获取设置…</div>}
    </ReaderDialog>,
  }
}
