const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const { test } = require("node:test")
const ts = require("typescript")

function compile(name) {
  const source = fs.readFileSync(path.join(__dirname, "../src/services/" + name + ".ts"), "utf8")
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText
  const execute = new Function("exports", "require", "chrome", "navigator", "crypto", code)
  return (imports = {}, chrome, navigator, crypto) => {
    const service = {}
    execute(service, key => imports[key], chrome, navigator, crypto)
    return service
  }
}

const planner = compile("bookmarkPlan")({ "./bookmarkCategory": compile("bookmarkCategory")() })
const organizer = compile("bookmarkOrganizer")
const folder = (id, title, children = []) => ({ id, title, children })
const link = (id, host = "github.com") => ({ id, title: id, url: "https://" + host + "/" + id })
const managed = node => ({ ...node, unmodifiable: "managed" })
const ids = items => items.map(item => item.id)

// 每次读取都返回快照，确保预览不会跟着模拟的浏览器数据自动改变。
function browser(children) {
  const root = folder("0", "", [folder("bar", "收藏夹栏", [folder("src", "资源", children)])])
  const nodes = new Map()
  function index(node, parentId) {
    node.parentId = parentId
    nodes.set(node.id, node)
    node.children?.forEach(child => index(child, node.id))
  }
  index(root)
  function get(id) {
    if (!nodes.has(id)) throw Error("书签不存在")
    return nodes.get(id)
  }
  const data = {}
  const session = {
    get: async key => ({ [key]: structuredClone(data[key]) }),
    set: async update => { Object.assign(data, structuredClone(update)) },
    remove: async key => { delete data[key] }
  }
  let sequence = 0
  const fail = new Set()
  const shallow = ({ children, ...node }) => structuredClone(node)
  const bookmarks = {
    getTree: async () => [structuredClone(root)],
    getSubTree: async id => [structuredClone(get(id))],
    getChildren: async id => get(id).children.map(shallow),
    get: async keys => [].concat(keys).map(id => shallow(get(id))),
    async create({ parentId, title, url }) {
      const id = String(++sequence)
      const node = url ? { id, title, url } : folder(id, title)
      index(node, parentId)
      get(parentId).children.push(node)
      return structuredClone(node)
    },
    async move(id, { parentId, index }) {
      if (fail.has(id)) throw Error("移动失败")
      const node = get(id)
      const target = get(parentId).children
      const source = get(node.parentId).children
      source.splice(source.indexOf(node), 1)
      target.splice(index ?? target.length, 0, node)
      node.parentId = parentId
      return structuredClone(node)
    },
    async remove(id) {
      const node = get(id)
      if (node.children?.length) throw Error("非空目录")
      const parent = get(node.parentId).children
      parent.splice(parent.indexOf(node), 1)
      nodes.delete(id)
    }
  }
  const locks = { request: async (name, options, run) => run({ name }) }
  const service = organizer({ "./bookmarkPlan": planner },
    { bookmarks, storage: { session } }, { locks },
    { randomUUID: () => "token-" + ++sequence, subtle: require("node:crypto").webcrypto.subtle })
  const plan = () => planner.planBookmarks(structuredClone(get("src")))
  const organize = (...selected) => service.organizeBookmarks(plan(), new Set(selected))
  const order = (id = "src") => ids(get(id).children)
  return { ...service, bookmarks, locks, session, fail, get, plan, organize, order }
}

test("优先选择资源目录，沿用已有站点和分类文件夹，只整理当前层", async () => {
  const b = browser([
    folder("projects", "项目", [link("old"), folder("deep", "子目录", [link("inside", "other.test")])]),
    folder("ai", " ai "), managed(folder("policy", "受管")), link("repo", "www.github.com"),
    link("model", "huggingface.co"), link("unknown", "other.test")
  ])
  await b.bookmarks.create({ parentId: "bar", title: "其他", url: "https://example.org/" })
  const folders = planner.bookmarkFolders(await b.bookmarks.getTree())
  assert.deepEqual(folders.map(f => f.node.id), ["bar", "src", "projects", "deep", "ai"])
  const selected = planner.defaultBookmarkFolder(folders)
  assert.equal(selected.path, "收藏夹栏 / 资源")
  assert.equal(selected.count, 3)
  const { groups, kept } = b.plan()
  assert.deepEqual(groups.map(g => [g.folderId, ids(g.items)]), [["projects", ["repo"]], ["ai", ["model"]]])
  assert.deepEqual(ids(kept), ["unknown"])
})

