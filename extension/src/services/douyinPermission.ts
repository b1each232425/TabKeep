const DOUYIN_ACCESS = { origins: ["https://www.douyin.com/*"] }
const PROMPT_KEY = "douyinAccessNeeded"

export async function dismissDouyinAccessPrompt(): Promise<void> {
  try {
    await chrome.storage.session.remove(PROMPT_KEY)
  } catch {
    // 临时提示的清理失败不影响实际站点权限。
  }
}

export async function ensureDouyinAccess(): Promise<boolean> {
  const allowed = await chrome.permissions.contains(DOUYIN_ACCESS)
  if (!allowed) {
    try {
      await chrome.storage.session.set({ [PROMPT_KEY]: true })
    } catch {
      // 即使无法保存提示，调用方仍需收到缺少权限的结果。
    }
  }
  return allowed
}

export async function needsDouyinAccessPrompt(): Promise<boolean> {
  const values = await chrome.storage.session.get(PROMPT_KEY)
  if (values[PROMPT_KEY] !== true) return false
  if (!await chrome.permissions.contains(DOUYIN_ACCESS)) return true
  await dismissDouyinAccessPrompt()
  return false
}

// 只在弹窗按钮点击时调用，申请前不能等待其他异步操作。
export async function requestDouyinAccess(): Promise<boolean> {
  const granted = await chrome.permissions.request(DOUYIN_ACCESS)
  if (granted) await dismissDouyinAccessPrompt()
  return granted
}
