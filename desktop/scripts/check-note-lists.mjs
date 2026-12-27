// 在 Node 22 下使用 --experimental-strip-types 运行。
import assert from "node:assert/strict"
import { stickyTaskProgress } from "../src/sections/stickyNotes/stickyNoteModel.ts"
import { listKey, continueMarkdownList, prefixMarkdownLines, indentMarkdownSelection } from "../src/sections/stickyNotes/stickyMarkdownEditing.ts"

function enter(input, expected) {
  const pos = input.indexOf("|")
  const edit = continueMarkdownList(input.replace("|", ""), pos, pos)
  assert.ok(edit)
  assert.equal(edit.selectionStart, edit.selectionEnd)
  assert.equal(edit.value.slice(0, edit.selectionStart) + "|" + edit.value.slice(edit.selectionEnd), expected)
}

enter("9. 项目|", "9. 项目\n10. |")
enter("  * 条目|", "  * 条目\n  * |")
enter("- [x] 完成|", "- [x] 完成\n- [ ] |")
enter("1. 甲|乙\n2. 丙\n3. 丁\n8. 戊", "1. 甲\n2. |乙\n3. 丙\n4. 丁\n8. 戊")
enter("1. 内容\n2. |", "1. 内容\n|")
enter("- [ ] |", "|")
enter("  4) 子项|", "  4) 子项\n  5) |")
for (const text of ["普通段落", "~~~\n- 示例", "1.23"]) {
  assert.equal(continueMarkdownList(text, text.length, text.length), null)
}
assert.deepEqual(prefixMarkdownLines("", 0, 0, "1. "), { value: "1. ", selectionStart: 3, selectionEnd: 3 })
assert.equal(prefixMarkdownLines("甲\n乙\n丙", 0, 4, "1. ").value, "1. 甲\n2. 乙\n丙")
assert.equal(prefixMarkdownLines("7. 甲\n乙", 6, 6, "1. ").value, "7. 甲\n8. 乙")
assert.equal(prefixMarkdownLines("- 甲", 3, 3, "- ").value, "甲")
assert.equal(indentMarkdownSelection("- 甲", 3, 3, false).selectionStart, 5)
assert.equal(prefixMarkdownLines("- [x] 甲\n乙", 0, 9, "- [ ] ").value, "- [x] 甲\n- [ ] 乙")
assert.equal(indentMarkdownSelection("1. 甲\n2. 乙\n3. 丙", 5, 10, false).value, "1. 甲\n   1. 乙\n2. 丙")
assert.equal(listKey("- [x] 甲\n- [ ] 乙", 7, 7, "ArrowDown").value, "- [ ] 乙\n- [x] 甲")
assert.equal(listKey("1. 甲\n2. 乙", 4, 4, "ArrowDown").value, "1. 乙\n2. 甲")
assert.equal(listKey("- [ ] ", 6, 6, "Backspace").value, "")
assert.equal(listKey("1. \n2. 原文", 3, 3, "paste", "甲\n乙").value, "1. 甲\n2. 乙\n3. 原文")
assert.deepEqual(stickyTaskProgress("1. [x] 甲\n- [ ] \n~~~\n- [x] 示例\n~~~\n- [ ] 乙"), { completed: 1, total: 2 })
assert.equal(indentMarkdownSelection("1. 甲\n   1. 乙\n2. 丙", 12, 12, true).value, "1. 甲\n2. 乙\n3. 丙")
assert.equal(listKey("1. 甲\n2. 乙", 4, 4, "Backspace"), null)
assert.equal(listKey("1. 甲\n2. 乙", 4, 4, "paste", "1. A\n2. B"), null)
console.log("便签列表检查通过")
