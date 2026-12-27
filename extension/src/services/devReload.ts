// Plasmo 的开发服务重连或代码更新会重载扩展。浏览器卸载扩展时会直接关闭
// 所有尚未唤醒的扩展页，无法通过 onRemoved 补救。仅拦截开发版后台发起的重载。
if (process.env.NODE_ENV === "development") {
  const reload = chrome.runtime.reload.bind(chrome.runtime)
  const prefix = chrome.runtime.getURL("tabs/restore.html") + "#"
  chrome.runtime.reload = () => {
    void chrome.tabs.query({}).then(tabs => {
      if (tabs.some(t => t.url?.startsWith(prefix) || t.pendingUrl?.startsWith(prefix))) {
        console.info("TabKeep 有待加载标签，跳过此次开发版自动重载。")
        return
      }
      reload()
    }).catch(() => console.warn("无法确认待加载标签，已跳过此次开发版自动重载。"))
  }
}

export {}