test("同站跨目录、重名目录、重复网址、受管及非网页书签均保留原位", () => {
  const b = browser([
    folder("one", "项目", [link("first"), link("site", "gitlab.com")]), folder("two", "资料", [link("second")]),
    folder("a", "AI"), folder("b", " ai "), managed(folder("shop", "购物")),
    link("repo"), link("model", "chatgpt.com"), link("item", "jd.com"),
    { ...link("site", "gitlab.com"), id: "dup" }, link("game", "steamdb.info"), { ...link("game", "steamdb.info"), id: "again" },
    managed(link("fixed", "figma.com")), { ...link("special"), url: "edge://favorites" },
    { ...link("private"), url: "https://user:pass@github.com" }
  ])
  const { groups, kept } = b.plan()
  assert.deepEqual(groups, [])
  assert.deepEqual(ids(kept).sort(), ["again", "dup", "fixed", "game", "item", "model", "private", "repo", "special"])
})

test("普通站点三条才建议聚类，已在对应分类的不再嵌套", () => {
  const b = browser([
    link("a", "www.one.test"), link("b", "one.test"), link("c", "one.test"),
    link("d", "two.test"), link("e", "two.test"), link("repo")
  ])
  b.get("src").title = "开发"
  const { groups, kept } = b.plan()
  assert.deepEqual(groups.map(g => [g.name, ids(g.items)]), [["one.test", ["a", "b", "c"]]])
  assert.deepEqual(ids(kept), ["d", "e", "repo"])
})

test("只移动预览中勾选的书签，撤销后恢复跨分类和未选书签的顺序", async () => {
  const b = browser([link("a"), link("b", "chatgpt.com"), folder("dev", "开发"), link("c"), link("d")])
  const before = b.order()
  assert.deepEqual(await b.organize("a", "b", "d", "dev"), { moved: 3, skipped: 0 })
  assert.deepEqual(b.order("dev"), ["a", "d"])
  assert.deepEqual(b.order(), ["dev", "c", b.get("b").parentId])
  const undo = await b.lastBookmarkUndo()
  await assert.rejects(b.undoBookmarks("过期"), /撤销记录/)
  assert.deepEqual(await b.undoBookmarks(undo.token), { moved: 3, skipped: 0 })
  assert.deepEqual(b.order(), before)
  assert.deepEqual(b.order("dev"), [])
  assert.equal(await b.lastBookmarkUndo(), undefined)
})

test("预览后链接变化、目录受管或另一个页面持锁时不做任何写入", async () => {
  const b = browser([link("a")])
  const plan = b.plan()
  b.get("a").url += "?changed"
  await assert.rejects(b.organizeBookmarks(plan, new Set(["a"])), /收藏夹已变化/)
  b.get("src").unmodifiable = "managed"
  await assert.rejects(b.organize("a"), /收藏夹已变化/)
  b.locks.request = async (name, options, run) => run(null)
  await assert.rejects(b.organize("a"), /另一个页面/)
  assert.deepEqual(b.order(), ["a"])
  assert.equal(await b.lastBookmarkUndo(), undefined)
})

test("无法保存撤销记录时不移动书签，清理本次新建的空目录", async () => {
  const b = browser([link("a"), link("b", "chatgpt.com"), folder("old", "已有")])
  b.session.set = async () => { throw Error("存储失败") }
  await assert.rejects(b.organize("a", "b"), /未移动书签/)
  assert.deepEqual(b.order(), ["a", "b", "old"])
  assert.equal(await b.lastBookmarkUndo(), undefined)
})

test("预览通过后若用户又修改了链接，执行时再次检查并跳过", async () => {
  const b = browser([link("a"), link("b")])
  const write = b.session.set
  b.session.set = async update => {
    await write(update)
    b.get("a").url = "https://example.org/edited"
  }
  assert.deepEqual(await b.organize("a", "b"), { moved: 1, skipped: 1 })
  assert.equal(b.get("a").parentId, "src")
  assert.deepEqual(ids((await b.lastBookmarkUndo()).moves), ["b"])
})

test("部分移动失败可撤销成功部分，之后全部失败仍保留上次撤销", async () => {
  const b = browser([link("a"), link("b", "chatgpt.com"), link("c")])
  b.fail.add("b")
  assert.deepEqual(await b.organize("a", "b", "c"), { moved: 2, skipped: 1 })
  const undo = await b.lastBookmarkUndo()
  assert.deepEqual(ids(undo.moves), ["a", "c"])
  assert.deepEqual(b.order(), ["b", b.get("a").parentId])
  assert.deepEqual(await b.organize("b"), { moved: 0, skipped: 1 })
  assert.deepEqual(await b.lastBookmarkUndo(), undo)
  await b.undoBookmarks(undo.token)
  assert.deepEqual(b.order(), ["a", "b", "c"])
})

