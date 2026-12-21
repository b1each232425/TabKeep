import type { ComicTextRegion } from "../types"

type Chip = {
  id: ComicTextRegion["id"]
  text: string
  vertical?: boolean
  centerX: number
  centerY: number
  width: number
  minHeight: number
  fontSize: number
  erase?: { left: number; top: number; width: number; height: number }
}

// Keep Latin words, including hyphenated names, together when they fit.
export function comicTokens(text: string) {
  return text.split(/([a-zA-Z]+(?:[-'’][a-zA-Z]+)*)/).filter(Boolean)
}

// Latin spans use the UI monospace font (~0.60 em per glyph).
export function wordColumns(token: string) {
  return Math.ceil(token.length * 0.64)
}

function wrappedLines(tokens: string[], columns: number) {
  let lines = 1, used = 0
  for (const token of tokens) {
    const length = /^[a-zA-Z]/.test(token) ? wordColumns(token) : Array.from(token).length
    if (/^[a-zA-Z]/.test(token) && used && used + length > columns) {
      lines++
      used = 0
    }
    used += length
    lines += Math.floor((used - 1) / columns)
    used = (used - 1) % columns + 1
  }
  return lines
}

// Balance short CJK lines within the existing height. Allow hanging punctuation,
// but never discard a character or split an English word to satisfy the rules.
export function dialogueLines(text: string, cols: number): string[] | null {
  const closing = /^(?:[，。！？；：、…,.!?～—♡）】」』”’]|\.{2,})$/u
  const chars = text.match(/\.{2,}|./gu) ?? []
  if (cols < 1 || chars.length > 160 || /[a-zA-Z]/.test(text) || !chars.some(c => closing.test(c))) return null
  const count = Math.ceil(chars.length / cols)
  if (count <= 1 || chars.every(c => closing.test(c))) return [text]
  let best: { cost: number; lines: string[] } | undefined
  const goal = chars.length / count
  let states = new Map([[0, { cost: 0, lines: [] as string[] }]])
  for (let line = 0; line < count; line++) {
    const next = new Map<number, { cost: number; lines: string[] }>()
    for (const [start, prev] of states) {
      const remaining = count - line - 1
      const end = Math.min(chars.length, start + cols + 2)
      for (let j = Math.max(start + 1, chars.length - remaining * (cols + 2)); j <= end; j++) {
        const len = j - start
        if (len > cols && !(closing.test(chars[j - 1])
          || chars.slice(start, j).filter(c => closing.test(c)).length >= len - cols)) continue
        const cost = prev.cost + (len - goal) ** 2 + (len > cols ? 5 : 0)
          + (closing.test(chars[start]) ? 60 : 0)
          + (/[（【「『“‘]/.test(chars[j - 1]) ? 60 : 0)
          + (chars.slice(start, j).every(c => closing.test(c)) ? 120 : 0)
        if (cost < (next.get(j)?.cost ?? Infinity))
          next.set(j, { cost, lines: [...prev.lines, chars.slice(start, j).join("")] })
      }
    }
    const complete = next.get(chars.length)
    if (complete && (!best || complete.cost < best.cost)) best = complete
    states = next
  }
  return best?.lines ?? null
}

// Keep the cover tied to the source, independently of the translated line breaks.
function typesetBalloons(chips: Chip[], regions: ComicTextRegion[], sx: number, sy: number) {
  const byId = new Map(regions.map(r => [r.id, r]))
  for (const chip of chips) {
    const region = byId.get(chip.id)!
    const b = region.bubbleBounds
    const t = region.textBounds
    if (!b || b.width <= 0 || b.height <= 0 || t.width <= 0 || t.height <= 0) continue
    const marginX = Math.min(t.x - b.x, b.x + b.width - t.x - t.width) * sx
    const marginY = Math.min(t.y - b.y, b.y + b.height - t.y - t.height) * sy
    if (marginX < 0.25 || marginY < 0.25) continue
    const centerX = (b.x + b.width / 2) * sx
    const centerY = (b.y + b.height / 2) * sy
    const erase = {
      left: t.x * sx - Math.min(1.5, marginX / 2),
      top: t.y * sy - Math.min(1.5, marginY / 2),
      width: t.width * sx + Math.min(3, marginX),
      height: t.height * sy + Math.min(3, marginY),
    }
    const tokens = comicTokens(chip.text)
    const longest = tokens.reduce((n, token) =>
      /^[a-zA-Z]/.test(token) ? Math.max(n, wordColumns(token)) : n, 1)
    // Inset the text to leave room for curved edges. Never shrink below 13px.
    let bestScore = Infinity
    const maxSize = Math.max(17, Math.min(24, Math.round(Math.min(b.width * sx, b.height * sy) / 6)))
    for (let fontSize = maxSize; fontSize >= 13; fontSize--) {
      const cols = Math.floor((b.width * sx * 0.94 - 2) / fontSize)
      if (cols < longest) continue
      const lines = wrappedLines(tokens, cols)
      const minHeight = Math.ceil(lines * fontSize * 1.24) + 3
      if (minHeight > b.height * sy * 0.92) continue
      const width = Math.min(cols, Array.from(chip.text).length) * fontSize + 2
      const intersects = chips.some(other => {
        if (other === chip) return false
        const dx = Math.abs(other.centerX - centerX)
        const dy = Math.abs(other.centerY - centerY)
        return dx < (other.width + width) / 2 + 2 && dy < (other.minHeight + minHeight) / 2 + 2
      })
      if (intersects) continue
      // Trade a small size reduction for fewer short lines in narrow balloons.
      const score = (maxSize - fontSize) + 2 * lines + (cols === 1 && lines > 1 ? 4 : 0)
      if (score < bestScore) {
        Object.assign(chip, { centerX, centerY, width, minHeight, fontSize, erase })
        bestScore = score
      }
    }
  }
  return chips
}

// Large lettering on restored covers can use the original title's footprint.
export function sizeRestoredTitles(chips: Chip[], regions: ComicTextRegion[],
  repairs: Record<string, string>, sx: number, sy: number) {
  for (const chip of chips) {
    if (!repairs[chip.id] || chip.erase) continue
    const b = regions.find(r => r.id === chip.id)?.textBounds
    if (!b) continue
    if (b.height * sy >= b.width * sx * 1.8 && !/[a-zA-Z]/.test(chip.text)) {
      const centerX = (b.x + b.width / 2) * sx
      const centerY = (b.y + b.height / 2) * sy
      for (let fontSize = 32; fontSize >= 14; fontSize--) {
        const length = Array.from(chip.text).length
        const rows = Math.floor((b.height * sy - 14) / fontSize)
        if (rows < 2) continue
        const cols = Math.ceil(length / rows)
        const width = Math.ceil(cols * fontSize * 1.25) + 10
        const minHeight = Math.min(rows, length) * fontSize + 12
        if (width > b.width * sx || chips.some(c => c !== chip &&
          Math.abs(c.centerX - centerX) < (width + c.width) / 2 &&
          Math.abs(c.centerY - centerY) < (minHeight + c.minHeight) / 2)) continue
        Object.assign(chip, { vertical: true, fontSize, width, minHeight, centerX, centerY })
        break
      }
      continue
    }
    if (b.width * sx < b.height * sy * 2) continue
    const count = Array.from(chip.text).length
    const fontSize = Math.floor(Math.min(42, b.height * sy * 0.52, (b.width * sx - 12) / count))
    if (fontSize <= chip.fontSize) continue
    const width = count * fontSize + 10
    const minHeight = Math.ceil(fontSize * 1.25) + 9
    const centerX = (b.x + b.width / 2) * sx
    const centerY = (b.y + b.height / 2) * sy
    if (chips.some(c => c !== chip &&
      Math.abs(c.centerX - centerX) < (width + c.width) / 2 + 2 &&
      Math.abs(c.centerY - centerY) < (minHeight + c.minHeight) / 2 + 2)) continue
    Object.assign(chip, { fontSize, width, minHeight, centerX, centerY })
  }
}

export function buildInlineTextRegions(
  regions: ComicTextRegion[], imageWidth: number | null | undefined,
  imageHeight: number | null | undefined, w: number, h: number,
  maxFont = 17,
): Chip[] {
  // Try other packing orders only when a crowded panel displaces a translation.
  let best: ReturnType<typeof place> = null
  for (const order of ["right", "bottom", "long", "top", "left"] as const) {
    const layout = place(regions, imageWidth, imageHeight, w, h, maxFont, order)
    if (layout && (!best || layout.cost < best.cost)) best = layout
    if (best && best.worst < 40) break
  }
  if (best) return typesetBalloons(best.chips, regions, w / (imageWidth || w), h / (imageHeight || h))
  return maxFont > 11
    ? buildInlineTextRegions(regions, imageWidth, imageHeight, w, h, maxFont - 1)
    : []
}

function place(
  regions: ComicTextRegion[], imageWidth: number | null | undefined,
  imageHeight: number | null | undefined, w: number, h: number,
  maxFont: number, priority: "right" | "bottom" | "long" | "top" | "left",
) {
  let worst = 0, total = 0
  const placed: Chip[] = []
  const sx = w / (imageWidth || w)
  const sy = h / (imageHeight || h)
  // Reserve the right edge first, then restore the original reading order.
  const ordered = regions.filter(r => r.translatedText?.trim())
  const order = new Map(ordered.map((r, i) => [r.id, i]))
  ordered.sort((a, b) => {
    switch (priority) {
      case "long": return b.translatedText!.length - a.translatedText!.length
      case "top": return a.textBounds.y - b.textBounds.y
      case "bottom": return b.textBounds.y - a.textBounds.y
      case "left": return a.textBounds.x - b.textBounds.x
      case "right": return b.textBounds.x - a.textBounds.x
    }
  })
  for (const region of ordered) {
    const text = region.translatedText?.replace(/\s+/g, " ").trim()
    if (!text) continue
    const b = region.bubbleBounds ?? region.textBounds
    const x = (b.x + b.width / 2) * sx
    const y = (b.y + b.height / 2) * sy
    const length = Array.from(text).length
    const tokens = comicTokens(text)
    const longest = tokens.reduce((n, t) => /^[a-zA-Z]/.test(t) ? Math.max(n, wordColumns(t)) : n, 0)
    const nearby = ordered.filter(other => {
      const box = other.bubbleBounds ?? other.textBounds
      return Math.abs((box.x + box.width / 2) * sx - x) < 170 &&
        Math.abs((box.y + box.height / 2) * sy - y) < 150
    }).length
    const cap = Math.min(maxFont, nearby >= 6 ? 13 : nearby >= 4 ? 15 : 17)
    let best: Chip | undefined
    let cost = Infinity
    for (const fontSize of [17, 16, 15, 14, 13, 12, 11]) {
      if (fontSize > cap || fontSize < Math.min(13, cap)) continue
      const limit = Math.min(length, Math.floor((w - 16) / fontSize))
      const ideal = Math.max(4, Math.ceil(Math.sqrt(length * 1.45)))
      const natural = Math.round(b.width * sx / fontSize)
      // Try both narrow vertical balloons and wider narration boxes.
      const widths = new Set([ideal, natural, ideal - 2, ideal + 2, ideal + 4, ideal - 1, ideal + 1, 3]
        .map(n => Math.min(limit, Math.max(3, n, longest))))
      for (const cols of widths) {
        if (cols < 1) continue
        const lines = longest ? wrappedLines(tokens, cols) : Math.ceil(length / cols)
        const width = (longest ? cols : Math.ceil(length / lines)) * fontSize + 10
        const minHeight = Math.ceil(lines * fontSize * 1.25) + 9
        if (minHeight > h - 6) continue
        const points = [[x, y]]
        const xs = [x], ys = [y]
        for (const p of placed) {
          const dx = (p.width + width) / 2 + 3
          const dy = (p.minHeight + minHeight) / 2 + 3
          xs.push(p.centerX - dx, p.centerX + dx)
          ys.push(p.centerY - dy, p.centerY + dy)
          if (Math.abs(x - p.centerX) < dx && Math.abs(y - p.centerY) < dy)
            points.push([p.centerX - dx, y], [p.centerX + dx, y], [x, p.centerY - dy], [x, p.centerY + dy])
        }
        if (fontSize === Math.min(13, cap) && cost > 30) {
          // In dense panels the closest gap can be diagonal to several balloons.
          const nearest = (values: number[], target: number) =>
            values.sort((a, b) => Math.abs(a - target) - Math.abs(b - target)).slice(0, 16)
          const nearY = nearest(ys, y)
          for (const px of nearest(xs, x)) for (const py of nearY) points.push([px, py])
        }
        for (const [px, py] of points) {
          const centerX = Math.max(width / 2 + 3, Math.min(px, w - width / 2 - 3))
          const centerY = Math.max(minHeight / 2 + 3, Math.min(py, h - minHeight / 2 - 3))
          const shape = Math.abs(width - b.width * sx) + Math.abs(minHeight - b.height * sy)
          const score = Math.hypot(centerX - x, centerY - y) + (17 - fontSize) * 6 + shape * 0.12
          if (score >= cost || placed.some(p =>
            Math.abs(p.centerX - centerX) < (width + p.width) / 2 + 2 &&
            Math.abs(p.centerY - centerY) < (minHeight + p.minHeight) / 2 + 2)) continue
          best = { id: region.id, text, width, minHeight, fontSize, centerX, centerY }
          cost = score
        }
      }
      if (cost < (18 - fontSize) * 6) break
    }
    if (!best) return null
    const offset = Math.hypot(best.centerX - x, best.centerY - y)
    worst = Math.max(worst, offset)
    total += offset
    placed.push(best)
  }
  const chips = placed.sort((a, b) => order.get(a.id)! - order.get(b.id)!)
  return { chips, worst, cost: total + worst * 6 }
}
