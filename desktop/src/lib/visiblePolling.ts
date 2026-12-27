// 定时查询只在窗口可见时执行。隐藏期间完成的请求不能覆盖恢复后的新数据。
export function pollWhileVisible(
  interval: number | (() => number),
  refresh: (current: () => boolean) => Promise<void>,
  { delayFirst = false } = {},
): () => void {
  let timer: number | undefined
  let generation = 0
  let running = false
  let stopped = false

  function schedule() {
    const delay = typeof interval === "function" ? interval() : interval
    // 避免无效日期和超长延时被浏览器当作零延时循环。
    const ms = Number.isFinite(delay) && delay > 0 ? Math.min(delay, 2_147_483_647) : 30000
    timer = window.setTimeout(poll, ms)
  }

  async function poll() {
    if (stopped || running || document.hidden) return
    running = true
    const start = generation
    const current = () => !stopped && !document.hidden && start === generation
    try {
      await refresh(current)
    } finally {
      running = false
      if (!stopped && !document.hidden) {
        // 等待时曾被隐藏又显示，只补一次刷新，不与慢请求并发。
        if (start !== generation) void poll()
        else schedule()
      }
    }
  }

  function visibilityChanged() {
    generation++
    window.clearTimeout(timer)
    if (!document.hidden) void poll()
  }

  document.addEventListener("visibilitychange", visibilityChanged)
  if (delayFirst && !document.hidden) schedule()
  else void poll()
  return () => {
    stopped = true
    window.clearTimeout(timer)
    document.removeEventListener("visibilitychange", visibilityChanged)
  }
}
