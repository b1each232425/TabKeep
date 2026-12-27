import { useCallback, useEffect, useRef, useState } from "react"
import { checkBackendHealth, getDesktopStatus } from "../api/client"
import type { DesktopStatus } from "../types"
import { pollWhileVisible } from "./visiblePolling"

export function useDesktopConnection() {
  const [desktopStatus, setDesktopStatus] = useState<DesktopStatus | null>(null)
  const [backendReady, setBackendReady] = useState<boolean | null>(null)
  const [connectionError, setConnectionError] = useState<string | null>(null)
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
      setDesktopStatus(status)
      if (status.startup_issue) {
        setBackendReady(false)
        setConnectionError(status.startup_issue)
        return
      }
      const ready = await checkBackendHealth()
      setBackendReady(ready)
      if (ready) {
        offlineSince.current = null
        setConnectionError(null)
        setRevision(value => value + 1)
        return
      }
      offlineSince.current ??= Date.now()
      setConnectionError(Date.now() - offlineSince.current >= 30000
        ? "本机服务仍未连接，请检查启动日志和 Windows 凭据管理器，或刷新重试。"
        : "服务正在启动，请稍候")
    }
    pending.current = probe().catch(() => {
      offlineSince.current ??= Date.now()
      setDesktopStatus(null)
      setBackendReady(false)
      setConnectionError("无法获取桌面端状态，请刷新连接后重试。")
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

  return { desktopStatus, backendReady, connectionError, refreshing, revision, refreshAll }
}
