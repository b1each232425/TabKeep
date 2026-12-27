import { apiFetch, NEWS_READER_URL } from "../config/api"

type PriceAlert = { sourceId: string; itemId: string; title: string }
const prefix = "steam-price:"

// 每次变价对应一个稳定的通知 ID。若上次回执丢失，仍在显示的通知只补确认。
export async function sendPriceAlerts() {
  const response = await apiFetch("/news/tracking/price-alerts/claim", { method: "POST" })
  if (!response.ok) return
  const alerts: PriceAlert[] = await response.json()
  if (!alerts.length) return
  const active = await new Promise<Set<string>>(resolve => {
    chrome.notifications.getAll(rows => resolve(new Set(chrome.runtime.lastError ? [] : Object.keys(rows))))
  })
  const itemIds: string[] = []
  for (const alert of alerts) {
    const key = prefix + alert.sourceId + ":" + alert.itemId
    const sent = active.has(key) || await new Promise<boolean>(resolve => {
      chrome.notifications.create(key, {
        type: "basic", iconUrl: chrome.runtime.getURL("assets/icon.png"),
        title: "Steam 国区价格提醒", message: alert.title,
      }, id => resolve(!chrome.runtime.lastError && id === key))
    })
    if (sent) itemIds.push(alert.itemId)
  }
  if (itemIds.length) await apiFetch("/news/tracking/price-alerts/ack", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ itemIds }),
  })
}

// 借用已有的本机检查时钟，不访问 Steam 或打开临时网页。
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === "web-monitor") void sendPriceAlerts().catch(() => {})
})

chrome.notifications.onClicked.addListener(key => {
  if (!key.startsWith(prefix)) return
  const source = key.slice(prefix.length).split(":")[0]
  if (!source) return
  void apiFetch("/news/browser-session", { method: "POST" }).then(async response => {
    if (!response.ok) return
    const { ticket } = await response.json()
    if (!ticket) return
    await chrome.tabs.create({
      url: NEWS_READER_URL + "?collection=steam&source=" + encodeURIComponent(source) + "#ticket=" + encodeURIComponent(ticket),
    })
  }).catch(() => {})
})
