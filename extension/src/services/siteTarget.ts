// 内容脚本和后台共用同一套规则，后台只根据网址生成请求。
export function siteTarget(page: URL) {
  const host = page.hostname
  const path = page.pathname
  const source = (title: string, url: string) => ({
    title, url, endpoint: "/news/sources", body: { url },
  })
  if (host === "tieba.baidu.com" || host === "www.tieba.baidu.com") {
    const name = page.searchParams.get("kw")?.trim()
    if (/^\/f\/?$/.test(path) && name && !name.includes("�")) {
      return source("贴吧 · " + name, "https://tieba.baidu.com/f?kw=" + encodeURIComponent(name))
    }
    return null
  }
  if (["bbs.nga.cn", "nga.178.com", "ngabbs.com"].includes(host)) {
    if (!/^\/thread\.php\/?$/.test(path)) return null
    const key = page.searchParams.get("fid") ? "fid" : "stid"
    const id = page.searchParams.get(key)
    if (!id || !/^-?[0-9]{1,12}$/.test(id)) return null
    return source("NGA · " + id, `https://bbs.nga.cn/thread.php?${key}=${id}`)
  }
  if (host === "github.com") {
    const match = path.match(/^\/([a-z0-9][a-z0-9_.-]{0,38})\/([\w.-]{1,100})(?:\/|$)/i)
    if (!match || /^(orgs|users|settings|marketplace|features|topics|collections|sponsors|search|login|apps|enterprise|organizations|notifications|issues|pulls|codespaces|security|account|explore|events|site|new|resources|contact|about|pricing)$/i.test(match[1])) return null
    const repo = match[1] + "/" + match[2]
    return { title: "GitHub 仓库 · " + repo, url: "https://github.com/" + repo,
      endpoint: "/news/github/star-list/subscribe?background=true", body: { repositories: [repo] } }
  }
  if (host === "civitai.com" || host === "www.civitai.com") {
    const id = path.match(/^\/models\/([1-9]\d{0,14})(?:\/|$)/)?.[1]
    return id ? { title: "Civitai 模型 · " + id, url: "https://civitai.com/models/" + id,
      endpoint: "/news/civitai/favorites/subscribe", body: { modelIds: [Number(id)] } } : null
  }
  if (host === "steamcommunity.com" && /^\/app\/[^/]+\/discussions(?:\/|$)/.test(path)) {
    // 讨论区归入论坛，商店详情页仍然跟踪游戏动态。单个帖子不能代替整个板块。
    const match = path.match(/^\/app\/([1-9]\d{0,9})\/discussions(?:\/(\d{1,20}))?\/?$/)
    if (!match) return null
    const [, app, board = "0"] = match
    return source(`Steam 社区 · ${app} / ${board}`, `https://steamcommunity.com/app/${app}/discussions/${board}/`)
  }
  if (host === "store.steampowered.com") {
    const id = path.match(/^\/(?:news\/)?app\/([1-9]\d{0,9})(?:\/|$)/)?.[1]
    if (id) return source("Steam 游戏 · " + id, "https://store.steampowered.com/app/" + id)
    if (!path.startsWith("/feeds/")) return null
  }
  if (["huggingface.co", "www.huggingface.co", "hf.co"].includes(host)) {
    const parts = path.replace(/^\/|\/$/g, "").split("/")
    const dataset = parts[0] === "datasets"
    if (dataset) parts.shift()
    if ((dataset && parts.length < 2) ||
        /^(api|models|datasets|spaces|settings|login|docs|collections|organizations|blog|papers|join|search|pricing|tasks|learn|posts|chat|trending|notifications|new|enterprise|solutions)$/i.test(parts[0]) ||
        !parts.slice(0, 2).every(s => /^\w[\w.-]{0,95}$/.test(s) && !s.includes("..")) ||
        (parts.length > 2 && !["tree","blob","commit","commits","discussions"].includes(parts[2]))) return null
    const name = parts.slice(0, 2).join("/")
    const kind = dataset ? "数据集" : parts.length === 1 ? "作者" : "模型"
    return source("Hugging Face " + kind + " · " + name, "https://huggingface.co/" + (dataset ? "datasets/" : "") + name)
  }
  return undefined
}
