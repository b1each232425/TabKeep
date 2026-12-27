import { useEffect, useState } from "react"

import { Button, Notice, Skeleton } from "../components"

// 只在对应设置首次展示或连接刷新时读取。加载失败时不开放空白表单覆盖原配置。
export function useSettingsData<T>(load: () => Promise<T>, revision: number) {
  const [value, setValue] = useState<T>()
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    if (!revision) return
    let active = true
    setFailed(false)
    void load().then(data => {
      if (active) setValue(data)
    }).catch(() => {
      if (active) setFailed(true)
    })
    return () => { active = false }
  }, [load, revision, retry])

  const message = !revision ? <Notice>请先连接本机服务，再读取设置。</Notice>
    : failed ? <Notice tone="warning">暂时无法读取设置。
      <Button size="sm" variant="secondary" onClick={() => setRetry(n => n + 1)}>重新读取</Button>
    </Notice>
    : value === undefined ? <Skeleton rows={2} label="正在读取设置" /> : null
  return { value, setValue, message }
}
