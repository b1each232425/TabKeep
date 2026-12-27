const CATEGORIES = [
  {
    name: "开发",
    domains: [
      "github.com", "gitlab.com", "gitee.com", "stackoverflow.com", "npmjs.com", "pypi.org",
      "developer.mozilla.org", "developer.chrome.com", "juejin.cn", "csdn.net", "cnblogs.com"
    ],
    title: /开源项目|编程语言|前端开发|后端开发|\b(?:typescript|javascript|python|kubernetes|docker|rustlang)\b/i
  },
  {
    name: "AI",
    domains: [
      "huggingface.co", "civitai.com", "modelscope.cn", "openai.com", "chatgpt.com",
      "claude.ai", "deepseek.com", "gemini.google.com", "qwen.ai", "doubao.com"
    ],
    title: /人工智能|大语言模型|机器学习|深度学习|\b(?:ai|llm|chatgpt|comfyui|stable diffusion|deepseek)\b/i
  },
  {
    name: "游戏",
    domains: ["steampowered.com", "steamcommunity.com", "steamdb.info", "epicgames.com", "taptap.cn", "xiaoheihe.cn", "gcores.com"],
    title: /游戏攻略|游戏评测|游戏资讯|游戏社区|\b(?:game walkthrough|game guide|game review)\b/i
  },
  {
    name: "设计",
    domains: ["figma.com", "dribbble.com", "behance.net", "canva.com", "iconfont.cn", "unsplash.com", "zcool.com.cn"],
    title: /设计素材|平面设计|字体下载|图标库|\b(?:ui design|ux design|design assets)\b/i
  },
  {
    name: "学习",
    domains: ["coursera.org", "edx.org", "khanacademy.org", "udemy.com", "icourse163.org", "scholar.google.com", "arxiv.org"],
    title: /公开课|在线课程|考试真题|学术论文|\b(?:mooc|online course)\b/i
  },
  {
    name: "影视",
    domains: ["bilibili.com", "youtube.com", "youtu.be", "netflix.com", "iqiyi.com", "youku.com", "v.qq.com", "movie.douban.com"],
    title: /电影推荐|电视剧|番剧|电影票房|\b(?:movie trailer|tv series)\b/i
  },
  {
    name: "购物",
    domains: ["jd.com", "taobao.com", "tmall.com", "amazon.com", "pinduoduo.com", "ebay.com", "goofish.com"],
    title: /加入购物车|商品详情|优惠券领取|\b(?:add to cart|shopping cart)\b/i
  },
  {
    name: "网盘",
    domains: ["pan.baidu.com", "pan.quark.cn", "aliyundrive.com", "alipan.com", "drive.google.com", "dropbox.com", "onedrive.live.com"],
    title: /百度网盘|夸克网盘|阿里云盘|天翼云盘|网盘分享/
  },
  {
    name: "工具",
    domains: ["translate.google.com", "deepl.com", "excalidraw.com", "draw.io", "tinypng.com", "ilovepdf.com"],
    title: /在线工具|在线转换|在线翻译|图片压缩|\b(?:json formatter|pdf converter)\b/i
  }
]

export function suggestBookmarkCategory(title: string, url: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null

  const host = parsed.hostname.replace(/\.$/, "")
  for (const category of CATEGORIES) {
    if (category.domains.some(domain => host === domain || host.endsWith("." + domain))) {
      return category.name
    }
  }

  // 综合站点的标题可能同时涉及多个主题，避免仅按规则顺序猜测。
  const matches = CATEGORIES.filter(category => category.title.test(title))
  return matches.length === 1 ? matches[0].name : null
}
