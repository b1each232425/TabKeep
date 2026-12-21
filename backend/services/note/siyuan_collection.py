"""思源提供文档路径、内容线索和写入接口，归档决策由公共推荐器完成。"""
import asyncio
import hashlib
import sqlite3
from collections import Counter
from contextlib import closing
from datetime import date
from typing import TYPE_CHECKING
from uuid import uuid4

from schemas.collection import CollectionSettings
from logger import logger
from services import storage
from services.note.base import DocNode, NotebookInfo, SaveRequest, SaveResult
from services.note.collection import NoteEvidence, canonical, preferences, recommend_notes, terms
from services.note.formatting import markdown_note

if TYPE_CHECKING:
    from services.note.siyuan import SiYuanAdapter

_save_lock = asyncio.Lock()


def _records() -> sqlite3.Connection:
    storage.DATA_DIR.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(storage.DATA_DIR / "siyuan-collection.sqlite3")
    db.execute("""CREATE TABLE IF NOT EXISTS saves (
        source TEXT, doc TEXT, fingerprint TEXT, learned INTEGER, PRIMARY KEY(source,doc))""")
    return db


def _flatten(nodes: list[DocNode], parent: str = "") -> list[dict]:
    rows = []
    for node in nodes:
        path = parent + "/" + node.name
        rows.append(dict(id=node.id, hpath=path))
        rows.extend(_flatten(node.children, path))
    return rows


async def _documents(adapter: "SiYuanAdapter", book: str, excerpts: bool) -> list[dict]:
    from services.note.siyuan import _sql_escape

    # 分页读取，避免思源单次查询的条数限制截断目录。只在需要比较正文时取片段。
    sample = (", (SELECT substr(b.content,1,1200) FROM blocks b WHERE b.root_id=d.id "
              "AND b.type='p' AND length(b.content)>12 ORDER BY b.sort LIMIT 1) AS sample" if excerpts else "")
    result = []
    cursor = ""
    try:
        while True:
            rows = await adapter._query_sql(
                f"SELECT d.id,d.hpath{sample} FROM blocks d WHERE d.type='d' "
                f"AND d.box='{_sql_escape(book)}' AND d.id>'{_sql_escape(cursor)}' ORDER BY d.id LIMIT 128")
            if not rows:
                return result
            last = str(rows[-1].get("id") or "")
            if last <= cursor:
                raise RuntimeError("思源目录分页异常")
            result.extend(rows)
            cursor = last
    except RuntimeError:
        return _flatten(await adapter._list_docs_by_path(book, "/", set()))


class SiyuanCatalog:
    def __init__(self, adapter: "SiYuanAdapter", books: list[NotebookInfo]) -> None:
        self.source = hashlib.sha256(adapter.endpoint.encode()).hexdigest()
        counts = Counter(b.name for b in books)
        self.roots = {(b.name if counts[b.name] == 1 else f"{b.name} ({b.id})"): b.id for b in books}
        if not self.roots or any("/" in name or not name for name in self.roots):
            raise ValueError("请检查思源笔记本是否已打开，名称中不能含有斜杠")
        self.default = next((name for name, bid in self.roots.items() if bid == adapter.config.defaultNotebook), "")
        if not self.default and len(books) == 1:
            self.default = next(iter(self.roots))
        self.docs: dict[str, str] = {}
        self.notes: list[NoteEvidence] = []
        self.ambiguous: set[str] = set()
        self.saved: dict[str, str] = {}

    @property
    def choices(self) -> list[str]:
        return sorted([*self.roots, *self.docs])

    def validate(self, settings: CollectionSettings) -> None:
        for _, path in preferences(settings, self.choices):
            if path.split("/")[0] not in self.roots:
                raise ValueError("整理偏好的路径应从已有笔记本开始，例如 技术学习/人工智能/RAG")
            if any(path == p or path.startswith(p+"/") for p in self.ambiguous):
                raise ValueError("思源存在同名文档，请先重命名再归档")

    def preview(self, settings: CollectionSettings, title: str, url: str, content: str) -> dict:
        self.validate(settings)
        info = recommend_notes(settings, title, url, content, self.choices, self.notes)
        if not info["folder"]:
            info["folder"] = self.default
            if not self.default:
                info["reason"] = "没有明确匹配，请选择笔记本或父文档"
        info["links"] = [link for link in info["links"] if link != info["folder"]]
        return dict(info, folders=self.choices, roots=self.roots)


