import { useCallback, useEffect, useRef, useState } from "react"
import { checkBackendHealth, getDesktopStatus } from "../api/client"
import type { DesktopStatus } from "../types"
import { pollWhileVisible } from "./visiblePolling"

export type ConnectionNotice = { label: string; message?: string; tone?: "info" | "warning" }

function describeConnection(status: DesktopStatus | null, ready: boolean | null): ConnectionNotice {
  if (status?.startup_issue) return { label: "启动失败", message: status.startup_issue, tone: "warning" }
  if (ready) return { label: "服务已连接" }
  if (ready === null) return { label: "检查连接中" }
  if (status?.data_upgrading) {
    return { label: "数据升级中", message: "正在升级本地数据，完成后会自动连接。请勿退出桌面端。", tone: "info" }
  }
  if (status?.backend_starting) {
    return { label: "服务启动中", message: "正在启动本机服务，启动后会自动连接。", tone: "info" }
  }
  return {
    label: "等待连接",
    message: status ? "本机服务未连接，将自动重试。也可以点击「刷新」。" : "无法获取桌面端状态，请刷新连接后重试。",
    tone: "warning",
  }
}

export function useDesktopConnection() {
  const [desktopStatus, setDesktopStatus] = useState<DesktopStatus | null>(null)
  const [backendReady, setBackendReady] = useState<boolean | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [revision, setRevision] = useState(0)
  const pending = useRef<Promise<void> | null>(null)
  const offlineSince = useRef<number | null>(null)

  // 自动重试、手动刷新和扩展重连共用一次检查。连接恢复后不再重复探测。
  const check = useCallback((manual: boolean) => {
    if (pending.current) return pending.current
    if (manual) setRefreshing(true)
    const probe = async () => {
      const status = await getDesktopStatus()
      // 数据切换完成前，服务不接受请求。启动进度以桌面端返回的状态为准。
      const ready = !status.startup_issue && !status.data_upgrading && await checkBackendHealth()
      setDesktopStatus(status)
      setBackendReady(ready)
      if (ready || status.backend_starting || status.data_upgrading) offlineSince.current = null
      else offlineSince.current ??= Date.now()
      if (ready) setRevision(value => value + 1)
    }
    pending.current = probe().catch(() => {
      offlineSince.current ??= Date.now()
      setDesktopStatus(null)
      setBackendReady(false)
    }).finally(() => {
      pending.current = null
      if (manual) setRefreshing(false)
    })
    return pending.current
  }, [])

  const refreshAll = useCallback(() => check(true), [check])
  useEffect(() => { void refreshAll() }, [refreshAll])
  useEffect(() => {
    if (backendReady !== false || desktopStatus?.startup_issue) return
    return pollWhileVisible(
      () => offlineSince.current !== null && Date.now() - offlineSince.current >= 30000 ? 10000 : 2000,
      () => check(false),
      { delayFirst: true },
    )
  }, [backendReady, desktopStatus?.startup_issue, check])

  const connection = describeConnection(desktopStatus, backendReady)
  return { desktopStatus, backendReady, connection, refreshing, revision, refreshAll }
}
