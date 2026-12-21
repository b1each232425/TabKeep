import { parseHTML } from "linkedom/worker"

// 只接受规范化的讨论区地址，不向桌面端传递原始 HTML 或登录信息。
export async function steamForum(url: unknown) {
  if (typeof url !== "string" || !/^https:\/\/steamcommunity\.com\/app\/[0-9]+\/discussions\/[0-9]+\/$/.test(url))
    return { state: "invalid" }
  try {
    const response = await fetch(url + "?l=schinese", {
      credentials: "include", redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(15000),
    })
    if (response.type === "opaqueredirect" || [401, 403].includes(response.status)) return { state: "verify" }
    if (!response.ok) return { state: "error" }
    const html = await response.text()
    if (html.length > 4_000_000) return { state: "error" }
    const { document } = parseHTML(html)
    const title = document.querySelector(".apphub_AppName, .apphub_AppNameText")?.textContent?.trim()
      || document.querySelector("title")?.textContent?.trim().slice(0, 180)
    const rows = Array.from(document.querySelectorAll(".forum_topic"))
    if (!rows.length) return { state: /agegate|agecheck|contentcheck|adult_content|login_form|CONTENT YOU HAVE ASKED NOT TO SEE|您要求不予显示/i.test(html) ? "verify" : "error", title }
    const items = []
    for (const row of rows.slice(0, 60)) {
      if (row.classList.contains("sticky") || row.querySelector(".sticky,.topicsticky,[title='置顶']")) continue
      const link = row.querySelector("a.forum_topic_overlay")?.getAttribute("href")
      if (!link?.startsWith(url) || !/^[0-9]+\/?$/.test(link.slice(url.length))) continue
      const text = (selector: string) => row.querySelector(selector)?.textContent?.trim() || ""
      const name = text(".forum_topic_name")
      if (!name) continue
      const hover = parseHTML(row.getAttribute("data-tooltip-forum") || "<html></html>").document
      items.push({
        url: link, title: name.slice(0, 500), author: text(".forum_topic_op").slice(0, 160),
        replies: text(".forum_topic_reply_count").slice(0, 32),
        updated: row.querySelector(".forum_topic_lastpost")?.getAttribute("data-timestamp")?.slice(0, 10),
        excerpt: hover.querySelector(".topic_hover_text")?.textContent?.trim().slice(0, 1500),
      })
    }
    return { state: items.length ? "ok" : "error", title: title?.slice(0, 180), items }
  } catch {
    return { state: "error" }
  }
}
