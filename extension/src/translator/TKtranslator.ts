export type TKtranslatorStatus = "translating" | "completed" | "stopped"

export interface TKtranslatorResponse {
  ok: boolean
  name: "TKtranslator"
  status: TKtranslatorStatus
  tabId?: number
  totalCount?: number
  translatedCount?: number
  failedCount?: number
  paused?: boolean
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

  type DisplayMode = "bilingual" | "translated" | "original"

  type Manager = {
    start: () => TKtranslatorResponse
    stop: () => TKtranslatorResponse
    getStatus: () => TKtranslatorResponse
  }

  type ManagerRegistry = typeof globalThis & {
    __tabKeepTKtranslator?: Manager
  }

  const registry = globalThis as ManagerRegistry
  const tooltipSelector = '[role="tooltip"],.mantine-Tooltip-tooltip,.tooltip-inner,[data-tippy-root] .tippy-content'
  if (registry.__tabKeepTKtranslator) {
    return registry.__tabKeepTKtranslator.start()
  }

  class TKtranslator {
    private status: TKtranslatorStatus = "stopped"
    private running = false
    private paused = false
    private totalCount = 0
    private translatedCount = 0
    private failedCount = 0
    private error?: string
    private readonly rendered = new Map<HTMLElement, HTMLElement>()
    private readonly sources = new Map<HTMLElement, HTMLElement>()
    private mode: DisplayMode = "bilingual"
    private readonly overrides = new Map<HTMLElement, {
      property: string
      value: string
      priority: string
      applied: string
    }>()

    getDisplayMode() {
      return this.mode
    }

    setDisplayMode(mode: DisplayMode) {
      if (this.mode === mode) return
      // Keep the paragraph being read in view when the page changes height.
      let anchor: { source: HTMLElement; node: HTMLElement; top: number } | undefined
      for (const [source, node] of this.sources) {
        const current = this.mode === "original" ? source : node
        const rect = current.getBoundingClientRect()
        if (rect.bottom <= 0 || rect.top >= innerHeight || !rect.width || !rect.height) continue
        if (!anchor || rect.top < anchor.top) anchor = { source, node, top: rect.top }
      }
      this.mode = mode
      // Read all inline font sizes before changing the layout.
      const sizes = new Map<HTMLElement, string>()
      if (mode === "translated") {
        for (const [source, node] of this.sources) {
          if (node.parentElement === source) sizes.set(source, getComputedStyle(source).fontSize)
        }
      }
      for (const [source, node] of this.sources) this.applyDisplay(source, node, sizes.get(source))
      if (anchor && window.scrollY > 0) {
        const current = mode === "original" ? anchor.source : anchor.node
        const delta = current.getBoundingClientRect().top - anchor.top
        if (Math.abs(delta) > 1) window.scrollBy({ top: delta, behavior: "instant" })
      }
      this.refreshMenu()
    }

    private restoreSource(source: HTMLElement) {
      const saved = this.overrides.get(source)
      if (!saved) return
      this.overrides.delete(source)
      const { property, value, priority, applied } = saved
      // Preserve changes made by the site while the translation was visible.
      if (source.style.getPropertyValue(property) === applied &&
          source.style.getPropertyPriority(property) === "important") {
        source.style.setProperty(property, value, priority)
      }
    }

