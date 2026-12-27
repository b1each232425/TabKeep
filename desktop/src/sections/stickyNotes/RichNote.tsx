import { openExternalTarget } from "../../api/client"
import { closeHistory } from "@tiptap/pm/history"
import { useLayoutEffect, useRef, useState } from "react"
import { EditorContent, useEditor, type Editor } from "@tiptap/react"
import { BubbleMenu } from "@tiptap/react/menus"
import { StarterKit } from "@tiptap/starter-kit"
import { TaskItem, TaskList } from "@tiptap/extension-list"
import { Markdown } from "@tiptap/markdown"
import Image from "@tiptap/extension-image"
import { TextSelection } from "@tiptap/pm/state"
import { Bold, Italic, Link, Code2 } from "lucide-react"
import { watchStickyImage } from "./stickyImages"

export function setNoteLink(editor: Editor, href: string) {
  const chain = editor.chain().focus().extendMarkRange("link")
  if (!href) return chain.unsetLink().run()
  if (!/^https?:\/\/\S+$/i.test(href)) return false
  if (editor.state.selection.empty && !editor.isActive("link")) {
    return chain.insertContent({ type: "text", text: href, marks: [{ type: "link", attrs: { href } }] }).run()
  }
  return chain.setLink({ href }).run()
}

function moveItem(editor: Editor, direction: number, target?: number) {
  const { state, view } = editor
  const { $from } = state.selection
  let d = $from.depth
  while (d && !["listItem", "taskItem"].includes($from.node(d).type.name)) d--
  if (!d) return false
  const parent = $from.node(d - 1)
  const index = $from.index(d - 1)
  const dest = target ?? index + direction
  if (dest < 0 || dest >= parent.childCount || dest === index) return false
  const start = $from.before(d)
  const item = $from.node(d)
  const tr = state.tr.delete(start, start + item.nodeSize)
  let pos = $from.start(d - 1)
  for (let i = 0; i < dest; i++) pos += parent.child(i < index ? i : i + 1).nodeSize
  tr.insert(pos, item)
  view.dispatch(tr.setSelection(TextSelection.near(tr.doc.resolve(pos + $from.pos - start))).scrollIntoView())
  return true
}

type Props = {
  id: string
  value: string
  change: (text: string) => void
  report: (editor: Editor | null) => void
  link: () => void
  autoFocus: boolean
}

