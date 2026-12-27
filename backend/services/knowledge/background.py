"""Durable single-consumer knowledge maintenance. Jobs are acknowledged after commit."""
from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path
from uuid import uuid4

from logger import logger
from schemas.knowledge import KnowledgeConfig
from services import storage
from services.knowledge import db, indexing, topics, vector_store
from services.knowledge.embeddings import embed_texts, embedding_config_ready
from services.knowledge.siyuan_sync import (
    build_siyuan_index_markdown, flatten_doc_nodes, title_from_siyuan_path,
)
from services.note.base import DocNode, NotebookInfo
from services.note.siyuan import SiYuanAdapter

INTERVAL = 900
maintenance_lock = asyncio.Lock()
_waiter: tuple[asyncio.AbstractEventLoop, asyncio.Event] | None = None


def wake() -> None:
    # 入队可能发生在同步路由线程，必须在事务提交后通知消费者。
    waiter = _waiter
    if waiter:
        loop, event = waiter
        try:
            loop.call_soon_threadsafe(event.set)
        except RuntimeError:
            if not loop.is_closed():
                raise


def initialize() -> None:
    db.init_db()


def progress(key: str) -> str:
    with db.connection() as conn:
        row = conn.execute("SELECT value FROM knowledge_progress WHERE key=?", (key,)).fetchone()
        return row[0] if row else ""


def record(key: str, value: str) -> None:
    with db.connection() as conn:
        conn.execute("INSERT OR REPLACE INTO knowledge_progress VALUES(?,?)", (key, value))


def put(kind: str, key: str, payload: dict, *, replace: bool = False) -> None:
    with db.connection() as conn:
        action = "REPLACE" if replace else "IGNORE"
        conn.execute(f"INSERT OR {action} INTO knowledge_jobs(id,kind,payload,revision) VALUES(?,?,?,?)",
                     (kind + ":" + key, kind, json.dumps(payload, ensure_ascii=False), uuid4().hex))
    wake()


def enqueue_saved(data: dict) -> None:
    key = data["entry_key"] or data["note_id"] or data["url"] or data["title"]
    put("saved", key, data, replace=True)


def scope() -> str:
    note = storage.get_note_adapter()
    if note and note.provider == "obsidian" and note.vault:
        return db.sha1_text("obsidian:" + str(Path(note.vault).resolve()))
    if note and note.provider == "siyuan" and note.defaultNotebook:
        return db.sha1_text(f"siyuan:{note.endpoint}:{note.defaultNotebook}")
    return ""


def allowed() -> bool:
    identity = scope()
    return bool(identity and identity == progress("approved"))


def request_sync(retry: bool = False) -> None:
    if retry:
        with db.connection() as conn:
            conn.execute("UPDATE knowledge_jobs SET due=0")
    for kind in ("scan", "notebook", "repair"):
        put(kind, "", {})


def status() -> dict:
    with db.connection() as conn:
        count, errors = conn.execute(
            "SELECT COUNT(*), COALESCE(SUM(attempts>0),0) FROM knowledge_jobs").fetchone()
        docs = conn.execute("SELECT COUNT(*) FROM documents").fetchone()[0]
    config = storage.get_knowledge_config()
    return dict(enabled=config.enabled, documents=docs, pending=count, errors=errors,
                semantic=embedding_config_ready(config.embedding), scope=scope(), approved=allowed())


def roots(config: KnowledgeConfig) -> list[Path]:
    paths = [Path(p).expanduser() for p in config.markdownPaths if p.strip()]
    note = storage.get_note_adapter()
    if allowed() and note and note.provider == "obsidian" and note.vault:
        paths.append(Path(note.vault).expanduser())
    return [p.absolute() for p in paths]


def safe_file(path: Path, root: Path, config: KnowledgeConfig) -> bool:
    return (path.suffix.lower() == ".md" and path.resolve().is_relative_to(root.resolve())
            and not path.is_symlink() and not indexing.should_skip(path, config.maxFileBytes))


def stamp(path: Path) -> str:
    info = path.stat()
    return f"{info.st_size}:{info.st_mtime_ns}"