    private applyDisplay(source: HTMLElement, node: HTMLElement, fontSize?: string) {
      this.restoreSource(source)
      const inline = node.tagName === "SPAN" && !node.dataset.stacked
      node.style.setProperty("display", this.mode === "original" ? "none" :
        inline ? "inline" : "block", "important")
      const inside = node.parentElement === source
      const heading = source.matches("h1,h2,h3,h4,h5,h6,[role=heading]")
      const failed = !!node.dataset.failed
      const replace = this.mode === "translated" && !failed &&
        !source.querySelector("a,button,input,select,textarea,img,video,svg,code,[tabindex],[role=button]") &&
        (!inside || !Array.from(source.children).some(child => child !== node))
      const accent = !replace && !inline && !heading && !inside
      node.style.margin = replace ? (inside ? "0" : "var(--tk-source-margin)") :
        inline ? "0" : inside ? ".18em 0 .3em" : "var(--tk-gap) 0 .9em"
      if (inline) node.style.marginInlineStart = replace ? "0" : ".4em"
      node.style.padding = failed ? ".2em .5em" : accent ? "0 .7em" : "0"
      node.style.borderInlineStartWidth = accent ? "2px" : "0"
      node.style.lineHeight = inline ? "inherit" : replace && !inside ? "var(--tk-source-line)" : heading ? "1.4" : "1.7"
      node.style.fontSize = inside ? "inherit" : heading && !replace
        ? "max(1em, calc(var(--tk-source-size) * .78))" : "var(--tk-source-size)"
      node.style.setProperty("color", failed ? "var(--tk-error)" : replace || inline ? "inherit" : "var(--tk-secondary)", "important")
      if (!replace) return
      const property = inside ? "font-size" : "display"
      const applied = inside ? "0px" : "none"
      if (inside) node.style.setProperty("font-size", fontSize ?? getComputedStyle(source).fontSize, "important")
      this.overrides.set(source, {
        property, applied,
        value: source.style.getPropertyValue(property),
        priority: source.style.getPropertyPriority(property)
      })
      source.style.setProperty(property, applied, "important")
    }

    private readonly dirty = new Set<HTMLElement>()
    private readonly retries = new Set<HTMLElement>()
    private timer?: number
    private nextId = 0
    private readonly pendingTips = new WeakMap<HTMLElement, string>()

    // 提示框通常只显示几秒，不能排在整页正文之后。
    private async translateTip(root: HTMLElement) {
      if (this.paused || this.status === "stopped" || !root.isConnected ||
          getComputedStyle(root).visibility !== "visible") return
      const items = this.collectCandidates(root, true).filter(({ element, text }) =>
        this.pendingTips.get(element) !== text)
      if (!items.length) return
      for (const item of items) this.pendingTips.set(item.element, item.text)
      try {
        await this.translateCandidates(items, true)
      } finally {
        for (const { element, text } of items) {
          if (this.pendingTips.get(element) === text) this.pendingTips.delete(element)
        }
      }
    }

    private readonly changes = new MutationObserver(records => {
      const tips = new Set<HTMLElement>()
      for (const record of records) {
        const target = record.target instanceof HTMLElement ? record.target : record.target.parentElement
        if (!target || target.closest("[data-tktranslator-translation], script, style, [contenteditable]")) continue
        if (record.type === "childList" &&
          [...Array.from(record.addedNodes), ...Array.from(record.removedNodes)]
            .every(node => node instanceof HTMLElement && node.dataset.tktranslatorTranslation &&
              (node.isConnected || !this.rendered.has(node)))) continue
        let root = target.closest<HTMLElement>("p,li,blockquote,h1,h2,h3,h4,h5,h6,td,th,a,button") ?? target
        if (record.type !== "attributes") {
          for (let parent: HTMLElement | null = target; parent; parent = parent.parentElement) {
            if (this.sources.has(parent)) {
              this.forget(parent)
              root = parent
            }
          }
        }
        const tip = target.closest<HTMLElement>(tooltipSelector)
        if (tip) tips.add(tip)
        const added = Array.from(record.addedNodes)
        for (const node of added) {
          if (!(node instanceof HTMLElement)) continue
          if (node.matches(tooltipSelector)) tips.add(node)
          node.querySelectorAll<HTMLElement>(tooltipSelector).forEach(el => tips.add(el))
        }
        // 独立段落或列表项追加到正文区时，只扫描新增子树。卡片、混合文本和删除仍整体核对。
        if (root === target && added.length && !record.removedNodes.length &&
            target.matches("body,main,section,div,ul,ol") && !target.closest("article,li,[role=listitem]") &&
            added.every((node): node is HTMLElement => node instanceof HTMLElement &&
              node.matches("article,p,blockquote,li,h1,h2,h3,h4,h5,h6,[role=listitem]"))) {
          for (const node of added) this.dirty.add(node)
        } else this.dirty.add(root)
      }
      for (const tip of tips) void this.translateTip(tip)
      this.schedule()
    })