test("撤销保留用户新加的链接、非空目录和已手动移走的书签", async () => {
  const b = browser([link("a"), link("b"), folder("custom", "资料")])
  await b.organize("a", "b")
  const parentId = b.get("a").parentId
  const fresh = await b.bookmarks.create({ parentId, title: "新收藏", url: "https://example.org/" })
  await b.bookmarks.move("b", { parentId: "custom" })
  assert.deepEqual(await b.undoBookmarks((await b.lastBookmarkUndo()).token), { moved: 1, skipped: 1 })
  assert.deepEqual(b.order("custom"), ["b"])
  assert.deepEqual(b.order(parentId), [fresh.id])
  assert.deepEqual(b.order(), ["a", "custom", parentId])
})

test("撤销时第一条失败，重新撤销后仍能恢复原始顺序", async () => {
  const b = browser([link("a"), link("b"), link("c")])
  await b.organize("a", "b")
  b.fail.add("a")
  await b.undoBookmarks((await b.lastBookmarkUndo()).token)
  b.fail.clear()
  await b.undoBookmarks((await b.lastBookmarkUndo()).token)
  assert.deepEqual(b.order(), ["a", "b", "c"])
})

test("手动删除书签后，撤销失败项可重试且不会被已删除的书签占位", async () => {
  const b = browser([link("a"), link("b"), link("c")])
  await b.organize("a", "b")
  await b.bookmarks.remove("a")
  b.fail.add("b")
  await b.undoBookmarks((await b.lastBookmarkUndo()).token)
  const retry = await b.lastBookmarkUndo()
  assert.deepEqual(ids(retry.moves), ["b"])
  b.fail.clear()
  await b.undoBookmarks(retry.token)
  assert.deepEqual(b.order(), ["b", "c"])
  assert.equal(await b.lastBookmarkUndo(), undefined)
})

test("整理后编辑标题或网址的书签不撤回，也不占用其他书签的原始位置", async () => {
  for (const field of ["title", "url"]) {
    const b = browser([link("a"), link("b"), link("c")])
    await b.organize("a", "b")
    const target = b.get("a").parentId
    b.get("a")[field] += "/我的修改"
    const undo = await b.lastBookmarkUndo()
    assert.deepEqual(await b.undoBookmarks(undo.token), { moved: 1, skipped: 1 })
    assert.deepEqual(b.order(target), ["a"])
    assert.deepEqual(b.order(), ["b", "c", target])
  }
})

test("重命名、移动或接管分类文件夹后，撤销保留其中的书签", async () => {
  for (const change of [
    (b, id) => { b.get(id).title = "手工整理" },
    (b, id) => { b.get(id).unmodifiable = "managed" },
    (b, id) => b.bookmarks.move(id, { parentId: "bar" }),
  ]) {
    const b = browser([link("a"), link("b", "chatgpt.com")])
    await b.organize("a", "b")
    const target = b.get("a").parentId
    await change(b, target)
    assert.deepEqual(await b.undoBookmarks((await b.lastBookmarkUndo()).token), { moved: 1, skipped: 1 })
    assert.deepEqual(b.order(target), ["a"])
  }
})

test("原文件夹被移动或重命名后不静默撤回，保留记录供核对", async () => {
  for (const change of [
    b => { b.get("src").title = "临时目录" },
    b => b.bookmarks.move("src", { parentId: "0" }),
  ]) {
    const b = browser([link("a")])
    await b.organize("a")
    const undo = await b.lastBookmarkUndo()
    const target = b.get("a").parentId
    await change(b)
    await assert.rejects(b.undoBookmarks(undo.token), /收藏夹已变化/)
    assert.deepEqual(await b.lastBookmarkUndo(), undo)
    assert.deepEqual(b.order(target), ["a"])
  }
})

test("整理页中断后只撤销已开始的移动，同一分类中后来手动移入的书签不受影响", async () => {
  const b = browser([link("a"), link("b"), link("c")])
  const move = b.bookmarks.move
  let first
  const interrupted = new Promise(resolve => { first = resolve })
  b.bookmarks.move = async (...args) => {
    await move(...args)
    first()
    // 模拟已完成浏览器写入，但原整理页面已经关闭，收不到回调。
    return new Promise(() => {})
  }
  void b.organize("a", "b")
  await interrupted
  b.bookmarks.move = move
  const parentId = b.get("a").parentId
  await move("b", { parentId })
  const undo = await b.lastBookmarkUndo()
  assert.deepEqual(ids(undo.moves), ["a"])
  assert.deepEqual(await b.undoBookmarks(undo.token), { moved: 1, skipped: 0 })
  assert.deepEqual(b.order(parentId), ["b"])
  assert.deepEqual(b.order(), ["a", "c", parentId])
})