export function RichNote({ id, value, change, report, link, autoFocus }: Props) {
  const last = useRef(value)
  const drag = useRef<HTMLElement | null>(null)
  const editor: Editor | null = useEditor({
    extensions: [
      StarterKit.configure({ link: { openOnClick: false }, underline: false }),
      Markdown, TaskList, TaskItem.configure({ nested: true }),
      Image.extend({
        addNodeView() {
          return ({ node }) => {
            const dom = document.createElement("img")
            const src = String(node.attrs.src)
            dom.alt = node.attrs.alt || "图片"
            if (src.startsWith("sticky-asset://")) {
              const destroy = watchStickyImage(id, src.slice("sticky-asset://".length),
                url => { dom.src = url }, () => { dom.alt = "图片加载失败" })
              return { dom, destroy }
            } else if (/^https?:\/\//i.test(src)) dom.src = src
            return { dom }
          }
        },
      }),
    ],
    content: value, contentType: "markdown",
    onUpdate: ({ editor }) => {
      last.current = editor.getMarkdown()
      change(last.current)
    },
    onTransaction: ({ editor }) => report(editor),
    editorProps: {
      attributes: { "aria-label": "便签正文", role: "textbox", "aria-multiline": "true" },
      handleKeyDown(view, event): boolean {
        if (event.isComposing || !editor) return false
        if (event.altKey && ["ArrowUp", "ArrowDown"].includes(event.key)) {
          return moveItem(editor, event.key === "ArrowUp" ? -1 : 1)
        }
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
          link()
          return true
        }
        if (event.key === "Enter") view.dispatch(closeHistory(view.state.tr))
        if (event.key === "Backspace" && view.state.selection.empty && view.state.selection.$from.parentOffset === 0) {
          const type = editor.isActive("taskItem") ? "taskItem" : editor.isActive("listItem") ? "listItem" : ""
          if (type) return editor.commands.liftListItem(type)
        }
        if (event.key === " " && editor.isActive("bulletList") && /^\[[xX ]\]$/.test(view.state.selection.$from.parent.textContent)) {
          const { $from } = view.state.selection
          const checked = /x/i.test($from.parent.textContent)
          return editor.chain().deleteRange({ from: $from.start(), to: $from.end() }).toggleTaskList().updateAttributes("taskItem", { checked }).run()
        }
        if (event.key === "Enter" && !event.shiftKey && editor.isActive("taskItem") && view.state.selection.$from.parent.content.size) {
          return editor.commands.splitListItem("taskItem", { checked: false })
        }
        return false
      },
      handlePaste(_, event) {
        const data = event.clipboardData
        if (!editor || !data || data.files.length) return false
        const plain = data.getData("text/plain")
        if (plain.length > 50000) return false
        const lines = plain.split(/\r?\n/).filter(line => line.trim())
        const type = editor.isActive("taskItem") ? "taskItem" : editor.isActive("listItem") ? "listItem" : ""
        if (!type || lines.length < 2 || lines.length > 500 || data.getData("text/html").match(/<(ul|ol)\b/i)) return false
        const chain = editor.chain()
        lines.forEach((line, i) => {
          const match = line.match(/^\s*(?:[-+*]|\d+[.)])\s+(\[[ xX]\]\s+)?/)
          if (i) chain.splitListItem(type)
          if (type === "taskItem" && match?.[1]) chain.updateAttributes(type, { checked: /x/i.test(match[1]) })
          const text = line.slice(match?.[0].length ?? 0)
          if (text) chain.insertContent({ type: "text", text })
        })
        return chain.run()
      },
      handleClick(_, __, event) {
        const anchor = (event.target as Element).closest("a")
        if (!anchor || !/^https?:\/\//i.test(anchor.href)) return false
        event.preventDefault()
        void openExternalTarget(anchor.href).catch(() => window.open(anchor.href, "_blank", "noopener,noreferrer"))
        return true
      },
    },
  })
  useLayoutEffect(() => {
    // 编辑器可能晚于标题框加载。仅在没有其他焦点时定位到末尾，
    // 避免异步聚焦打断已经开始的输入或重置选区。
    if (!autoFocus || !editor || editor.isDestroyed || document.activeElement !== document.body) return
    const { state, view } = editor
    view.dispatch(state.tr.setSelection(TextSelection.atEnd(state.doc)).scrollIntoView())
    view.focus()
  }, [editor, autoFocus])
  useLayoutEffect(() => {
    report(editor)
    return () => report(null)
  }, [editor])
  useLayoutEffect(() => {
    if (!editor || value === last.current) return
    last.current = value
    editor.chain().setMeta("addToHistory", false).setContent(value, { contentType: "markdown", emitUpdate: false }).run()
  }, [editor, value])
  return <div className="tk-rich"
    onPointerDownCapture={e => {
      const li = (e.target as HTMLElement).closest<HTMLElement>('li[data-checked]')
      if (li && e.target === li && e.clientX < li.getBoundingClientRect().left + 2) {
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
        drag.current = li
      }
    }}
    onPointerCancel={() => { drag.current = null }}
    onPointerUpCapture={e => {
      const from = drag.current
      drag.current = null
      const to = document.elementFromPoint(e.clientX, e.clientY)?.closest("li")
      if (!editor || !from || !to || from.parentElement !== to.parentElement || from === to) return
      editor.commands.setTextSelection(editor.view.posAtDOM(from, 0) + 1)
      moveItem(editor, 0, Array.from(to.parentElement!.children).indexOf(to))
    }}>
    <EditorContent editor={editor} />
    {editor && <BubbleMenu editor={editor} className="tk-format-bubble">
      <button aria-label="选区加粗" onClick={() => editor.chain().focus().toggleBold().run()}><Bold size={16}/></button>
      <button aria-label="选区斜体" onClick={() => editor.chain().focus().toggleItalic().run()}><Italic size={16}/></button>
      <button aria-label="选区代码" onClick={() => editor.chain().focus().toggleCode().run()}><Code2 size={16}/></button>
      <button aria-label="选区链接" onClick={link}><Link size={16}/></button>
    </BubbleMenu>}
  </div>
}

export function NoteLink({ editor, close }: { editor: Editor, close: () => void }) {
  const [href, setHref] = useState(editor.getAttributes("link").href || "")
  return <form className="tk-note-find" onSubmit={event => {
    event.preventDefault()
    if (setNoteLink(editor, href.trim())) close()
  }}>
    <input autoFocus aria-label="链接地址" placeholder="https://" value={href} pattern="https?://.+" onChange={e => setHref(e.target.value)}
      onKeyDown={e => { if (e.key === "Escape") close() }}/>
    <button>{href ? "应用" : "移除链接"}</button><button type="button" onClick={close}>取消</button>
  </form>
}