    private forget(source: HTMLElement) {
      const node = this.sources.get(source)
      if (!node) return
      this.restoreSource(source)
      this.sources.delete(source)
      this.rendered.delete(node)
      node.remove()
    }

    retry(source?: HTMLElement) {
      if (this.paused) {
        this.paused = false
        this.error = undefined
        // 重新扫描当前页面，跳过已有译文，同时纳入暂停期间新增的内容。
        this.dirty.add(document.body)
      }
      for (const [element, node] of this.sources) {
        if ((!source || element === source) && node.dataset.failed) this.retries.add(element)
      }
      this.schedule()
    }

    private schedule() {
      if (this.paused || this.running || this.status === "stopped" || this.timer !== undefined ||
          (!this.dirty.size && !this.retries.size)) return
      this.timer = window.setTimeout(() => {
        this.timer = undefined
        for (const [source, node] of this.sources) {
          if (!source.isConnected || !node.isConnected || this.retries.has(source) ||
              (node.parentElement !== source && node.parentElement !== source.parentElement)) {
            this.forget(source)
            if (source.isConnected) this.dirty.add(source)
          } else if (node.parentElement !== source && source.nextElementSibling !== node) {
            // 同一列表内重排原文时复用现有译文，无需重新发送正文。
            source.insertAdjacentElement("afterend", node)
          }
        }
        this.retries.clear()
        const roots = Array.from(this.dirty).filter(root => {
          if (!root.isConnected) return false
          for (let parent = root.parentElement; parent; parent = parent.parentElement) {
            if (this.dirty.has(parent)) return false
          }
          return true
        })
        this.dirty.clear()
        const pending = roots.flatMap(root => this.collectCandidates(root))
        this.failedCount = Array.from(this.rendered.keys()).filter(node => node.dataset.failed).length
        this.translatedCount = this.rendered.size - this.failedCount
        this.totalCount = this.rendered.size + pending.length
        if (pending.length) {
          this.running = true
          this.status = "translating"
          this.error = undefined
          this.emitProgress()
          void this.translateCandidates(pending)
        } else this.refreshMenu()
      }, 220)
    }

    private readonly scheme = matchMedia("(prefers-color-scheme: dark)")
    private frame = 0
    private readonly refreshColors = () => {
      if (this.frame) return
      this.frame = requestAnimationFrame(() => {
        this.frame = 0
        const updates = Array.from(this.rendered.keys(), node => [node, this.isDark(node.parentElement)] as const)
        for (const [node, dark] of updates) this.paint(node, dark)
      })
    }
    private readonly theme = new MutationObserver(this.refreshColors)

    private isDark(parent: HTMLElement | null) {
      // Use the actual insertion surface, including cards inside a differently themed page.
      for (let el = parent; el; el = el.parentElement) {
        const style = getComputedStyle(el)
        const rgb = style.backgroundColor.match(/^rgba?\((.+)\)$/)?.[1].split(",").map(Number)
        if (rgb && (rgb[3] ?? 1) >= 0.5)
          return rgb[0] * 0.299 + rgb[1] * 0.587 + rgb[2] * 0.114 < 140
      }
      const scheme = getComputedStyle(document.documentElement).colorScheme
      return scheme === "dark" || (scheme.includes("dark") && this.scheme.matches)
    }