def scan(config: KnowledgeConfig) -> None:
    missing = False
    with db.connection() as conn:
        seen = dict(conn.execute("SELECT key,value FROM knowledge_progress WHERE key LIKE 'file:%'"))
        indexed = {row[0] for row in conn.execute("SELECT path FROM documents WHERE source_type='markdown'")}
    for root in roots(config):
        if not root.exists():
            missing = True
            continue
        for path in ([root] if root.is_file() else root.rglob("*.md")):
            if not safe_file(path, root, config):
                continue
            key = str(path)
            if key not in indexed or seen.get("file:" + key) != stamp(path):
                put("file", key, {"path": key})
        # Only forget files previously tracked here. A disconnected root is never a deletion.
        if root.is_dir():
            for key in indexed:
                path = Path(key)
                if "file:" + key not in seen or not path.is_relative_to(root) or path.exists():
                    continue
                if not path.parent.is_dir() or not root.is_dir():
                    continue
                doc_id = db.make_document_id("markdown", key)
                vector_store.delete_documents([doc_id])
                db.delete_documents([doc_id])
                record("file:" + key, "")
                put("topics", "", {})
    if missing:
        raise FileNotFoundError("已配置的笔记目录不可用")


async def notebook() -> None:
    note = storage.get_note_adapter()
    if not allowed() or not note or note.provider != "siyuan":
        return
    identity = scope()
    adapter = SiYuanAdapter(note)
    book = next((b for b in await adapter.list_notebooks() if b.id == note.defaultNotebook), None)
    if not book:
        raise ValueError("思源笔记本不可用")
    docs = flatten_doc_nodes(await adapter.list_docs(book.id))
    with db.connection() as conn:
        seen = dict(conn.execute("SELECT key,value FROM knowledge_progress WHERE key LIKE 'siyuan:%'"))
        indexed = {r[0] for r in conn.execute("SELECT note_id FROM documents WHERE source_type='siyuan'")}
    for doc in docs:
        signature = db.sha1_text(json.dumps([identity, book.name, doc.path, doc.name, doc.modified]))
        if doc.modified and doc.id in indexed and seen.get("siyuan:" + doc.id) == signature:
            continue
        put("siyuan", doc.id, {"scope": identity, "book": book.model_dump(), "stamp": signature,
                               "doc": doc.model_dump(exclude={"children"})})


def model_id(config: KnowledgeConfig) -> str:
    return db.sha1_text(config.embedding.baseURL + "\n" + config.embedding.model)


def repair(config: KnowledgeConfig) -> None:
    db.repair_fts_index()
    if not embedding_config_ready(config.embedding):
        return
    model = model_id(config)
    previous = progress("model")
    ready = vector_store.chunk_ids()
    with db.connection() as conn:
        rows = conn.execute("""SELECT c.document_id,c.id,c.embedding_status,d.embedding_status
                               FROM chunks c JOIN documents d ON c.document_id=d.id""").fetchall()
    pending = {doc for doc, chunk, state, doc_state in rows
               if (previous and previous != model) or state != "ready" or doc_state != "ready" or chunk not in ready}
    with db.connection() as conn:
        conn.executemany("INSERT OR IGNORE INTO knowledge_jobs(id,kind,payload,revision) VALUES(?,'vector',?,?)",
                         (("vector:" + doc, json.dumps({"id": doc}), uuid4().hex) for doc in pending))
    record("model", model)


async def vector(data: dict, config: KnowledgeConfig, revision: str) -> None:
    doc = data["id"]
    if not embedding_config_ready(config.embedding):
        return
    with db.connection() as conn:
        row = conn.execute("SELECT content_hash FROM documents WHERE id=?", (doc,)).fetchone()
        ids = [r[0] for r in conn.execute("SELECT id FROM chunks WHERE document_id=? ORDER BY chunk_index", (doc,))]
        chunks = db.load_chunks(conn, ids)
    if not chunks or not row:
        return
    fingerprint = db.sha1_text(model_id(config) + row[0] + "".join(ids))
    vectors = data.get("vectors", []) if data.get("fingerprint") == fingerprint else []
    for start in range(len(vectors), len(chunks), 16):
        current = storage.get_knowledge_config()
        if not current.enabled or current.embedding != config.embedding:
            raise RuntimeError("模型设置已更改")
        batch = chunks[start:start + 16]
        result = await asyncio.wait_for(embed_texts(config.embedding, [c.content for c in batch]), 90)
        if len(result) != len(batch) or any(not values for values in result):
            raise ValueError("向量结果不完整")
        vectors.extend(result)
        if len(vectors) < len(chunks):
            checkpoint = dict(id=doc, fingerprint=fingerprint, vectors=vectors)
            with db.connection() as conn:
                conn.execute("UPDATE knowledge_jobs SET payload=? WHERE id=? AND revision=?",
                             (json.dumps(checkpoint), "vector:" + doc, revision))
    current = storage.get_knowledge_config()
    if not current.enabled or current.embedding != config.embedding:
        raise RuntimeError("模型设置已更改")
    latest = db.get_document_index_status(doc)
    if latest and latest.content_hash == row[0]:
        await asyncio.to_thread(vector_store.replace_document, chunks, vectors)
        db.mark_embedding_status(ids, "ready")
        if latest.last_error.startswith("embedding") or latest.last_error.startswith("LanceDB"):
            db.clear_document_error(doc)


