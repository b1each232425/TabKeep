import { bindWaiting, pendingPage } from "../services/restore"

const page = pendingPage(location.href)
if (page) {
  document.title = page.title || page.url
  // 不向网站请求图标，防止后台标签提前联网。
  if (page.favIconUrl && /^data:image\/(png|x-icon|jpeg|webp);base64,/i.test(page.favIconUrl)) {
    const icon = document.createElement("link")
    icon.rel = "icon"
    icon.href = page.favIconUrl
    document.head.append(icon)
  }
  let opening = false
  const open = async () => {
    if (opening) return
    opening = true
    const latest = pendingPage(location.href)
    if (!latest || latest.url !== page.url) return
    if (latest.laterId || latest.cleanupId) {
      const tab = await current
      if (tab?.id) await bindWaiting(tab.id, latest).catch(() => undefined)
    }
    location.replace(latest.url)
  }
  // 窗口创建过程中可见性可能短暂变化，只以浏览器选中的标签为准。
  const current = chrome.tabs.getCurrent()
  chrome.tabs.onActivated.addListener(({ tabId }) => {
    void current.then((tab) => {
      if (tab?.id === tabId) open()
    })
  })
  void current.then((tab) => {
    if (tab?.active) open()
  })
} else {
  document.title = "无法恢复网页"
  document.body.textContent = "网页地址不可用，请从 TabKeep 重新恢复。"
}