test("撤销执行期间用户编辑后续书签，逐条检查并保留新内容", async () => {
  const b = browser([link("a"), link("b")])
  await b.organize("a", "b")
  const target = b.get("b").parentId
  const move = b.bookmarks.move
  b.bookmarks.move = async (...args) => {
    const moved = await move(...args)
    b.get("b").url += "?updated"
    return moved
  }
  assert.deepEqual(await b.undoBookmarks((await b.lastBookmarkUndo()).token), { moved: 1, skipped: 1 })
  assert.deepEqual(b.order(target), ["b"])
})

test("写入移动进度期间又编辑书签时，使用最新信息核对，不移动已修改项", async () => {
  const b = browser([link("a"), link("b")])
  const write = b.session.set
  b.session.set = async update => {
    await write(update)
    if (update["tk.bookmarks.progress"]?.attempted === 1) b.get("a").url += "?用户编辑"
  }
  assert.deepEqual(await b.organize("a", "b"), { moved: 1, skipped: 1 })
  assert.equal(b.get("a").parentId, "src")
  assert.deepEqual(ids((await b.lastBookmarkUndo()).moves), ["b"])
})

test("进度写入失败时不移动对应书签，已移动部分仍可安全撤销", async () => {
  const b = browser([link("a"), link("b")])
  const write = b.session.set
  b.session.set = async update => {
    if (update["tk.bookmarks.progress"]?.attempted === 2) throw Error("进度保存失败")
    await write(update)
  }
  assert.deepEqual(await b.organize("a", "b"), { moved: 1, skipped: 1 })
  assert.equal(b.get("b").parentId, "src")
  const undo = await b.lastBookmarkUndo()
  assert.deepEqual(ids(undo.moves), ["a"])
  assert.deepEqual(await b.undoBookmarks(undo.token), { moved: 1, skipped: 0 })
  assert.deepEqual(b.order(), ["a", "b"])
})

test("撤销记录不额外存储原始书签标题或网址", async () => {
  const b = browser([{ ...link("a"), title: "个人项目文档", url: "https://github.com/me?private=abc" }])
  await b.organize("a")
  const undo = await b.lastBookmarkUndo()
  assert.ok(undo)
  assert.doesNotMatch(JSON.stringify(undo), /个人项目文档|github\.com|private=abc/)
})

test("整理和撤销不读取无关的深层书签，撤销也不枚举无关分类", async () => {
  const b = browser([link("a"), folder("other", "资料", [
    folder("deep", "旧资料", Array.from({length: 5000}, (_, i) => link("link-" + i, "example.org")))
  ])])
  let deepReads = 0
  const reads = []
  const tree = b.bookmarks.getSubTree
  const children = b.bookmarks.getChildren
  b.bookmarks.getSubTree = async id => { deepReads++; return tree(id) }
  b.bookmarks.getChildren = async id => { reads.push(id); return children(id) }
  await b.organize("a")
  assert.equal(deepReads, 0)
  assert.ok(!reads.includes("deep"))
  reads.length = 0
  await b.undoBookmarks((await b.lastBookmarkUndo()).token)
  assert.equal(deepReads, 0)
  assert.ok(!reads.includes("other") && !reads.includes("deep"))
  assert.deepEqual(b.order(), ["a", "other"])
})

test("受管书签已包含相同网址时，不把另一份移动到新分类", () => {
  for (const prior of [managed({ ...link("a"), id: "managed" }),
    folder("existing", "已有", [managed({ ...link("a"), id: "managed" })])]) {
    const b = browser([link("a"), prior])
    assert.deepEqual(b.plan().groups, [])
  }
})

test("大量连续失败时进度写入保持小体积，已移动部分仍可恢复", async () => {
  const links = Array.from({length: 500}, (_, index) => link("repo-" + index))
  const selected = ids(links)
  const b = browser(links)
  for (const id of selected.slice(0, -1)) b.fail.add(id)
  const write = b.session.set
  let bytes = 0
  b.session.set = async update => {
    const progress = update["tk.bookmarks.progress"]
    if (progress) bytes += Buffer.byteLength(JSON.stringify(progress))
    await write(update)
  }
  assert.deepEqual(await b.organize(...selected), { moved: 1, skipped: 499 })
  assert.ok(bytes < 128 * selected.length, "进度写入共 " + bytes + " 字节")
  const undo = await b.lastBookmarkUndo()
  assert.deepEqual(ids(undo.moves), ["repo-499"])
  await b.undoBookmarks(undo.token)
  assert.deepEqual(b.order(), selected)
})
