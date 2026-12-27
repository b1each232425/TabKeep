// 只缓存本次后台进程内已成功写入的快照。重连时即使标签相同也必须重新上报。
export function createTabSync<T>(
  read: () => Promise<T[]>,
  save: (tabs: T[]) => Promise<void>,
  connected: () => boolean,
  send: (body: string) => Promise<void>
) {
  let generation = 0
  let pending = false
  let reading = false
  let idle: Promise<void> | undefined
  let finish: () => void

  function finishIfIdle() {
    if (reading || local.busy || remote.busy || !idle) return
    idle = undefined
    finish()
  }

  // 本地和上传互不阻塞。每一路只允许一次写入在途，等待时只保留最新快照。
  function writer<V>(write: (value: V) => Promise<void>, valid: (epoch: number) => boolean) {
    let queued: { body: string; value: V; epoch: number } | undefined
    let saved: string | undefined
    let savedEpoch = 0
    let busy = false

    async function queue(body: string, value: V, epoch = 0) {
      queued = { body, value, epoch }
      if (busy) return
      busy = true
      while (queued) {
        const item = queued
        queued = undefined
        try {
          if (!valid(item.epoch) || (saved === item.body && savedEpoch === item.epoch)) continue
          // 响应丢失时写入可能已经生效，即使内容随后回退也要重新写入。
          saved = undefined
          await write(item.value)
          saved = item.body
          savedEpoch = item.epoch
        } catch (error) {
          console.warn("标签快照写入失败", error)
        }
      }
      busy = false
      finishIfIdle()
    }

    return { queue, get busy() { return busy } }
  }

  const local = writer(save, () => true)
  const remote = writer(send, epoch => epoch === generation && connected())

  async function drain() {
    do {
      pending = false
      const epoch = generation
      try {
        const tabs = await read()
        const body = JSON.stringify(tabs)
        void local.queue(body, tabs)
        void remote.queue(body, body, epoch)
      } catch (error) {
        console.warn("读取标签快照失败", error)
      }
    } while (pending)
    reading = false
    finishIfIdle()
  }

  return (reconnect = false) => {
    if (reconnect) generation++
    pending = true
    idle ??= new Promise<void>(resolve => { finish = resolve })
    if (!reading) {
      reading = true
      // 同一轮中到达的触发只查询一次，在途读取结束后仍会补采最新状态。
      queueMicrotask(drain)
    }
    return idle
  }
}

// 标签组 ID 在浏览器会话内唯一，仍核对窗口以排除跨窗口移动中的标签。
export async function groupedTabs() {
  const groups = new Map<number, chrome.tabs.Tab[]>()
  for (const tab of await chrome.tabs.query({})) {
    if (tab.incognito || tab.groupId < 0) continue
    const list = groups.get(tab.groupId)
    if (list) list.push(tab)
    else groups.set(tab.groupId, [tab])
  }
  return groups
}

export function affectsSnapshot(change: chrome.tabs.TabChangeInfo, groups = false) {
  return change.url !== undefined || change.title !== undefined ||
    change.favIconUrl !== undefined || change.pinned !== undefined ||
    (groups && change.groupId !== undefined)
}
