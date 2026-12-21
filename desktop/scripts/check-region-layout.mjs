// node --experimental-strip-types scripts/check-region-layout.mjs [OCR result JSON files...]
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { buildInlineTextRegions, comicTokens, dialogueLines, wordColumns } from "../src/lib/regionLayout.ts"

for (const [phrase, columns] of [["老家寄来的信……？", 2], ["喵～♡", 1], ["那是数年前的故事——", 2], ["......真是个冷淡的家伙啊", 4]]) {
  const lines = dialogueLines(phrase, columns)
  assert.equal(lines.join(""), phrase)
  assert.ok(lines.every(s => /[\p{Letter}\p{Number}]/u.test(s)), lines.join("|"))
}
assert.deepEqual(dialogueLines("……", 1), ["……"])

const mixed = "推荐UMAICHA-N和MARUTAI"
assert.deepEqual(comicTokens(mixed), ["推荐", "UMAICHA-N", "和", "MARUTAI"])
const [chip] = buildInlineTextRegions([{
  id: "latin", translatedText: mixed, textBounds: { x: 20, y: 20, width: 40, height: 130 },
}], 600, 850, 600, 850)
assert.ok(chip.width >= wordColumns("UMAICHA-N") * chip.fontSize + 10)
assert.equal(chip.text, mixed)

const balloon = {
  id: "bubble", translatedText: "你好",
  textBounds: { x: 120, y: 125, width: 40, height: 60 },
  bubbleBounds: { x: 100, y: 100, width: 100, height: 120 },
}
const render = region => buildInlineTextRegions([region], 600, 850, 600, 850)[0]
const direct = render(balloon)
assert.ok(direct.erase)
assert.equal(direct.centerX, 150)
assert.equal(direct.centerY, 160)
assert.ok(direct.erase.left <= 120 && direct.erase.left + direct.erase.width >= 160)
assert.equal(render({ ...balloon, bubbleBounds: null }).erase, undefined)
assert.equal(render({ ...balloon, translatedText: "对白".repeat(35) }).erase, undefined)
assert.equal(render({ ...balloon, textBounds: { ...balloon.textBounds, x: 90 } }).erase, undefined)
assert.equal(render({ ...balloon, translatedText: "" }), undefined)

function check(name, { rows, size: [w, h] }) {
  for (const height of [600, 850, 900]) {
    const width = Math.round(w * height / h)
    const chips = buildInlineTextRegions(rows, w, h, width, height)
    assert.deepEqual(chips.map(c => c.id), rows.filter(r => r.translatedText?.trim()).map(r => r.id))
    for (const [i, a] of chips.entries()) {
      assert.ok(Math.min(a.centerX, width - a.centerX) >= a.width / 2)
      assert.ok(Math.min(a.centerY, height - a.centerY) >= a.minHeight / 2)
      if (a.erase) {
        const b = rows.find(r => r.id === a.id).bubbleBounds
        assert.ok(a.erase.left >= b.x * width / w && a.erase.top >= b.y * height / h)
        assert.ok(a.erase.left + a.erase.width <= (b.x + b.width) * width / w)
        assert.ok(a.erase.top + a.erase.height <= (b.y + b.height) * height / h)
        assert.ok(a.width <= b.width * width / w && a.minHeight <= b.height * height / h)
      }
      for (const b of chips.slice(i + 1)) {
        assert.ok(Math.abs(a.centerX - b.centerX) >= (a.width + b.width) / 2 ||
          Math.abs(a.centerY - b.centerY) >= (a.minHeight + b.minHeight) / 2)
      }
    }
    console.log(name, height, chips.length)
  }
}

const rows = Array.from({ length: 36 }, (_, i) => ({
  id: String(i), translatedText: "这是一句对白",
  textBounds: { x: i % 6 * 120, y: Math.floor(i / 6) * 160, width: 70, height: 70 },
}))
check("dense", { rows, size: [720, 960] })
check("overlapping", { rows: [rows[0], { ...rows[0], id: "second" },
  { ...rows[1], translatedText: null }], size: [720, 960] })
assert.deepEqual(buildInlineTextRegions(rows, 720, 960, 20, 20), [])
for (const file of process.argv.slice(2)) check(file, JSON.parse(readFileSync(file, "utf8")))