async def index(data: dict, config: KnowledgeConfig) -> None:
    # Commit local search first. Remote failures never block subsequent local notes.
    result, _, error = await asyncio.to_thread(indexing.index_local, **data)
    if result.indexed:
        put("topics", "", {})
    if result.chunk_count and (result.indexed or result.embedding_status != "ready"):
        if embedding_config_ready(config.embedding):
            put("vector", result.document_id, {"id": result.document_id}, replace=True)
    if error:
        raise RuntimeError("本地索引更新失败")


async def execute(kind: str, data: dict, config: KnowledgeConfig, revision: str) -> None:
    if kind == "scan":
        await asyncio.to_thread(scan, config)
    elif kind == "notebook":
        await notebook()
    elif kind == "repair":
        await asyncio.to_thread(repair, config)
    elif kind == "topics":
        await asyncio.to_thread(topics.rebuild_topics)
    elif kind == "vector":
        await vector(data, config, revision)
    elif kind == "saved":
        await index(data, config)
    elif kind == "file":
        path = Path(data["path"])
        if not path.exists() or not any(safe_file(path, root, config) for root in roots(config)):
            return
        before = stamp(path)
        content = await asyncio.to_thread(path.read_text, encoding="utf-8-sig")
        if before != stamp(path):
            raise RuntimeError("文件正在编辑")
        await index(dict(source_type="markdown", path=str(path), content=content,
                         title=indexing.guess_title(path.stem, content)), config)
        record("file:" + str(path), before)
    elif kind == "siyuan":
        note = storage.get_note_adapter()
        if not note or not allowed() or scope() != data["scope"]:
            return
        book, doc = NotebookInfo(**data["book"]), DocNode(**data["doc"])
        path, content = await SiYuanAdapter(note).export_markdown(doc.id)
        if content.strip() and allowed() and scope() == data["scope"]:
            await index(dict(source_type="siyuan", path=f"siyuan://blocks/{doc.id}", note_id=doc.id,
                             title=title_from_siyuan_path(path, doc.name),
                             content=build_siyuan_index_markdown(book, doc, path, content)), config)
            record("siyuan:" + doc.id, data["stamp"])
    else:
        raise ValueError("未知索引任务")


async def step() -> bool:
    async with maintenance_lock:
        config = storage.get_knowledge_config()
        if not config.enabled:
            return False
        with db.connection() as conn:
            job = conn.execute("""SELECT * FROM knowledge_jobs WHERE due<=?
                ORDER BY CASE kind WHEN 'saved' THEN 0 WHEN 'topics' THEN 3 WHEN 'vector' THEN 2 ELSE 1 END,
                rowid LIMIT 1""", (time.time(),)).fetchone()
        if not job:
            return False
        identity = (job["id"], job["revision"])
        try:
            await execute(job["kind"], json.loads(job["payload"]), config, job["revision"])
        except Exception as exc:
            logger.warning(f"后台笔记任务稍后重试 {job['kind']} {type(exc).__name__}")
            delay = min(3600, 30 * 2 ** min(job["attempts"], 7))
            with db.connection() as conn:
                conn.execute("""UPDATE knowledge_jobs SET attempts=attempts+1,due=?
                                WHERE id=? AND revision=?""", (time.time() + delay, *identity))
                if job["kind"] == "vector":
                    conn.execute("UPDATE knowledge_jobs SET due=MAX(due,?) WHERE kind='vector'",
                                 (time.time() + 15,))
        else:
            with db.connection() as conn:
                conn.execute("DELETE FROM knowledge_jobs WHERE id=? AND revision=?", identity)
        return True


async def worker() -> None:
    global _waiter
    event = asyncio.Event()
    _waiter = (asyncio.get_running_loop(), event)
    try:
        await _consume(event)
    finally:
        _waiter = None


async def _consume(event: asyncio.Event) -> None:
    due = 0.0
    previous = None
    while True:
        try:
            event.clear()
            config = storage.get_knowledge_config()
            signature = (config, scope() if config.enabled else "")
            if config.enabled and (previous != signature or time.monotonic() >= due):
                await asyncio.to_thread(request_sync)
                due = time.monotonic() + INTERVAL
            previous = signature
            if config.enabled and await step():
                await asyncio.sleep(0.25)
            else:
                # 定时兜底处理到期重试和其他进程的写入。
                try:
                    await asyncio.wait_for(event.wait(), timeout=15 if config.enabled else 60)
                except TimeoutError:
                    pass
        except Exception as exc:
            logger.warning(f"后台笔记维护暂缓 {type(exc).__name__}")
            await asyncio.sleep(15)
