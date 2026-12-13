export type TKtranslatorStatus = "translating" | "completed" | "stopped"

export interface TKtranslatorResponse {
  ok: boolean
  name: "TKtranslator"
  status: TKtranslatorStatus
  tabId?: number
  totalCount?: number
  translatedCount?: number
  failedCount?: number
  error?: string
}

/**
 * 按需注入当前标签页。函数体会被 Chrome 序列化，因此不能依赖模块级闭包。
 */
export function injectTKtranslator(tabId?: number): TKtranslatorResponse {
  type ControlMessage = {
    type?: string
    action?: string
  }

  type PageCandidate = {
    id: string
    element: HTMLElement
    text: string
    inline: boolean
  }

  type BatchResult = {
    id: string
    translatedText?: string
    error?: string
  }

  type BatchResponse = {
    ok: boolean
    results?: BatchResult[]
    error?: string
  }

  type Manager = {
    start: () => TKtranslatorResponse
    stop: () => TKtranslatorResponse
    getStatus: () => TKtranslatorResponse
  }

  type ManagerRegistry = typeof globalThis & {
    __tabKeepTKtranslator?: Manager
  }

  const registry = globalThis as ManagerRegistry
  if (registry.__tabKeepTKtranslator) {
    return registry.__tabKeepTKtranslator.start()
  }

  class TKtranslator {
    private status: TKtranslatorStatus = "stopped"
    private running = false
    private totalCount = 0
    private translatedCount = 0
    private failedCount = 0
    private error?: string
    private readonly rendered = new Set<HTMLElement>()

    private readonly onMessage = (
      message: ControlMessage,
      _sender: chrome.runtime.MessageSender,
      sendResponse: (response: TKtranslatorResponse) => void
    ): boolean => {
      if (message?.type !== "TKTRANSLATOR_CONTROL") return false

      if (message.action === "stop") {
        sendResponse(this.stop())
      } else if (message.action === "status") {
        sendResponse(this.getStatus())
      }
      return false
    }

    start(): TKtranslatorResponse {
      if (this.running || this.status === "completed") return this.getStatus()

      this.running = true
      this.status = "translating"
      this.error = undefined
      this.totalCount = 0
      this.translatedCount = 0
      this.failedCount = 0
      chrome.runtime.onMessage.addListener(this.onMessage)
      this.emitProgress()

      // 先让注入函数返回，避免正文很长时弹窗一直停在“处理中”。
      void this.scanAndTranslate()
      return this.getStatus()
    }

    private async scanAndTranslate(): Promise<void> {
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      if (!this.running) return

      const candidates = this.collectCandidates()
      this.totalCount = candidates.length
      this.emitProgress()
      if (candidates.length === 0) {
        this.running = false
        this.status = "completed"
        this.error = "当前页面没有找到可翻译的正文段落"
        this.emitProgress()
        return
      }

      await this.translateCandidates(candidates)
    }

    stop(): TKtranslatorResponse {
      this.running = false
      this.status = "stopped"
      chrome.runtime.onMessage.removeListener(this.onMessage)
      this.clearRenderedTranslations()
      this.totalCount = 0
      this.translatedCount = 0
      this.failedCount = 0
      this.error = undefined

      const currentRegistry = globalThis as ManagerRegistry
      if (currentRegistry.__tabKeepTKtranslator === this) {
        delete currentRegistry.__tabKeepTKtranslator
      }
      return this.getStatus()
    }

    getStatus(): TKtranslatorResponse {
      return {
        ok: true,
        name: "TKtranslator",
        status: this.status,
        tabId,
        totalCount: this.totalCount,
        translatedCount: this.translatedCount,
        failedCount: this.failedCount,
        error: this.error
      }
    }

    private collectCandidates(): PageCandidate[] {
      const root = document.body
      const textBlockSelector =
        "p, li, blockquote, h1, h2, h3, h4, h5, h6, dt, dd, th, td, figcaption, legend, [role='heading']"
      const controlSelector =
        "a, button, label, summary, [role='button'], [role='link'], [role='tab'], [role='menuitem']"
      const excludedSelector =
        "input, select, textarea, option, script, style, noscript, template, " +
        "pre, code, kbd, samp, svg, canvas, [contenteditable='true'], " +
        "[aria-hidden='true'], [data-tktranslator-translation='true']"

      const hasDirectText = (element: HTMLElement) =>
        Array.from(element.childNodes).some(
          (node) =>
            node.nodeType === Node.TEXT_NODE &&
            Boolean(node.textContent?.trim())
        )

      const textBlocks = Array.from(
        root.querySelectorAll<HTMLElement>(textBlockSelector)
      ).filter((element) => {
        const nestedBlock = element.querySelector(textBlockSelector)
        return !nestedBlock
      })

      const controls = Array.from(
        root.querySelectorAll<HTMLElement>(controlSelector)
      ).filter(
        (element) =>
          !element.closest(textBlockSelector) &&
          !element.querySelector(textBlockSelector)
      )

      // 页面标题栏、导航项和一些设置标签只用普通 div/span 承载文字。
      const genericText = Array.from(
        root.querySelectorAll<HTMLElement>(
          "div, span, strong, em, b, i, small, header, nav, footer, aside, section, main"
        )
      ).filter((element) => {
        const nestedTextBlock = Array.from(element.children).some(
          (child) =>
            child.matches(
              `div, header, nav, footer, aside, section, main, ${textBlockSelector}, ${controlSelector}`
            ) &&
            Boolean(child.textContent?.trim())
        )
        return (
          hasDirectText(element) &&
          !nestedTextBlock &&
          !element.closest(`${textBlockSelector}, ${controlSelector}`)
        )
      })

      const genericElements = new Set(genericText)
      const elements = [...textBlocks, ...controls, ...genericText].filter(
        (element) => {
          if (!genericElements.has(element)) return true
          let parent = element.parentElement
          while (parent && parent !== root) {
            if (genericElements.has(parent)) return false
            parent = parent.parentElement
          }
          return true
        }
      )

      return elements
        .map((element, index) => ({
          id: `tk-${index}`,
          element,
          text: (element.innerText || element.textContent || "")
            .replace(/\s+/g, " ")
            .trim(),
          inline:
            element.matches(controlSelector) ||
            element.matches("span, strong, em, b, i, small")
        }))
        .filter(({ element, text, inline }) => {
          const isHeading = /^H[1-6]$/.test(element.tagName)
          const isShortLabel = element.matches(
            "div, span, dt, dd, th, td, figcaption, legend, [role='heading']"
          )
          const minimumLength = inline || isHeading || isShortLabel ? 2 : 20
          return (
            text.length >= minimumLength &&
            element.getClientRects().length > 0 &&
            !element.closest(excludedSelector)
          )
        })
    }

    private async translateCandidates(
      candidates: PageCandidate[]
    ): Promise<void> {
      const queue: PageCandidate[][] = []
      let batch: PageCandidate[] = []
      let batchChars = 0
      for (const candidate of candidates) {
        const chars = Array.from(candidate.text).length
        if (chars > 12_000) {
          this.renderTranslation(
            candidate,
            "",
            "段落超过 12,000 字符，暂不翻译"
          )
          this.failedCount += 1
          this.emitProgress()
          continue
        }
        if (
          batch.length > 0 &&
          (batch.length >= 8 || batchChars + chars > 2_000)
        ) {
          queue.push(batch)
          batch = []
          batchChars = 0
        }
        batch.push(candidate)
        batchChars += chars
      }
      if (batch.length > 0) queue.push(batch)

      for (const currentBatch of queue) {
        if (!this.running) return
        let response: BatchResponse
        try {
          response = (await chrome.runtime.sendMessage({
            type: "TKTRANSLATOR_TRANSLATE_BATCH",
            items: currentBatch.map(({ id, text }) => ({ id, text })),
            sourceLang: "auto",
            targetLang: "简体中文"
          })) as BatchResponse
          if (!response) {
            response = { ok: false, error: "扩展后台没有返回翻译结果" }
          }
        } catch (error) {
          response = {
            ok: false,
            error: error instanceof Error ? error.message : String(error)
          }
        }

        const results = new Map(
          (response.results ?? []).map((result) => [result.id, result])
        )
        for (const candidate of currentBatch) {
          if (!this.running) return
          const result = results.get(candidate.id)
          const translatedText = result?.translatedText?.trim()
          const error = translatedText
            ? undefined
            : result?.error || response.error || "翻译服务没有返回译文"
          const inserted = this.renderTranslation(
            candidate,
            translatedText ?? "",
            error
          )
          if (inserted && translatedText) {
            this.translatedCount += 1
          } else {
            this.failedCount += 1
          }
          this.emitProgress()
        }
      }

      if (!this.running) return
      this.running = false
      this.status = "completed"
      this.emitProgress()
    }

    private renderTranslation(
      candidate: PageCandidate,
      text: string,
      error?: string
    ): HTMLElement | null {
      const element = this.findCurrentElement(candidate)
      if (!element) return null

      const translated = document.createElement(
        candidate.inline ? "span" : "div"
      )
      translated.dataset.tktranslatorTranslation = "true"
      translated.setAttribute("lang", "zh-Hans")
      translated.setAttribute("dir", "auto")
      translated.style.cssText = candidate.inline
        ? "display:inline;margin-inline-start:.35em;color:#1558a6;font:inherit;white-space:normal;"
        : "display:block;margin:.45em 0 .15em;padding:.35em .6em;color:#1558a6;" +
          "background:rgba(59,130,246,.07);border-left:2px solid #60a5fa;border-radius:0 4px 4px 0;" +
          "font:inherit;line-height:1.65;white-space:pre-wrap;"
      if (error) {
        translated.style.color = "#9a5b00"
        translated.style.borderLeftColor = "#e5a93d"
        translated.textContent = `翻译失败：${error}`
      } else {
        translated.textContent = text
      }
      if (candidate.inline) {
        element.append(translated)
      } else if (element.tagName === "LI") {
        element.append(translated)
      } else {
        element.insertAdjacentElement("afterend", translated)
      }
      if (!translated.isConnected) return null
      this.rendered.add(translated)
      return translated
    }

    private findCurrentElement(candidate: PageCandidate): HTMLElement | null {
      const normalizedText = (value: string) =>
        value.replace(/\s+/g, " ").trim()
      const matches = (element: HTMLElement) =>
        element.isConnected &&
        normalizedText(element.innerText || element.textContent || "") ===
          candidate.text &&
        !element.closest("[data-tktranslator-translation='true']")

      if (matches(candidate.element)) return candidate.element

      const root = document.body
      const tagName = candidate.element.tagName.toLowerCase()
      return (
        Array.from(root.querySelectorAll<HTMLElement>(tagName)).find(matches) ??
        null
      )
    }

    private clearRenderedTranslations(): void {
      for (const element of this.rendered) element.remove()
      this.rendered.clear()
    }

    private emitProgress(): void {
      void chrome.runtime
        .sendMessage({
          type: "TKTRANSLATOR_PROGRESS",
          ...this.getStatus()
        })
        .catch(() => undefined)
    }
  }

  const manager = new TKtranslator()
  registry.__tabKeepTKtranslator = manager
  return manager.start()
}