async def catalog(adapter: "SiYuanAdapter", settings: CollectionSettings | None = None) -> SiyuanCatalog:
    result = SiyuanCatalog(adapter, await adapter.list_notebooks())
    learned = set()
    if settings and (settings.learn or settings.dedupe) and (storage.DATA_DIR / "siyuan-collection.sqlite3").is_file():
        with closing(_records()) as db:
            for doc, key, choice in db.execute("SELECT doc,fingerprint,learned FROM saves WHERE source=?", (result.source,)):
                if choice:
                    learned.add(doc)
                if key:
                    result.saved[doc] = key
    samples = bool(settings and (settings.learn or settings.similar or settings.related))
    for name, book in result.roots.items():
        rows = await _documents(adapter, book, samples)
        counts = Counter(row.get("hpath") for row in rows)
        duplicates = {name+p for p, count in counts.items() if p and count > 1}
        result.ambiguous.update(duplicates)
        for row in rows:
            path = str(row.get("hpath") or "")
            doc = str(row.get("id") or "")
            if not doc or not path.startswith("/") or any(p in {"", ".", ".."} for p in path[1:].split("/")):
                continue
            full = name + path
            if any(full == p or full.startswith(p+"/") for p in duplicates):
                continue
            result.docs[full] = doc
            if samples:
                result.notes.append(NoteEvidence(full, terms(row.get("sample") or ""), doc in learned))
    return result


async def organize(adapter: "SiYuanAdapter", req: SaveRequest, settings: CollectionSettings) -> SaveResult:
    from services.note.siyuan import _safe_name

    async with _save_lock:
        index = await catalog(adapter, settings)
        info = index.preview(settings, req.title, req.url, req.content or "")
        target = info["folder"] if req.collection_folder is None else req.collection_folder
        if not target:
            target = next((k for k, v in index.roots.items() if v == req.notebook_id), "")
        allowed = set(index.choices) | {dest for _, dest in preferences(settings, index.choices)}
        if target not in allowed:
            return SaveResult(ok=False, error="请选择有效的思源笔记本或父文档")
        root, _, parent = target.partition("/")
        book = index.roots[root]
        if req.collection_folder is not None and req.notebook_id and req.notebook_id != book:
            return SaveResult(ok=False, error="目标笔记本已变化，请重新选择")
        key = hashlib.sha256("\n".join([req.mode, canonical(req.url), (req.content or "").strip()]).encode()).hexdigest()
        if settings.dedupe:
            for doc in index.docs.values():
                if index.saved.get(doc) == key:
                    return SaveResult(ok=True, duplicate=True, note_id=doc)
        md = markdown_note(req.title, req.url, req.content, req.mode, include_frontmatter=False)
        if info["tags"]:
            md += "\n\n" + " ".join(f"#{tag}#" for tag in info["tags"])
        info["links"] = [link for link in info["links"] if link != target]
        if info["links"]:
            md += "\n\n## 相关笔记\n\n" + "\n".join(
                f"- [{path}](siyuan://blocks/{index.docs[path]})" for path in info["links"])
        title = f"{_safe_name(req.title)[:50]}-{date.today().isoformat()}"
        if target+"/"+title in index.docs or target+"/"+title in index.ambiguous:
            title += "-" + uuid4().hex[:8]
        path = "/" + (parent + "/" if parent else "") + title
        data = await adapter._post("/api/filetree/createDocWithMd", {"notebook": book, "path": path, "markdown": md})
        doc = data.get("data")
        if data.get("code") != 0 or not isinstance(doc, str) or not doc:
            raise RuntimeError("思源未确认新建文档，请检查笔记本后再试")
        learned = settings.learn and req.manual_folder and req.collection_folder is not None and target != info["folder"]
        if learned or settings.dedupe:
            try:
                with closing(_records()) as db, db:
                    db.execute("INSERT OR REPLACE INTO saves VALUES(?,?,?,?)",
                               (index.source, doc, key if settings.dedupe else "", learned))
            except (OSError, sqlite3.Error) as exc:
                # 远端已写入，避免本地记录失败导致用户重新提交。
                logger.warning(f"思源归档已保存，去重与学习记录未更新：{type(exc).__name__}")
        return SaveResult(ok=True, note_id=doc)