    private paint(node: HTMLElement, dark: boolean) {
      const failed = node.dataset.failed === "true"
      const surface = failed ? (dark ? "#372b1c" : "#fff6e6") : "transparent"
      node.style.setProperty("--tk-secondary", dark ? "#bfd3e6" : "#405a72")
      node.style.setProperty("--tk-error", dark ? "#ffcf80" : "#864600")
      node.style.setProperty("-webkit-text-fill-color", "currentColor", "important")
      node.style.setProperty("background", surface, "important")
      node.style.setProperty("text-shadow", "none", "important")
      node.style.setProperty("border-inline-start-color", failed ? "#e5a93d" : dark ? "#47627b" : "#bed3e5", "important")
    }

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
      if (!document.body) {
        await new Promise<void>(resolve => document.addEventListener("DOMContentLoaded", () => resolve(), { once: true }))
      }
      if (!this.running) return
      this.changes.observe(document.documentElement, {
        subtree: true, childList: true, characterData: true,
        attributeFilter: ["open", "hidden", "aria-hidden", "class", "style", "role", "data-state"]
      })
      const candidates = this.collectCandidates(document.body)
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
      this.paused = false
      this.running = false
      this.status = "stopped"
      chrome.runtime.onMessage.removeListener(this.onMessage)
      this.changes.disconnect()
      clearTimeout(this.timer)
      this.dirty.clear()
      this.retries.clear()
      for (const source of this.overrides.keys()) this.restoreSource(source)
      this.sources.clear()
      this.theme.disconnect()
      this.scheme.removeEventListener("change", this.refreshColors)
      cancelAnimationFrame(this.frame)
      this.frame = 0
      this.clearRenderedTranslations()
      this.totalCount = 0
      this.translatedCount = 0
      this.failedCount = 0
      this.error = undefined

