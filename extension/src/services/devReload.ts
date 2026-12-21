// 浏览器卸载扩展时会关闭待加载页。所有由后台触发的重载都先检查标签。
const reload = chrome.runtime.reload.bind(chrome.runtime)
const prefix = chrome.runtime.getURL("tabs/restore.html") + "#"
chrome.runtime.reload = () => {
  void chrome.tabs.query({}).then(tabs => {
    if (tabs.some(t => t.url?.startsWith(prefix) || t.pendingUrl?.startsWith(prefix))) {
      console.info("TabKeep 有待加载标签，已推迟重载。")
      return
    }
    reload()
  }).catch(() => console.warn("无法确认待加载标签，已跳过此次重载。"))
}

// 保留浏览器的延迟更新时机，不在收到通知时强制安装。
chrome.runtime.onUpdateAvailable.addListener(() => {
  console.info("TabKeep 更新将在浏览器允许时安装。")
})

export {}
