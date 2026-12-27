export interface MarkdownEditResult {
  value: string
  selectionStart: number
  selectionEnd: number
}

export function wrapMarkdownSelection(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  prefix: string,
  suffix = prefix,
  placeholder = "文本",
): MarkdownEditResult {
  const selected = value.slice(selectionStart, selectionEnd) || placeholder
  const inserted = `${prefix}${selected}${suffix}`
  return replaceSelection(value, selectionStart, selectionEnd, inserted, prefix.length, selected.length)
}

const listItem = /^([ \t]*)([-+*]|(\d{1,9})([.)]))[ \t]+(\[[ xX]\][ \t]+)?/

function insideFence(before: string): boolean {
  let fence = ""
  for (const line of before.split("\n")) {
    const match = line.match(/^\s*(`{3,}|~{3,})(.*)$/)
    if (!match) continue
    if (!fence) fence = match[1]
    else if (match[1].startsWith(fence) && !match[2].trim()) fence = ""
  }
  return !!fence
}

export function continueMarkdownList(value: string, start: number, end: number): MarkdownEditResult | null {
  const from = value.slice(0, start).lastIndexOf("\n") + 1
  const next = value.indexOf("\n", start)
  const to = next < 0 ? value.length : next
  const line = value.slice(from, to)
  const match = line.match(listItem)
  if (!match || start < from + match[0].length || end > to || insideFence(value.slice(0, from))) return null
  const [prefix, indent, marker, digits, delimiter, task] = match
  if (!line.slice(prefix.length).trim()) return replaceSelection(value, from, to, "", 0, 0)

  const number = Number(digits) + 1
  const inserted = "\n" + indent + (digits ? number + delimiter : marker) + (task ? " [ ] " : " ")
  const edit = replaceSelection(value, start, end, inserted, inserted.length, 0)
  if (!digits || next < 0) return edit

  // 只顺延紧接着的同级连续编号，保留用户手动指定的跳号。
  const tail = value.slice(next + 1).split("\n")
  for (let i = 0; i < tail.length; i++) {
    const item = tail[i].match(listItem)
    if (!item || item[1] !== indent || item[4] !== delimiter || Number(item[3]) !== number + i) break
    tail[i] = indent + (number + i + 1) + tail[i].slice(indent.length + item[3].length)
  }
  edit.value = edit.value.slice(0, edit.selectionEnd) + value.slice(end, next + 1) + tail.join("\n")
  return edit
}

export function prefixMarkdownLines(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  prefix: string,
): MarkdownEditResult {
  const lineStart = value.slice(0, selectionStart).lastIndexOf("\n") + 1
  const nextLine = value.indexOf("\n", selectionEnd > selectionStart ? selectionEnd - 1 : selectionEnd)
  const lineEnd = nextLine === -1 ? value.length : nextLine
  const selected = value.slice(lineStart, lineEnd)
  const lines = selected.split("\n")
  const isList = ["1. ", "- ", "- [ ] "].includes(prefix)
  const remove = isList && lines.every(line => {
    const item = line.match(listItem)
    return item && (item[5] ? "- [ ] " : item[3] ? "1. " : "- ") === prefix
  })
  const previous = value.slice(0, Math.max(0, lineStart - 1)).split("\n").pop()?.match(listItem)
  let number = previous?.[3] && previous[1] === lines[0].match(/^[ \t]*/)?.[0] ? Number(previous[3]) + 1 : 1
  const inserted = lines.map(line => {
    if (!isList) return prefix + line
    const indent = line.match(/^[ \t]*/)![0]
    if (lines.length > 1 && !line.trim()) return line
    const checked = line.match(listItem)?.[5]
    const content = line.replace(listItem, "").trimStart()
    const marker = remove ? "" : prefix === "1. " ? `${number++}. ` : prefix
    if (checked && !remove) {
      return indent + (prefix === "- [ ] " ? "- " : marker) + checked + content
    }
    return indent + marker + content
  }).join("\n")
  if (isList && selectionStart === selectionEnd) {
    const caret = Math.max(lineStart, selectionStart + inserted.length - selected.length)
    return replaceSelection(value, lineStart, lineEnd, inserted, caret - lineStart, 0)
  }
  return {
    value: `${value.slice(0, lineStart)}${inserted}${value.slice(lineEnd)}`,
    selectionStart: lineStart,
    selectionEnd: lineStart + inserted.length,
  }
}

export function indentMarkdownSelection(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  outdent: boolean,
): MarkdownEditResult {
  const lineStart = value.lastIndexOf("\n", Math.max(0, selectionStart - 1)) + 1
  const nextLine = value.indexOf("\n", selectionEnd > selectionStart ? selectionEnd - 1 : selectionEnd)
  const lineEnd = nextLine === -1 ? value.length : nextLine
  const lines = value.slice(lineStart, lineEnd).split("\n")
  const parent = value.slice(0, Math.max(0, lineStart - 1)).split("\n").reverse()
    .map(s => s.match(listItem)).find(m => m && m[1].length <= (lines[0].match(/^\s*/)?.[0].length ?? 0) - Number(outdent))
  const width = (parent?.[2].length ?? 1) + 1
  let inserted = lines
    .map(line => outdent ? line.replace(new RegExp("^ {1," + width + "}|^\\t"), "") : " ".repeat(width) + line)
    .join("\n")
  const item = lines[0].match(listItem)
  if (item?.[3] && parent && !insideFence(value.slice(0, lineStart)) && inserted !== lines.join("\n")) {
    const moved = inserted.split("\n")
    const first = moved[0].match(listItem)!
    let count = 0
    let number = outdent && parent[3] ? Number(parent[3]) + 1 : 1
    for (let i = 0; i < moved.length; i++) {
      const row = moved[i].match(listItem)
      if (row?.[3] && row[1] === first[1] && row[4] === first[4]) {
        moved[i] = row[1] + number++ + moved[i].slice(row[1].length + row[3].length)
        count++
      }
    }
    inserted = moved.join("\n")
    const tail = value.slice(lineEnd).split("\n")
    const level = outdent ? first[1] : item[1]
    let expected = outdent ? Number(parent[3]) + 1 : Number(item[3]) + count
    for (let i = 1; i < tail.length; i++) {
      const row = tail[i].match(listItem)
      if (row && row[1].length > level.length) continue
      if (!row || row[1] !== level || row[4] !== item[4] || Number(row[3]) !== expected) break
      tail[i] = level + (expected + (outdent ? count : -count)) + tail[i].slice(level.length + row[3].length)
      expected++
    }
    value = value.slice(0, lineEnd) + tail.join("\n")
  }
  if (selectionStart === selectionEnd) {
    const offset = Math.max(0, selectionStart - lineStart + inserted.length - lines[0].length)
    return replaceSelection(value, lineStart, lineEnd, inserted, offset, 0)
  }
  return {
    value: `${value.slice(0, lineStart)}${inserted}${value.slice(lineEnd)}`,
    selectionStart: lineStart,
    selectionEnd: lineStart + inserted.length,
  }
}

export function insertMarkdownAtSelection(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  text: string,
): MarkdownEditResult {
  const needsLeadingBreak = selectionStart > 0 && value[selectionStart - 1] !== "\n"
  const needsTrailingBreak = selectionEnd < value.length && value[selectionEnd] !== "\n"
  const inserted = `${needsLeadingBreak ? "\n" : ""}${text}${needsTrailingBreak ? "\n" : ""}`
  return replaceSelection(value, selectionStart, selectionEnd, inserted, inserted.length, 0)
}

function replaceSelection(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  inserted: string,
  selectionOffset: number,
  selectedLength: number,
): MarkdownEditResult {
  const nextStart = selectionStart + selectionOffset
  return {
    value: `${value.slice(0, selectionStart)}${inserted}${value.slice(selectionEnd)}`,
    selectionStart: nextStart,
    selectionEnd: nextStart + selectedLength,
  }
}

export function listKey(value: string, start: number, end: number, key: string, paste?: string) {
  const lines = value.split("\n")
  const i = value.slice(0, start).split("\n").length - 1
  const offset = start - value.slice(0, start).lastIndexOf("\n") - 1
  const item = lines[i].match(listItem)
  if (!item || insideFence(lines.slice(0, i).join("\n")) || offset < item[0].length) return null
  if (paste && paste.includes("\n") && !paste.split("\n").some(line => listItem.test(line))) {
    const parts = paste.replace(/\r/g, "").trimEnd().split("\n")
    let edit = replaceSelection(value, start, end, parts[0], parts[0].length, 0)
    for (const part of parts.slice(1)) {
      const next = continueMarkdownList(edit.value, edit.selectionStart, edit.selectionEnd)
      if (!next) return null
      edit = replaceSelection(next.value, next.selectionStart, next.selectionEnd, part, part.length, 0)
    }
    return edit
  }
  if (start !== end || key === "paste") return null
  if (key === "Backspace") {
    if (offset !== item[0].length) return null
    return replaceSelection(value, start - offset, start, "", 0, 0)
  }
  const dest = i + (key === "ArrowUp" ? -1 : 1)
  const other = lines[dest]?.match(listItem)
  if (!other || item[1] !== other[1] || item[4] !== other[4]) return null
  const a = item[3] ? item[1] + item[2] : ""
  const b = other[3] ? other[1] + other[2] : ""
  const temp = lines[i]
  lines[i] = a + lines[dest].slice(b.length)
  lines[dest] = b + temp.slice(a.length)
  const pos = lines.slice(0, dest).join("\n").length + Number(dest > 0) + offset + b.length - a.length
  return { value: lines.join("\n"), selectionStart: pos, selectionEnd: pos }
}
