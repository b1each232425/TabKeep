import {
  injectTKtranslator,
  type TKtranslatorResponse,
} from "../translator/TKtranslator"
import {
  installTKtranslatorYoutubeBridge,
  injectTKtranslatorVideo,
  type TKtranslatorVideoResponse,
} from "../translator/TKtranslatorVideo"

export async function startTKtranslatorInTab(
  tabId: number,
): Promise<TKtranslatorResponse> {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "ISOLATED",
    func: injectTKtranslator,
    args: [tabId],
  })
  const result = results[0]?.result as TKtranslatorResponse | undefined
  if (!result) {
    throw new Error("TKtranslator 未能在当前页面启动")
  }
  return result
}

export async function stopTKtranslatorInTab(
  tabId: number,
): Promise<TKtranslatorResponse> {
  const response = (await chrome.tabs.sendMessage(tabId, {
    type: "TKTRANSLATOR_CONTROL",
    action: "stop",
  })) as TKtranslatorResponse | undefined
  return response ?? {
    ok: false,
    name: "TKtranslator",
    status: "stopped",
    tabId,
    error: "当前页面没有响应停止请求",
  }
}

export async function getTKtranslatorStatusInTab(
  tabId: number,
): Promise<TKtranslatorResponse> {
  try {
    const response = (await chrome.tabs.sendMessage(tabId, {
      type: "TKTRANSLATOR_CONTROL",
      action: "status",
    })) as TKtranslatorResponse
    if (response) return response
  } catch {
    // 页面尚未运行 TKtranslator，按停止状态显示。
  }
  return {
    ok: true,
    name: "TKtranslator",
    status: "stopped",
    tabId,
    totalCount: 0,
    translatedCount: 0,
  }
}

export async function startTKtranslatorVideoInTab(
  tabId: number,
): Promise<TKtranslatorVideoResponse> {
  const current = await getTKtranslatorVideoStatusInTab(tabId)
  if (!["stopped", "unsupported", "error"].includes(current.status)) return current
  if (current.status !== "stopped") await stopTKtranslatorVideoInTab(tabId)

  const tab = await chrome.tabs.get(tabId)
  const youtube = (() => {
    try {
      const host = new URL(tab.url ?? "").hostname
      return host === "www.youtube.com" || host === "m.youtube.com"
    } catch {
      return false
    }
  })()
  const nonce = youtube ? crypto.randomUUID() : undefined
  if (nonce) {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: installTKtranslatorYoutubeBridge,
      args: [nonce],
    })
  }
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "ISOLATED",
    func: injectTKtranslatorVideo,
    args: [tabId, nonce ?? ""],
  })
  const result = results[0]?.result as TKtranslatorVideoResponse | undefined
  if (!result) throw new Error("视频字幕翻译未能在当前页面启动")
  return result
}

export async function stopTKtranslatorVideoInTab(
  tabId: number,
): Promise<TKtranslatorVideoResponse> {
  try {
    const response = (await chrome.tabs.sendMessage(tabId, {
      type: "TKTRANSLATOR_VIDEO_CONTROL",
      action: "stop",
    })) as TKtranslatorVideoResponse | undefined
    return response ?? {
      ok: true,
      name: "TKtranslatorVideo",
      status: "stopped",
      tabId,
    }
  } catch {
    return { ok: true, name: "TKtranslatorVideo", status: "stopped", tabId }
  }
}

export async function getTKtranslatorVideoStatusInTab(
  tabId: number,
): Promise<TKtranslatorVideoResponse> {
  try {
    const response = (await chrome.tabs.sendMessage(tabId, {
      type: "TKTRANSLATOR_VIDEO_CONTROL",
      action: "status",
    })) as TKtranslatorVideoResponse | undefined
    if (response) return response
  } catch {
    // 当前标签页尚未启动视频字幕翻译。
  }
  return { ok: true, name: "TKtranslatorVideo", status: "stopped", tabId }
}

export async function selectTKtranslatorVideoTrackInTab(
  tabId: number,
  trackId: string,
): Promise<TKtranslatorVideoResponse> {
  const response = (await chrome.tabs.sendMessage(tabId, {
    type: "TKTRANSLATOR_VIDEO_CONTROL",
    action: "select-track",
    trackId,
  })) as TKtranslatorVideoResponse | undefined
  return response ?? {
    ok: false,
    name: "TKtranslatorVideo",
    status: "error",
    tabId,
    error: "当前页面没有响应字幕轨切换请求",
  }
}