      const currentRegistry = globalThis as ManagerRegistry
      if (currentRegistry.__tabKeepTKtranslator === this) {
        delete currentRegistry.__tabKeepTKtranslator
      }
      this.refreshMenu()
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
        paused: this.paused,
        error: this.error
      }
    }

    private readonly unchanged = new WeakMap<HTMLElement, string>()

    private collectCandidates(root: HTMLElement, tooltip = false): PageCandidate[] {
      // 局部样式变化可能只标记了已翻译段落中的某个子元素。
      for (let parent = root.parentElement; parent; parent = parent.parentElement) {
        if (this.sources.has(parent)) return []
      }
      const query = (selector: string) => [
        ...(root.matches(selector) ? [root] : []),
        ...Array.from(root.querySelectorAll<HTMLElement>(selector))
      ]
      const textBlockSelector =
        "p, li, blockquote, h1, h2, h3, h4, h5, h6, dt, dd, th, td, figcaption, legend, [role='heading']"
      const controlSelector =
        "a, button, label, summary, [role='button'], [role='link'], [role='tab'], [role='menuitem']"
      const excludedSelector =
        "input, select, textarea, option, script, style, noscript, template, " +
        "pre, code, kbd, samp, svg, canvas, [contenteditable]:not([contenteditable='false']), [role='textbox'], [translate='no'], " +
        "[aria-hidden='true'], [data-tktranslator-translation='true']"

      const hasDirectText = (element: HTMLElement) =>
        Array.from(element.childNodes).some(
          (node) =>
            node.nodeType === Node.TEXT_NODE &&
            Boolean(node.textContent?.trim())
        )

      // Keep independent links in compact cards separate from counters and bylines.
      const titles = new Set<HTMLElement>()
      const cards = new Set<HTMLElement>()
      const cardSelector = "li,article,[role=listitem]"
      const containers = query(cardSelector)
      const enclosing = root.parentElement?.closest<HTMLElement>(cardSelector)
      if (enclosing) containers.push(enclosing)
      for (const card of containers) {
        if (card.querySelector("p,li,article,blockquote,h1,h2,h3,h4,h5,h6,[role=heading]")) continue
        const links = Array.from(card.querySelectorAll<HTMLElement>("a[href]"))
          .filter(link => link.textContent?.trim() && !link.matches("[rel~=author],[rel~=tag]") &&
            !link.querySelector("img,picture,button"))
        if (card.querySelectorAll("a[href]").length < 2) continue
        const clipped = links.filter(link => getComputedStyle(link).textOverflow === "ellipsis")
        if (clipped.length) {
          cards.add(card)
          for (const link of clipped) if (root.contains(link)) titles.add(link)
        }
      }
      const textBlocks = query(textBlockSelector).filter((element) => {
        const nestedBlock = element.querySelector(textBlockSelector)
        return !nestedBlock
      })

      const controls = query(controlSelector).filter(
        (element) =>
          !element.closest(textBlockSelector) &&
          !element.querySelector(textBlockSelector)
      )

      // 页面标题栏、导航项和一些设置标签只用普通 div/span 承载文字。
      const genericText = query(
        "div, span, strong, em, b, i, small, header, nav, footer, aside, section, main"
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
          if (!genericElements.has(element) || element === root) return true
          let parent = element.parentElement
          while (parent) {
            if (genericElements.has(parent)) return false
            if (parent === root) break
            parent = parent.parentElement
          }
          return true
        }
      )

      return Array.from(new Set([...titles, ...elements]))
        .filter(element => {
          if (this.sources.has(element) || element.closest(excludedSelector)) return false
          if (!tooltip && this.pendingTips.has(element)) return false
          if (element.closest(tooltipSelector) && getComputedStyle(element).visibility !== "visible") return false
          if (element.closest("a[rel~=author],a[rel~=tag]")) return false
          const card = element.closest<HTMLElement>(cardSelector)
          if (card && cards.has(card) && !titles.has(element)) return false
          if (element.matches("li,div,section") && element.querySelector("button,[role=button]")) return false
          const closed = element.closest("details:not([open])")
          if (closed && !closed.querySelector(":scope > summary")?.contains(element)) return false
          // 新增前缀等文字后，翻译单位可能从内层标签变为整段。先恢复原文，避免把旧译文再次送译。
          if (this.rendered.size) {
            const nested = element.querySelectorAll<HTMLElement>("[data-tktranslator-translation]")
            for (const node of nested) {
              const source = this.rendered.get(node)
              if (!source || !element.contains(source)) return false
              this.forget(source)
            }
          }
          return true
        })
        .map(element => ({
          id: `tk-${this.nextId++}`,
          element,
          text: (element.innerText || element.textContent || "")
            .replace(/\s+/g, " ")
            .trim(),
          inline:
            element.matches(controlSelector) ||
            element.matches("span, strong, em, b, i, small")
        }))
        .filter(({ element, text, inline }) => {
          if (!/\p{L}/u.test(text) || this.unchanged.get(element) === text) return false
          if (text.length < 24 && element.closest("nav,button,[role=button],[role=tab],[role=menuitem]") &&
              /^([\p{Script=Han}\p{N}\p{P}\s]+)$/u.test(text)) return false
          const isHeading = /^H[1-6]$/.test(element.tagName)
          const isShortLabel = element.matches(
            "div, span, dt, dd, th, td, figcaption, legend, [role='heading']"
          )
          const minimumLength = inline || isHeading || isShortLabel || element.closest(tooltipSelector) ? 2 : 20
          return (
            text.length >= minimumLength &&
            element.getClientRects().length > 0
          )
        })
    }

    private async translateCandidates(
      candidates: PageCandidate[], tooltip = false
    ): Promise<void> {
      const active = () => tooltip ? this.status !== "stopped" && !this.paused : this.running
      const visible: PageCandidate[] = []
      const rest: PageCandidate[] = []
      for (const item of candidates) {
        const rect = item.element.getBoundingClientRect()
        const inView = rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth
        if (inView) visible.push(item)
        else rest.push(item)
      }
      const copies = new Map<string, PageCandidate[]>()
      const queue: PageCandidate[][] = []
      let batch: PageCandidate[] = []
      let batchChars = 0
      for (const candidate of [...visible, ...rest]) {
        const existing = copies.get(candidate.text)
        if (existing) {
          existing.push(candidate)
          continue
        }
        const chars = Array.from(candidate.text).length
        if (chars > 12_000) {
          this.renderTranslation(
            candidate,
            "",
            "段落超过 12,000 字符，暂不翻译"
          )
          this.failedCount += 1
          continue
        }
        copies.set(candidate.text, [candidate])
      }

      const unique = Array.from(copies.values(), group => group[0])
      const languages = { sourceLang: "auto", targetLang: "简体中文" }
      const cached: BatchResult[] = []
      const ready: PageCandidate[] = []
      const missing: PageCandidate[] = []
      // Keep storage messages bounded while packing misses across lookup boundaries.
      for (let offset = 0; offset < unique.length; offset += 128) {
        if (!active()) return
        const chunk = unique.slice(offset, offset + 128)
        let hits: unknown
        try {
          hits = await chrome.runtime.sendMessage({
            type: "TKTRANSLATOR_LOOKUP_PAGE",
            items: chunk.map(({ id, text }) => ({ id, text })),
            ...languages
          })
        } catch {
          // Older workers and unavailable storage fall back to normal batches.
        }
        chunk.forEach((candidate, i) => {
          const value = Array.isArray(hits) && hits[i]
          if (typeof value === "string" && value.trim()) {
            ready.push(candidate)
            cached.push({ id: candidate.id, translatedText: value })
          } else missing.push(candidate)
        })
      }
      for (const candidate of missing) {
        const chars = Array.from(candidate.text).length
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

      if (ready.length) queue.unshift(ready)
      for (const currentBatch of queue) {
        if (!active()) return
        let response: BatchResponse
        if (currentBatch === ready) {
          response = { ok: true, results: cached }
        } else {
          try {
            response = (await chrome.runtime.sendMessage({
              type: "TKTRANSLATOR_TRANSLATE_BATCH",
              items: currentBatch.map(({ id, text }) => ({ id, text })),
              ...languages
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
        }

        if (!active()) return
        if (tooltip && !response.ok) return
        if (!response.ok && /failed to fetch|networkerror|message port closed|receiving end does not exist|扩展后台没有返回翻译结果/i.test(response.error ?? "")) {
          this.running = false
          this.paused = true
          this.status = "completed"
          this.error = "翻译已暂停。请确认 TabKeep 桌面端已打开，再继续翻译。"
          this.emitProgress()
          return
        }
        const results = new Map(
          (response.results ?? []).map((result) => [result.id, result])
        )
        const targets = currentBatch.flatMap(item => copies.get(item.text)!)
        for (let i = 0; i < targets.length; i += 32) {
          if (i) await new Promise<void>(resolve => setTimeout(resolve, 0))
          if (!active()) return
          // 先读完这一组的布局与底色，再统一写入，避免逐段强制重排。
          const prepared = targets.slice(i, i + 32).map(candidate => {
            const first = copies.get(candidate.text)![0]
            const result = results.get(first.id)
            const text = result?.translatedText?.trim()
            const error = text ? undefined : result?.error || response.error || "翻译服务没有返回译文"
            const element = this.findCurrentElement(candidate)
            const layout = element && this.translationLayout(element, candidate.inline)
            return { candidate, element, layout, text, error }
          })
          for (const { candidate, element, layout, text, error } of prepared) {
            if (tooltip && !element) continue
            if (element && text && text.normalize("NFKC").replace(/\s+/g, "") ===
                candidate.text.normalize("NFKC").replace(/\s+/g, "")) {
              this.unchanged.set(element, candidate.text)
              continue
            }
            const inserted = element && this.renderTranslation(candidate, text ?? "", error, element, layout)
            if (inserted && text) this.translatedCount += 1
            else this.failedCount += 1
          }
          this.emitProgress()
        }
      }

      if (tooltip || !this.running) return
      this.totalCount = this.rendered.size
      this.failedCount = Array.from(this.rendered.keys()).filter(node => node.dataset.failed).length
      this.translatedCount = this.totalCount - this.failedCount
      this.running = false
      this.status = "completed"
      this.emitProgress()
      this.schedule()
    }

    private translationLayout(element: HTMLElement, inline: boolean) {
      const style = getComputedStyle(element)
      const stacked = (inline && element.matches("a") && style.textOverflow === "ellipsis" &&
        style.display === "block") ||
        (!inline && element.parentElement && /flex|grid/.test(getComputedStyle(element.parentElement).display) &&
          !/flex|grid/.test(style.display))
      const inside = stacked || inline || element.matches(tooltipSelector) || element.matches("li,td,th,dt,dd,figcaption,legend")
      return { inside, stacked, dark: this.isDark(inside ? element : element.parentElement),
        size: style.fontSize, weight: style.fontWeight, family: style.fontFamily,
        line: style.lineHeight, margin: style.margin || "0", align: style.textAlign,
        bottom: element.matches("p,h1,h2,h3,h4,h5,h6") ? parseFloat(style.marginBottom) || 0 : 0 }
    }

    private renderTranslation(
      candidate: PageCandidate,
      text: string,
      error?: string,
      element = this.findCurrentElement(candidate),
      layout = element ? this.translationLayout(element, candidate.inline) : null
    ): HTMLElement | null {
      if (!element || !layout || this.sources.has(element)) return null

      const translated = document.createElement(
        candidate.inline || layout.stacked ? "span" : "div"
      )
      translated.dataset.tktranslatorTranslation = "true"
      translated.setAttribute("lang", "zh-Hans")
      translated.setAttribute("dir", "auto")
      translated.style.cssText = "box-sizing:border-box;max-width:100%;min-width:0;overflow-wrap:anywhere;" +
        "border:0;border-inline-start-style:solid;font:inherit;letter-spacing:normal;text-transform:none;" +
        (candidate.inline ? "white-space:normal;" : "white-space:pre-wrap;")
      translated.style.setProperty("--tk-source-size", layout.size)
      translated.style.setProperty("--tk-source-line", layout.line)
      translated.style.setProperty("--tk-source-margin", layout.margin)
      // 原文通常自带段后距，双语模式下让译文靠近对应原文。
      translated.style.setProperty("--tk-gap", `calc(.35em - ${Math.max(0, layout.bottom)}px)`)
      translated.style.fontWeight = layout.weight
      translated.style.fontFamily = layout.family
      translated.style.textAlign = layout.stacked ? "start" : layout.align
      if (layout.stacked) translated.dataset.stacked = "true"
      if (layout.stacked && candidate.inline && !error) {
        translated.title = text
        translated.style.cssText += "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:400;"
      }
      if (error) {
        translated.dataset.failed = "true"
        translated.textContent = `翻译失败：${error} `
        const retry = document.createElement("button")
        retry.type = "button"
        retry.textContent = "重试"
        retry.style.cssText = "color:inherit;background:none;border:0;font:inherit;text-decoration:underline;cursor:pointer"
        retry.onclick = event => {
          event.preventDefault()
          event.stopPropagation()
          if (event.isTrusted) this.retry(element)
        }
        translated.append(retry)
      } else {
        translated.textContent = text
      }
      this.paint(translated, layout.dark)
      if (layout.inside) {
        element.append(translated)
      } else {
        element.insertAdjacentElement("afterend", translated)
      }
      if (!translated.isConnected) return null
      if (!this.rendered.size) {
        const options = { attributeFilter: ["class", "style", "data-theme", "data-mode", "data-color-mode"] }
        this.theme.observe(document.documentElement, options)
        this.theme.observe(document.body, options)
        this.scheme.addEventListener("change", this.refreshColors)
      }
      this.rendered.set(translated, element)
      this.sources.set(element, translated)
      this.applyDisplay(element, translated, layout.size)
      return translated
    }

    private findCurrentElement(candidate: PageCandidate): HTMLElement | null {
      const normalizedText = (value: string) =>
        value.replace(/\s+/g, " ").trim()
      const matches = (element: HTMLElement) =>
        element.isConnected &&
        !this.sources.has(element) &&
        normalizedText(element.innerText || element.textContent || "") ===
          candidate.text &&
        !element.closest("[data-tktranslator-translation='true']")

      return matches(candidate.element) ? candidate.element : null
    }

    private clearRenderedTranslations(): void {
      for (const element of this.rendered.keys()) element.remove()
      this.rendered.clear()
    }

    private refreshMenu() {
      document.dispatchEvent(new Event("tabkeep:translation-status"))
    }

    private emitProgress(): void {
      this.refreshMenu()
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
