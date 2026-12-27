from __future__ import annotations

import hashlib
import json
import sqlite3
import uuid
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Iterable

from schemas.knowledge import (
    KnowledgeCitation,
    KnowledgeEvalCase,
    KnowledgeEvalCaseRequest,
    KnowledgeEvalRelevantTarget,
    KnowledgeEvalRunRecord,
    KnowledgeEvalRunRequest,
    KnowledgeEvalRunResponse,
    KnowledgeEvalRunSummary,
    KnowledgeMessage,
    KnowledgeSession,
    KnowledgeStats,
    KnowledgeSyncAllResponse,
)
from services import storage
from services.knowledge.chunking import split_paragraphs, chunk_text
from services.knowledge.cjk import build_fts_query, segment_for_fts

DB_PATH = storage.DATA_DIR / "knowledge.db"
EVAL_CASE_TYPES = {"keyword", "natural", "challenge", "negative"}
DEFAULT_EVAL_DATASET = "tabkeep-mysql-notes-v2"
SYNC_LOG_VISIBLE_LIMIT = 20
SYNC_LOG_RETENTION_LIMIT = 100
EVAL_RUN_VISIBLE_LIMIT = 20
EVAL_RUN_RETENTION_LIMIT = 20


@dataclass
class IndexedChunk:
    id: str
    document_id: str
    paragraph_id: str | None
    title: str
    source_type: str
    url: str | None
    path: str | None
    content: str


@dataclass
class IndexResult:
    document_id: str
    indexed: bool
    chunk_count: int
    paragraph_count: int = 0
    embedding_status: str = "disabled"


@dataclass
class DocumentIndexStatus:
    id: str
    source_type: str
    title: str
    url: str | None
    path: str | None
    note_id: str | None
    source_key: str
    content_hash: str
    content_bytes: int
    paragraph_count: int
    chunk_count: int
    index_status: str
    embedding_status: str
    last_error: str
    updated_at: str
    indexed_at: str
    last_seen_at: str | None


@dataclass
class FtsSearchHit:
    citation: KnowledgeCitation
    raw_rank: float


def init_db() -> None:
    storage.DATA_DIR.mkdir(parents=True, exist_ok=True)
    with connection() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS knowledge_jobs(
                id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL,
                revision TEXT NOT NULL, attempts INTEGER DEFAULT 0, due REAL DEFAULT 0);
            CREATE TABLE IF NOT EXISTS knowledge_progress(
                key TEXT PRIMARY KEY, value TEXT NOT NULL);

            CREATE TABLE IF NOT EXISTS documents (
                id TEXT PRIMARY KEY,
                source_type TEXT NOT NULL,
                title TEXT NOT NULL,
                url TEXT,
                path TEXT,
                note_id TEXT,
                source_key TEXT NOT NULL DEFAULT '',
                content_hash TEXT NOT NULL,
                content_bytes INTEGER NOT NULL DEFAULT 0,
                paragraph_count INTEGER NOT NULL DEFAULT 0,
                chunk_count INTEGER NOT NULL DEFAULT 0,
                index_status TEXT NOT NULL DEFAULT 'ready',
                embedding_status TEXT NOT NULL DEFAULT 'disabled',
                last_error TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL,
                indexed_at TEXT NOT NULL,
                last_seen_at TEXT
            );

            CREATE TABLE IF NOT EXISTS chunks (
                id TEXT PRIMARY KEY,
                document_id TEXT NOT NULL,
                paragraph_id TEXT,
                chunk_index INTEGER NOT NULL,
                paragraph_chunk_index INTEGER NOT NULL DEFAULT 0,
                content TEXT NOT NULL,
                char_len INTEGER NOT NULL,
                embedding_status TEXT NOT NULL DEFAULT 'disabled',
                FOREIGN KEY(document_id) REFERENCES documents(id) ON DELETE CASCADE,
                FOREIGN KEY(paragraph_id) REFERENCES paragraphs(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS paragraphs (
                id TEXT PRIMARY KEY,
                document_id TEXT NOT NULL,
                paragraph_index INTEGER NOT NULL,
                title TEXT NOT NULL,
                content TEXT NOT NULL,
                char_len INTEGER NOT NULL,
                FOREIGN KEY(document_id) REFERENCES documents(id) ON DELETE CASCADE
            );

            CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(
                chunk_id UNINDEXED,
                document_id UNINDEXED,
                title,
                content
            );

            CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts_vocab
            USING fts5vocab(chunk_fts, 'row');

            CREATE TABLE IF NOT EXISTS graph_nodes (
                id TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                label TEXT NOT NULL,
                document_id TEXT,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS graph_edges (
                id TEXT PRIMARY KEY,
                source_id TEXT NOT NULL,
                target_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                weight REAL NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS knowledge_topics (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                summary TEXT NOT NULL DEFAULT '',
                keywords_json TEXT NOT NULL DEFAULT '[]',
                source_types_json TEXT NOT NULL DEFAULT '[]',
                document_count INTEGER NOT NULL DEFAULT 0,
                evidence_count INTEGER NOT NULL DEFAULT 0,
                relation_count INTEGER NOT NULL DEFAULT 0,
                confidence REAL NOT NULL DEFAULT 0,
                ai_enhanced INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS knowledge_topic_documents (
                topic_id TEXT NOT NULL,
                document_id TEXT NOT NULL,
                score REAL NOT NULL DEFAULT 0,
                reason TEXT NOT NULL DEFAULT '',
                snippet TEXT NOT NULL DEFAULT '',
                anchor TEXT,
                PRIMARY KEY(topic_id, document_id),
                FOREIGN KEY(topic_id) REFERENCES knowledge_topics(id) ON DELETE CASCADE,
                FOREIGN KEY(document_id) REFERENCES documents(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS knowledge_topic_evidence (
                id TEXT PRIMARY KEY,
                topic_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                label TEXT NOT NULL,
                document_id TEXT,
                weight REAL NOT NULL DEFAULT 1,
                FOREIGN KEY(topic_id) REFERENCES knowledge_topics(id) ON DELETE CASCADE,
                FOREIGN KEY(document_id) REFERENCES documents(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS knowledge_topic_relations (
                id TEXT PRIMARY KEY,
                source_topic_id TEXT NOT NULL,
                target_topic_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                label TEXT NOT NULL DEFAULT '',
                weight REAL NOT NULL DEFAULT 1,
                FOREIGN KEY(source_topic_id) REFERENCES knowledge_topics(id) ON DELETE CASCADE,
                FOREIGN KEY(target_topic_id) REFERENCES knowledge_topics(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS rag_sessions (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS rag_messages (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                created_at TEXT NOT NULL,
                FOREIGN KEY(session_id) REFERENCES rag_sessions(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS rag_eval_cases (
                id TEXT PRIMARY KEY,
                question TEXT NOT NULL,
                case_type TEXT NOT NULL DEFAULT 'keyword',
                expected_text TEXT NOT NULL DEFAULT '',
                expected_path TEXT NOT NULL DEFAULT '',
                expected_title TEXT NOT NULL DEFAULT '',
                expected_document_id TEXT NOT NULL DEFAULT '',
                expected_paragraph_id TEXT NOT NULL DEFAULT '',
                additional_relevant_targets_json TEXT NOT NULL DEFAULT '[]',
                expected_answer TEXT NOT NULL DEFAULT '',
                answer_keywords TEXT NOT NULL DEFAULT '',
                should_refuse INTEGER NOT NULL DEFAULT 0,
                is_core INTEGER NOT NULL DEFAULT 0,
                note TEXT NOT NULL DEFAULT '',
                dataset TEXT NOT NULL DEFAULT 'legacy',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS knowledge_sync_runs (
                id TEXT PRIMARY KEY,
                status TEXT NOT NULL,
                ok INTEGER NOT NULL DEFAULT 0,
                started_at TEXT,
                ended_at TEXT,
                duration_ms INTEGER NOT NULL DEFAULT 0,
                documents_found INTEGER NOT NULL DEFAULT 0,
                documents_indexed INTEGER NOT NULL DEFAULT 0,
                documents_skipped INTEGER NOT NULL DEFAULT 0,
                documents_deleted INTEGER NOT NULL DEFAULT 0,
                chunks_indexed INTEGER NOT NULL DEFAULT 0,
                error_count INTEGER NOT NULL DEFAULT 0,
                payload_json TEXT NOT NULL,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS rag_eval_runs (
                id TEXT PRIMARY KEY,
                request_json TEXT NOT NULL,
                response_json TEXT NOT NULL,
                duration_ms INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            """
        )
        _ensure_column(conn, "chunks", "paragraph_id", "TEXT")
        _ensure_column(conn, "chunks", "paragraph_chunk_index", "INTEGER NOT NULL DEFAULT 0")
        _ensure_column(conn, "documents", "source_key", "TEXT NOT NULL DEFAULT ''")
        _ensure_column(conn, "documents", "content_bytes", "INTEGER NOT NULL DEFAULT 0")
        _ensure_column(conn, "documents", "paragraph_count", "INTEGER NOT NULL DEFAULT 0")
        _ensure_column(conn, "documents", "chunk_count", "INTEGER NOT NULL DEFAULT 0")
        _ensure_column(conn, "documents", "index_status", "TEXT NOT NULL DEFAULT 'ready'")
        _ensure_column(conn, "documents", "embedding_status", "TEXT NOT NULL DEFAULT 'disabled'")
        _ensure_column(conn, "documents", "last_error", "TEXT NOT NULL DEFAULT ''")
        _ensure_column(conn, "documents", "last_seen_at", "TEXT")
        _ensure_column(
            conn,
            "rag_eval_cases",
            "additional_relevant_targets_json",
            "TEXT NOT NULL DEFAULT '[]'",
        )
        conn.execute("CREATE INDEX IF NOT EXISTS idx_documents_source_path ON documents(source_type, path)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_documents_source_key ON documents(source_type, source_key)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_paragraphs_document ON paragraphs(document_id)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_chunks_paragraph ON chunks(paragraph_id)")
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_knowledge_sync_runs_time ON knowledge_sync_runs(ended_at DESC, created_at DESC)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_rag_eval_runs_time ON rag_eval_runs(created_at DESC)"
        )
        _ensure_column(conn, "knowledge_topic_documents", "anchor", "TEXT")
        _ensure_column(conn, "rag_eval_cases", "case_type", "TEXT NOT NULL DEFAULT 'keyword'")
        _ensure_column(conn, "rag_eval_cases", "expected_answer", "TEXT NOT NULL DEFAULT ''")
        _ensure_column(conn, "rag_eval_cases", "answer_keywords", "TEXT NOT NULL DEFAULT ''")
        _ensure_column(conn, "rag_eval_cases", "should_refuse", "INTEGER NOT NULL DEFAULT 0")
        _ensure_column(conn, "rag_eval_cases", "is_core", "INTEGER NOT NULL DEFAULT 0")
        _ensure_column(conn, "rag_eval_cases", "dataset", "TEXT NOT NULL DEFAULT 'legacy'")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_rag_eval_cases_dataset ON rag_eval_cases(dataset, updated_at DESC)")


def connect() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def _ensure_column(conn: sqlite3.Connection, table: str, column: str, definition: str) -> None:
    rows = conn.execute(f"PRAGMA table_info({table})").fetchall()
    if any(row["name"] == column for row in rows):
        return
    conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")


@contextmanager
def connection() -> Iterable[sqlite3.Connection]:
    conn = connect()
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def upsert_document(
    *,
    source_type: str,
    title: str,
    content: str,
    url: str | None = None,
    path: str | None = None,
    note_id: str | None = None,
    entry_key: str | None = None,
) -> tuple[IndexResult, list[IndexedChunk]]:
    init_db()
    now = now_iso()
    source_key = entry_key or note_id or path or url or title
    document_id = make_document_id(source_type, source_key)
    content_hash = sha1_text(content)
    content_bytes = len(content.encode("utf-8"))
    paragraphs = split_paragraphs(content, default_title=title)

    with connection() as conn:
        old = conn.execute(
            """
            SELECT content_hash, embedding_status
            FROM documents
            WHERE id = ?
            """,
            (document_id,),
        ).fetchone()
        has_paragraphs = (
            conn.execute(
                "SELECT 1 FROM paragraphs WHERE document_id = ? LIMIT 1",
                (document_id,),
            ).fetchone()
            is not None
        )
        if old and old["content_hash"] == content_hash and (has_paragraphs or not paragraphs):
            existing = load_chunks(
                conn,
                [
                    row["id"]
                    for row in conn.execute(
                        "SELECT id FROM chunks WHERE document_id = ? ORDER BY chunk_index",
                        (document_id,),
                    ).fetchall()
                ],
            )
            paragraph_count = count_paragraphs(conn, document_id)
            conn.execute(
                """
                UPDATE documents
                SET
                    source_type = ?,
                    title = ?,
                    url = ?,
                    path = ?,
                    note_id = ?,
                    source_key = ?,
                    content_bytes = ?,
                    paragraph_count = ?,
                    chunk_count = ?,
                    index_status = 'ready',
                    last_seen_at = ?
                WHERE id = ?
                """,
                (
                    source_type,
                    title,
                    url,
                    path,
                    note_id,
                    source_key,
                    content_bytes,
                    paragraph_count,
                    len(existing),
                    now,
                    document_id,
                ),
            )
            return (
                IndexResult(
                    document_id,
                    False,
                    len(existing),
                    paragraph_count,
                    old["embedding_status"] or "disabled",
                ),
                existing,
            )

        conn.execute("DELETE FROM chunk_fts WHERE document_id = ?", (document_id,))
        conn.execute("DELETE FROM chunks WHERE document_id = ?", (document_id,))
        conn.execute("DELETE FROM paragraphs WHERE document_id = ?", (document_id,))
        conn.execute(
            """
            INSERT INTO documents (
                id,
                source_type,
                title,
                url,
                path,
                note_id,
                source_key,
                content_hash,
                content_bytes,
                paragraph_count,
                chunk_count,
                index_status,
                embedding_status,
                last_error,
                updated_at,
                indexed_at,
                last_seen_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 'ready', 'disabled', '', ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                source_type = excluded.source_type,
                title = excluded.title,
                url = excluded.url,
                path = excluded.path,
                note_id = excluded.note_id,
                source_key = excluded.source_key,
                content_hash = excluded.content_hash,
                content_bytes = excluded.content_bytes,
                paragraph_count = excluded.paragraph_count,
                chunk_count = excluded.chunk_count,
                index_status = excluded.index_status,
                embedding_status = excluded.embedding_status,
                last_error = excluded.last_error,
                updated_at = excluded.updated_at,
                indexed_at = excluded.indexed_at,
                last_seen_at = excluded.last_seen_at
            """,
            (
                document_id,
                source_type,
                title,
                url,
                path,
                note_id,
                source_key,
                content_hash,
                content_bytes,
                now,
                now,
                now,
            ),
        )

        indexed_chunks: list[IndexedChunk] = []
        for paragraph_index, paragraph in enumerate(paragraphs):
            paragraph_id = f"{document_id}:p{paragraph_index}"
            conn.execute(
                """
                INSERT INTO paragraphs (id, document_id, paragraph_index, title, content, char_len)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    paragraph_id,
                    document_id,
                    paragraph_index,
                    paragraph.title,
                    paragraph.content,
                    len(paragraph.content),
                ),
            )
            paragraph_chunks = chunk_text(paragraph.content)
            for paragraph_chunk_index, chunk in enumerate(paragraph_chunks):
                chunk_index = len(indexed_chunks)
                chunk_id = f"{paragraph_id}:c{paragraph_chunk_index}"
                display_title = display_paragraph_title(title, paragraph.title)
                fts_title = segment_for_fts(display_title)
                fts_content = segment_for_fts(f"{paragraph.title}\n{chunk}")
                conn.execute(
                    """
                    INSERT INTO chunks (
                        id,
                        document_id,
                        paragraph_id,
                        chunk_index,
                        paragraph_chunk_index,
                        content,
                        char_len,
                        embedding_status
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, 'disabled')
                    """,
                    (
                        chunk_id,
                        document_id,
                        paragraph_id,
                        chunk_index,
                        paragraph_chunk_index,
                        chunk,
                        len(chunk),
                    ),
                )
                conn.execute(
                    "INSERT INTO chunk_fts (chunk_id, document_id, title, content) VALUES (?, ?, ?, ?)",
                    (chunk_id, document_id, fts_title, fts_content),
                )
                indexed_chunks.append(
                    IndexedChunk(
                        chunk_id,
                        document_id,
                        paragraph_id,
                        display_title,
                        source_type,
                        url,
                        path,
                        chunk,
                    )
                )

        upsert_document_node(conn, document_id, title, now)
        conn.execute(
            """
            UPDATE documents
            SET paragraph_count = ?, chunk_count = ?, index_status = 'ready', last_error = ''
            WHERE id = ?
            """,
            (len(paragraphs), len(indexed_chunks), document_id),
        )
        conn.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('last_indexed_at', ?)",
            (now,),
        )
        return IndexResult(document_id, True, len(indexed_chunks), len(paragraphs), "disabled"), indexed_chunks


def mark_embedding_status(chunk_ids: Iterable[str], status: str) -> None:
    ids = list(chunk_ids)
    if not ids:
        return
    with connection() as conn:
        conn.executemany(
            "UPDATE chunks SET embedding_status = ? WHERE id = ?",
            [(status, chunk_id) for chunk_id in ids],
        )
        placeholders = ",".join("?" for _ in ids)
        document_ids = [
            row["document_id"]
            for row in conn.execute(
                f"""
                SELECT DISTINCT document_id
                FROM chunks
                WHERE id IN ({placeholders})
                """,
                ids,
            ).fetchall()
        ]
        if document_ids:
            update_document_embedding_status(conn, document_ids, status)


def mark_document_error(document_id: str, message: str) -> None:
    if not document_id:
        return
    with connection() as conn:
        conn.execute(
            """
            UPDATE documents
            SET index_status = 'warning', last_error = ?
            WHERE id = ?
            """,
            (message[:1000], document_id),
        )


def clear_document_error(document_id: str) -> None:
    if not document_id:
        return
    with connection() as conn:
        conn.execute(
            """
            UPDATE documents
            SET index_status = 'ready', last_error = ''
            WHERE id = ?
            """,
            (document_id,),
        )


def update_document_embedding_status(
    conn: sqlite3.Connection,
    document_ids: list[str],
    status: str,
) -> None:
    if not document_ids:
        return
    placeholders = ",".join("?" for _ in document_ids)
    conn.execute(
        f"""
        UPDATE documents
        SET embedding_status = ?
        WHERE id IN ({placeholders})
        """,
        [status, *document_ids],
    )


def get_document_index_status(document_id: str) -> DocumentIndexStatus | None:
    init_db()
    with connection() as conn:
        row = conn.execute(
            """
            SELECT id, source_type, title, url, path, note_id, source_key, content_hash,
                   content_bytes, paragraph_count, chunk_count, index_status,
                   embedding_status, last_error, updated_at, indexed_at, last_seen_at
            FROM documents
            WHERE id = ?
            """,
            (document_id,),
        ).fetchone()
    return row_to_document_index_status(row) if row else None


def list_document_index_statuses(
    *,
    source_type: str | None = None,
    limit: int = 200,
) -> list[DocumentIndexStatus]:
    init_db()
    safe_limit = max(1, min(limit, 10000))
    query = """
        SELECT id, source_type, title, url, path, note_id, source_key, content_hash,
               content_bytes, paragraph_count, chunk_count, index_status,
               embedding_status, last_error, updated_at, indexed_at, last_seen_at
        FROM documents
    """
    params: list[str | int] = []
    if source_type:
        query += " WHERE source_type = ?"
        params.append(source_type)
    query += " ORDER BY last_seen_at DESC, indexed_at DESC LIMIT ?"
    params.append(safe_limit)
    with connection() as conn:
        rows = conn.execute(query, params).fetchall()
    return [row_to_document_index_status(row) for row in rows]


def delete_documents(document_ids: Iterable[str]) -> int:
    ids = [document_id for document_id in dict.fromkeys(document_ids) if document_id]
    if not ids:
        return 0
    placeholders = ",".join("?" for _ in ids)
    with connection() as conn:
        conn.execute(f"DELETE FROM chunk_fts WHERE document_id IN ({placeholders})", ids)
        graph_node_ids = [f"document:{document_id}" for document_id in ids]
        graph_placeholders = ",".join("?" for _ in graph_node_ids)
        conn.execute(
            f"""
            DELETE FROM graph_edges
            WHERE source_id IN ({graph_placeholders}) OR target_id IN ({graph_placeholders})
            """,
            [*graph_node_ids, *graph_node_ids],
        )
        conn.execute(f"DELETE FROM graph_nodes WHERE document_id IN ({placeholders})", ids)
        conn.execute(f"DELETE FROM knowledge_topic_documents WHERE document_id IN ({placeholders})", ids)
        conn.execute(f"DELETE FROM knowledge_topic_evidence WHERE document_id IN ({placeholders})", ids)
        deleted = conn.execute(f"DELETE FROM documents WHERE id IN ({placeholders})", ids).rowcount
    return max(0, deleted)


def save_sync_run(
    result: KnowledgeSyncAllResponse,
    *,
    retention_limit: int = SYNC_LOG_RETENTION_LIMIT,
) -> None:
    init_db()
    run_id = result.runId or uuid.uuid4().hex
    created_at = result.endedAt or result.startedAt or now_iso()
    with connection() as conn:
        conn.execute(
            """
            INSERT INTO knowledge_sync_runs (
                id,
                status,
                ok,
                started_at,
                ended_at,
                duration_ms,
                documents_found,
                documents_indexed,
                documents_skipped,
                documents_deleted,
                chunks_indexed,
                error_count,
                payload_json,
                created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                status = excluded.status,
                ok = excluded.ok,
                started_at = excluded.started_at,
                ended_at = excluded.ended_at,
                duration_ms = excluded.duration_ms,
                documents_found = excluded.documents_found,
                documents_indexed = excluded.documents_indexed,
                documents_skipped = excluded.documents_skipped,
                documents_deleted = excluded.documents_deleted,
                chunks_indexed = excluded.chunks_indexed,
                error_count = excluded.error_count,
                payload_json = excluded.payload_json,
                created_at = excluded.created_at
            """,
            (
                run_id,
                result.status,
                1 if result.ok else 0,
                result.startedAt,
                result.endedAt,
                result.durationMs,
                result.documentsFound,
                result.documentsIndexed,
                result.documentsSkipped,
                result.documentsDeleted,
                result.chunksIndexed,
                len(result.errors),
                result.model_dump_json(),
                created_at,
            ),
        )
        prune_sync_runs(conn, retention_limit)


def list_sync_runs(limit: int = SYNC_LOG_VISIBLE_LIMIT) -> list[KnowledgeSyncAllResponse]:
    init_db()
    safe_limit = max(1, min(limit, SYNC_LOG_RETENTION_LIMIT))
    with connection() as conn:
        rows = conn.execute(
            """
            SELECT payload_json
            FROM knowledge_sync_runs
            ORDER BY COALESCE(ended_at, started_at, created_at) DESC, created_at DESC
            LIMIT ?
            """,
            (safe_limit,),
        ).fetchall()
    items: list[KnowledgeSyncAllResponse] = []
    for row in rows:
        try:
            items.append(KnowledgeSyncAllResponse.model_validate_json(row["payload_json"]))
        except ValueError:
            continue
    return items


def prune_sync_runs(conn: sqlite3.Connection, retention_limit: int = SYNC_LOG_RETENTION_LIMIT) -> None:
    safe_limit = max(1, min(retention_limit, 1000))
    conn.execute(
        """
        DELETE FROM knowledge_sync_runs
        WHERE id NOT IN (
            SELECT id
            FROM knowledge_sync_runs
            ORDER BY COALESCE(ended_at, started_at, created_at) DESC, created_at DESC
            LIMIT ?
        )
        """,
        (safe_limit,),
    )


def find_local_notes(query: str) -> list[dict[str, str]]:
    """标题优先，再从本机全文索引补齐匹配的笔记。"""
    init_db()
    with connection() as conn:
        rows = conn.execute(
            """SELECT id, title FROM documents WHERE paragraph_count > 0
               AND instr(lower(title), lower(?)) > 0 ORDER BY updated_at DESC LIMIT 200""",
            (query,),
        ).fetchall()
    titles = {row["id"]: row["title"] for row in rows}
    if len(titles) < 200:
        for hit in search_fts(query, 50):
            titles.setdefault(hit.documentId, hit.title)
            if len(titles) >= 200:
                break
    if not titles:
        return []
    with connection() as conn:
        metadata = {r["id"]: r for r in conn.execute(
            "SELECT id,url,content_hash,source_type FROM documents WHERE id IN (" +
            ",".join("?" for _ in titles) + ")", tuple(titles))}
    return [{"id": key, "title": title, "url": metadata[key]["url"] or "",
             "hash": metadata[key]["content_hash"], "kind": metadata[key]["source_type"]}
            for key, title in titles.items() if key in metadata]


def search_fts(query: str, limit: int) -> list[KnowledgeCitation]:
    return [hit.citation for hit in search_fts_hits(query, limit)]


def search_fts_hits(query: str, limit: int) -> list[FtsSearchHit]:
    init_db()
    fts_query = build_fts_query(query)
    if not fts_query:
        return []
    with connection() as conn:
        # 按 FTS5 的 rank 读取，避免命中大量片段时先关联全部正文再排序。
        # 仍由外层限制条数，失去来源的索引行不占用结果名额。
        rows = conn.execute(
            """
            SELECT
                c.id AS chunk_id,
                c.paragraph_id,
                c.document_id,
                c.content AS chunk_content,
                p.title AS paragraph_title,
                p.content AS paragraph_content,
                d.title AS document_title,
                d.source_type,
                d.url,
                d.path,
                chunk_fts.rank AS rank
            FROM chunk_fts
            JOIN chunks c ON c.id = chunk_fts.chunk_id
            JOIN documents d ON d.id = c.document_id
            LEFT JOIN paragraphs p ON p.id = c.paragraph_id
            WHERE chunk_fts MATCH ? AND chunk_fts.rank MATCH 'bm25()'
            ORDER BY chunk_fts.rank
            LIMIT ?
            """,
            (fts_query, max(1, min(limit, 50))),
        ).fetchall()
    return [
        FtsSearchHit(
            citation=row_to_citation(row, score=1 / (1 + index)),
            raw_rank=float(row["rank"]),
        )
        for index, row in enumerate(rows)
    ]


def get_fts_correction_candidates(terms: list[str]) -> dict[str, list[tuple[str, int]]]:
    """Return indexed English terms near query terms for conservative correction."""
    clean_terms = sorted(
        {
            term.casefold()
            for term in terms
            if term and term[0].isascii() and term[0].isalpha()
        }
    )
    if not clean_terms:
        return {}

    init_db()
    candidates_by_term: dict[str, list[tuple[str, int]]] = {}
    with connection() as conn:
        for term in clean_terms:
            exact_row = conn.execute(
                "SELECT term, doc FROM chunk_fts_vocab WHERE term = ?",
                (term,),
            ).fetchone()
            if exact_row:
                candidates_by_term[term] = [(str(exact_row["term"]), int(exact_row["doc"]))]
                continue

            first_char = term[0]
            rows = conn.execute(
                """
                SELECT term, doc
                FROM chunk_fts_vocab
                WHERE term >= ? AND term < ? AND length(term) BETWEEN ? AND ?
                ORDER BY doc DESC, term
                LIMIT 301
                """,
                (first_char, chr(ord(first_char) + 1), max(5, len(term) - 1), len(term) + 1),
            ).fetchall()
            if len(rows) > 300:
                candidates_by_term[term] = []
                continue
            candidates_by_term[term] = [(str(row["term"]), int(row["doc"])) for row in rows]
    return candidates_by_term


def get_chunks_by_ids(chunk_ids: list[str]) -> dict[str, KnowledgeCitation]:
    if not chunk_ids:
        return {}
    placeholders = ",".join("?" for _ in chunk_ids)
    with connection() as conn:
        rows = conn.execute(
            f"""
            SELECT
                c.id AS chunk_id,
                c.paragraph_id,
                c.document_id,
                c.content AS chunk_content,
                p.title AS paragraph_title,
                p.content AS paragraph_content,
                d.title AS document_title,
                d.source_type,
                d.url,
                d.path
            FROM chunks c
            JOIN documents d ON d.id = c.document_id
            LEFT JOIN paragraphs p ON p.id = c.paragraph_id
            WHERE c.id IN ({placeholders})
            """,
            chunk_ids,
        ).fetchall()
    return {row["chunk_id"]: row_to_citation(row, score=0) for row in rows}


def get_source_record(document_id: str, paragraph_id: str | None = None) -> dict[str, object] | None:
    """读取一个已索引来源的元数据和段落内容，供只读集成使用。"""
    clean_document_id = document_id.strip()
    clean_paragraph_id = paragraph_id.strip() if paragraph_id else None
    if not clean_document_id:
        return None

    init_db()
    with connection() as conn:
        document_row = conn.execute(
            """
            SELECT id, source_type, title, url, path, note_id,
                   content_hash, content_bytes, paragraph_count, chunk_count,
                   index_status, embedding_status, updated_at, indexed_at
            FROM documents
            WHERE id = ?
            """,
            (clean_document_id,),
        ).fetchone()
        if not document_row:
            return None

        document = {
            "id": document_row["id"],
            "sourceType": document_row["source_type"],
            "title": document_row["title"],
            "url": document_row["url"],
            "path": document_row["path"],
            "noteId": document_row["note_id"],
            "contentHash": document_row["content_hash"],
            "contentBytes": document_row["content_bytes"],
            "paragraphCount": document_row["paragraph_count"],
            "chunkCount": document_row["chunk_count"],
            "indexStatus": document_row["index_status"],
            "embeddingStatus": document_row["embedding_status"],
            "updatedAt": document_row["updated_at"],
            "indexedAt": document_row["indexed_at"],
        }

        if clean_paragraph_id:
            paragraph_row = conn.execute(
                """
                SELECT id, paragraph_index, title, content, char_len
                FROM paragraphs
                WHERE document_id = ? AND id = ?
                """,
                (clean_document_id, clean_paragraph_id),
            ).fetchone()
            if not paragraph_row:
                return None
            return {
                "document": document,
                "paragraph": {
                    "id": paragraph_row["id"],
                    "index": paragraph_row["paragraph_index"],
                    "title": paragraph_row["title"],
                    "content": paragraph_row["content"],
                    "charLen": paragraph_row["char_len"],
                },
            }

        paragraph_rows = conn.execute(
            """
            SELECT id, paragraph_index, title, char_len
            FROM paragraphs
            WHERE document_id = ?
            ORDER BY paragraph_index
            """,
            (clean_document_id,),
        ).fetchall()

    return {
        "document": document,
        "paragraphs": [
            {
                "id": row["id"],
                "index": row["paragraph_index"],
                "title": row["title"],
                "charLen": row["char_len"],
            }
            for row in paragraph_rows
        ],
    }


def get_vector_record_metadata(chunk_ids: list[str]) -> dict[str, dict]:
    ids = [chunk_id for chunk_id in dict.fromkeys(chunk_ids) if chunk_id]
    if not ids:
        return {}
    init_db()
    placeholders = ",".join("?" for _ in ids)
    with connection() as conn:
        rows = conn.execute(
            f"""
            SELECT
                c.id AS chunk_id,
                c.document_id,
                c.paragraph_id,
                d.title AS document_title,
                d.source_type,
                d.url,
                d.path,
                p.title AS paragraph_title,
                p.content AS paragraph_content,
                p.char_len AS paragraph_char_len
            FROM chunks c
            JOIN documents d ON d.id = c.document_id
            LEFT JOIN paragraphs p ON p.id = c.paragraph_id
            WHERE c.id IN ({placeholders})
            """,
            ids,
        ).fetchall()
    return {
        row["chunk_id"]: {
            "document_id": row["document_id"],
            "paragraph_id": row["paragraph_id"],
            "document_title": row["document_title"],
            "source_type": row["source_type"],
            "url": row["url"],
            "path": row["path"],
            "paragraph_title": row["paragraph_title"],
            "paragraph_content": row["paragraph_content"],
            "paragraph_char_len": row["paragraph_char_len"],
        }
        for row in rows
    }


def get_stats(vector_available: bool = False, vector_message: str | None = None) -> KnowledgeStats:
    init_db()
    with connection() as conn:
        documents = conn.execute("SELECT COUNT(*) AS count FROM documents").fetchone()["count"]
        paragraphs = conn.execute("SELECT COUNT(*) AS count FROM paragraphs").fetchone()["count"]
        chunks = conn.execute("SELECT COUNT(*) AS count FROM chunks").fetchone()["count"]
        sessions = conn.execute("SELECT COUNT(*) AS count FROM rag_sessions").fetchone()["count"]
        last = conn.execute("SELECT value FROM meta WHERE key = 'last_indexed_at'").fetchone()
    return KnowledgeStats(
        documents=documents,
        paragraphs=paragraphs,
        chunks=chunks,
        sessions=sessions,
        lastIndexedAt=last["value"] if last else None,
        vectorAvailable=vector_available,
        vectorMessage=vector_message,
    )


def index_content_fingerprint() -> str:
    """Fingerprint indexed documents without persisting note contents in run metadata."""
    init_db()
    with connection() as conn:
        rows = conn.execute(
            "SELECT id, content_hash, index_status, embedding_status FROM documents ORDER BY id"
        ).fetchall()
    snapshot = [tuple(row) for row in rows]
    return hashlib.sha256(json.dumps(snapshot, ensure_ascii=False).encode("utf-8")).hexdigest()


# chunk_id 在 FTS5 中没有普通索引。一次取出已有编号，避免逐个片段全表扫描。
# 必须排除损坏索引中的空值，否则 NOT IN 会漏掉全部待补片段。
_MISSING_FTS = "c.id NOT IN (SELECT chunk_id FROM chunk_fts WHERE chunk_id IS NOT NULL)"


def inspect_index_health() -> dict:
    init_db()
    with connection() as conn:
        documents = conn.execute("SELECT COUNT(*) AS count FROM documents").fetchone()["count"]
        paragraphs = conn.execute("SELECT COUNT(*) AS count FROM paragraphs").fetchone()["count"]
        chunks = conn.execute("SELECT COUNT(*) AS count FROM chunks").fetchone()["count"]
        fts_rows = conn.execute("SELECT COUNT(*) AS count FROM chunk_fts").fetchone()["count"]
        orphan_chunks = conn.execute(
            """
            SELECT COUNT(*) AS count
            FROM chunks c
            LEFT JOIN documents d ON d.id = c.document_id
            WHERE d.id IS NULL
            """
        ).fetchone()["count"]
        orphan_paragraphs = conn.execute(
            """
            SELECT COUNT(*) AS count
            FROM paragraphs p
            LEFT JOIN documents d ON d.id = p.document_id
            WHERE d.id IS NULL
            """
        ).fetchone()["count"]
        orphan_fts_rows = conn.execute(
            """
            SELECT COUNT(*) AS count
            FROM chunk_fts f
            LEFT JOIN chunks c ON c.id = f.chunk_id
            WHERE c.id IS NULL
            """
        ).fetchone()["count"]
        missing_fts_rows = conn.execute(
            f"SELECT COUNT(*) AS count FROM chunks c WHERE {_MISSING_FTS}"
        ).fetchone()["count"]
        embedding_status_counts = {
            row["embedding_status"]: row["count"]
            for row in conn.execute(
                """
                SELECT embedding_status, COUNT(*) AS count
                FROM chunks
                GROUP BY embedding_status
                ORDER BY embedding_status
                """
            ).fetchall()
        }
        markdown_rows = conn.execute(
            """
            SELECT id, path
            FROM documents
            WHERE source_type = 'markdown' AND COALESCE(path, '') != ''
            """
        ).fetchall()

    stale_markdown_documents = sum(
        1 for row in markdown_rows if row["path"] and not Path(row["path"]).exists()
    )
    return {
        "documents": documents,
        "paragraphs": paragraphs,
        "chunks": chunks,
        "ftsRows": fts_rows,
        "orphanChunks": orphan_chunks,
        "orphanParagraphs": orphan_paragraphs,
        "orphanFtsRows": orphan_fts_rows,
        "missingFtsRows": missing_fts_rows,
        "staleMarkdownDocuments": stale_markdown_documents,
        "embeddingStatusCounts": embedding_status_counts,
    }


def repair_fts_index() -> dict[str, int]:
    init_db()
    with connection() as conn:
        orphan_deleted = conn.execute(
            """
            DELETE FROM chunk_fts
            WHERE rowid IN (
                SELECT f.rowid
                FROM chunk_fts f
                LEFT JOIN chunks c ON c.id = f.chunk_id
                WHERE c.id IS NULL
            )
            """
        ).rowcount
        missing_rows = conn.execute(
            f"""
            SELECT
                c.id AS chunk_id,
                c.document_id,
                c.content AS chunk_content,
                p.title AS paragraph_title,
                d.title AS document_title
            FROM chunks c
            JOIN documents d ON d.id = c.document_id
            LEFT JOIN paragraphs p ON p.id = c.paragraph_id
            WHERE {_MISSING_FTS}
            ORDER BY c.document_id, c.chunk_index
            """
        ).fetchall()
        for row in missing_rows:
            display_title = display_paragraph_title(row["document_title"], row["paragraph_title"])
            fts_title = segment_for_fts(display_title)
            fts_content = segment_for_fts(f"{row['paragraph_title'] or ''}\n{row['chunk_content']}")
            conn.execute(
                "INSERT INTO chunk_fts (chunk_id, document_id, title, content) VALUES (?, ?, ?, ?)",
                (row["chunk_id"], row["document_id"], fts_title, fts_content),
            )
    return {
        "orphanFtsRowsDeleted": max(0, orphan_deleted),
        "missingFtsRowsInserted": len(missing_rows),
    }


def ensure_session(session_id: str | None, title: str) -> str:
    init_db()
    now = now_iso()
    sid = session_id or uuid.uuid4().hex
    clean_title = title.strip()[:80] or "知识库问答"
    with connection() as conn:
        row = conn.execute("SELECT id FROM rag_sessions WHERE id = ?", (sid,)).fetchone()
        if row:
            conn.execute("UPDATE rag_sessions SET updated_at = ? WHERE id = ?", (now, sid))
        else:
            conn.execute(
                "INSERT INTO rag_sessions (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
                (sid, clean_title, now, now),
            )
    return sid


def add_message(session_id: str, role: str, content: str) -> None:
    now = now_iso()
    with connection() as conn:
        conn.execute(
            "INSERT INTO rag_messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)",
            (uuid.uuid4().hex, session_id, role, content, now),
        )
        conn.execute("UPDATE rag_sessions SET updated_at = ? WHERE id = ?", (now, session_id))


def list_sessions() -> list[KnowledgeSession]:
    init_db()
    with connection() as conn:
        rows = conn.execute(
            "SELECT id, title, created_at, updated_at FROM rag_sessions ORDER BY updated_at DESC LIMIT 50"
        ).fetchall()
    return [
        KnowledgeSession(
            id=row["id"],
            title=row["title"],
            createdAt=row["created_at"],
            updatedAt=row["updated_at"],
        )
        for row in rows
    ]


def list_messages(session_id: str) -> list[KnowledgeMessage]:
    init_db()
    with connection() as conn:
        rows = conn.execute(
            """
            SELECT id, session_id, role, content, created_at
            FROM rag_messages
            WHERE session_id = ?
            ORDER BY created_at ASC
            """,
            (session_id,),
        ).fetchall()
    return [
        KnowledgeMessage(
            id=row["id"],
            sessionId=row["session_id"],
            role=row["role"],
            content=row["content"],
            createdAt=row["created_at"],
        )
        for row in rows
    ]


def list_recent_messages(session_id: str, limit: int = 6) -> list[KnowledgeMessage]:
    """按时间顺序读取当前会话最近的有限条消息。"""
    normalized_limit = max(0, min(int(limit), 6))
    if not session_id.strip() or normalized_limit == 0:
        return []

    init_db()
    with connection() as conn:
        rows = conn.execute(
            """
            SELECT id, session_id, role, content, created_at
            FROM rag_messages
            WHERE session_id = ?
            ORDER BY rowid DESC
            LIMIT ?
            """,
            (session_id, normalized_limit),
        ).fetchall()
    rows.reverse()
    return [
        KnowledgeMessage(
            id=row["id"],
            sessionId=row["session_id"],
            role=row["role"],
            content=row["content"],
            createdAt=row["created_at"],
        )
        for row in rows
    ]


def list_eval_cases(dataset: str | None = None) -> list[KnowledgeEvalCase]:
    init_db()
    where = ""
    params: tuple[str, ...] = ()
    if dataset is not None and dataset.strip():
        where = "WHERE dataset = ?"
        params = (dataset.strip(),)
    with connection() as conn:
        rows = conn.execute(
            f"""
            SELECT id, question, case_type, expected_text, expected_path, expected_title,
                   expected_document_id, expected_paragraph_id, additional_relevant_targets_json,
                   expected_answer, answer_keywords, should_refuse, is_core, note, dataset, created_at, updated_at
            FROM rag_eval_cases
            {where}
            ORDER BY updated_at DESC
            """,
            params,
        ).fetchall()
    return [row_to_eval_case(row) for row in rows]


def get_eval_cases(case_ids: list[str]) -> list[KnowledgeEvalCase]:
    ids = [case_id for case_id in dict.fromkeys(case_ids) if case_id]
    if not ids:
        return []
    init_db()
    placeholders = ",".join("?" for _ in ids)
    with connection() as conn:
        rows = conn.execute(
            f"""
            SELECT id, question, case_type, expected_text, expected_path, expected_title,
                   expected_document_id, expected_paragraph_id, additional_relevant_targets_json,
                   expected_answer, answer_keywords, should_refuse, is_core, note, dataset, created_at, updated_at
            FROM rag_eval_cases
            WHERE id IN ({placeholders})
            """,
            ids,
        ).fetchall()
    by_id = {row["id"]: row_to_eval_case(row) for row in rows}
    return [by_id[case_id] for case_id in ids if case_id in by_id]


def save_eval_case(req: KnowledgeEvalCaseRequest, case_id: str | None = None) -> KnowledgeEvalCase:
    init_db()
    now = now_iso()
    clean_question = req.question.strip()
    clean_id = case_id or uuid.uuid4().hex
    with connection() as conn:
        existing = conn.execute(
            "SELECT created_at FROM rag_eval_cases WHERE id = ?",
            (clean_id,),
        ).fetchone()
        created_at = existing["created_at"] if existing else now
        conn.execute(
            """
            INSERT INTO rag_eval_cases (
                id, question, case_type, expected_text, expected_path, expected_title,
                expected_document_id, expected_paragraph_id, additional_relevant_targets_json,
                expected_answer, answer_keywords, should_refuse, is_core, note, dataset, created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                question = excluded.question,
                case_type = excluded.case_type,
                expected_text = excluded.expected_text,
                expected_path = excluded.expected_path,
                expected_title = excluded.expected_title,
                expected_document_id = excluded.expected_document_id,
                expected_paragraph_id = excluded.expected_paragraph_id,
                additional_relevant_targets_json = excluded.additional_relevant_targets_json,
                expected_answer = excluded.expected_answer,
                answer_keywords = excluded.answer_keywords,
                should_refuse = excluded.should_refuse,
                is_core = excluded.is_core,
                note = excluded.note,
                dataset = excluded.dataset,
                updated_at = excluded.updated_at
            """,
            (
                clean_id,
                clean_question,
                normalize_eval_case_type(req.caseType),
                req.expectedText.strip(),
                req.expectedPath.strip(),
                req.expectedTitle.strip(),
                req.expectedDocumentId.strip(),
                req.expectedParagraphId.strip(),
                serialize_eval_relevant_targets(req.additionalRelevantTargets),
                req.expectedAnswer.strip(),
                req.answerKeywords.strip(),
                1 if req.shouldRefuse else 0,
                1 if req.isCore else 0,
                req.note.strip(),
                req.dataset.strip() or DEFAULT_EVAL_DATASET,
                created_at,
                now,
            ),
        )
        row = conn.execute(
            """
            SELECT id, question, case_type, expected_text, expected_path, expected_title,
                   expected_document_id, expected_paragraph_id, additional_relevant_targets_json,
                   expected_answer, answer_keywords, should_refuse, is_core, note, dataset, created_at, updated_at
            FROM rag_eval_cases
            WHERE id = ?
            """,
            (clean_id,),
        ).fetchone()
    return row_to_eval_case(row)


def delete_eval_case(case_id: str) -> bool:
    init_db()
    with connection() as conn:
        cursor = conn.execute("DELETE FROM rag_eval_cases WHERE id = ?", (case_id,))
    return cursor.rowcount > 0


def save_eval_run(
    request: KnowledgeEvalRunRequest,
    result: KnowledgeEvalRunResponse,
    duration_ms: int,
    *,
    retention_limit: int = EVAL_RUN_RETENTION_LIMIT,
) -> KnowledgeEvalRunRecord:
    init_db()
    run_id = result.runId or uuid.uuid4().hex
    result.runId = run_id
    created_at = now_iso()
    record = KnowledgeEvalRunRecord(
        runId=run_id,
        createdAt=created_at,
        durationMs=max(0, int(duration_ms)),
        request=request,
        result=result,
    )
    with connection() as conn:
        conn.execute(
            """
            INSERT INTO rag_eval_runs (id, request_json, response_json, duration_ms, created_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                request_json = excluded.request_json,
                response_json = excluded.response_json,
                duration_ms = excluded.duration_ms,
                created_at = excluded.created_at
            """,
            (
                run_id,
                request.model_dump_json(),
                result.model_dump_json(),
                record.durationMs,
                created_at,
            ),
        )
        prune_eval_runs(conn, retention_limit)
    return record


def list_eval_run_summaries(
    limit: int = EVAL_RUN_VISIBLE_LIMIT,
) -> list[KnowledgeEvalRunSummary]:
    init_db()
    safe_limit = max(1, min(int(limit or EVAL_RUN_VISIBLE_LIMIT), EVAL_RUN_RETENTION_LIMIT))
    with connection() as conn:
        rows = conn.execute(
            """
            SELECT id, request_json, response_json, duration_ms, created_at
            FROM rag_eval_runs
            ORDER BY created_at DESC
            LIMIT ?
            """,
            (safe_limit,),
        ).fetchall()
    summaries: list[KnowledgeEvalRunSummary] = []
    for row in rows:
        try:
            request = KnowledgeEvalRunRequest.model_validate_json(row["request_json"])
            result = KnowledgeEvalRunResponse.model_validate_json(row["response_json"])
            summaries.append(
                KnowledgeEvalRunSummary(
                    runId=row["id"],
                    createdAt=row["created_at"],
                    dataset=result.dataset,
                    datasetVersion=result.datasetVersion,
                    durationMs=row["duration_ms"],
                    total=result.total,
                    evaluated=result.evaluated,
                    recallAtK=result.recallAtK,
                    precisionAtK=result.precisionAtK,
                    mrr=result.mrr,
                    top1Accuracy=result.top1Accuracy,
                    answerEvaluated=result.answerEvaluated,
                    ragasRequested=result.ragasRequested,
                    ragasEvaluated=result.ragasEvaluated,
                    ragasFailed=result.ragasFailed,
                    limit=result.limit,
                    searchMode=result.searchMode,
                    queryRewriteEnabled=result.queryRewriteEnabled or request.queryRewrite,
                    queryRewriteCalls=result.queryRewriteCalls,
                    queryRewriteUses=result.queryRewriteUses,
                    averageRetrievalDurationMs=result.averageRetrievalDurationMs,
                    evaluateAnswer=request.evaluateAnswer,
                    evaluateRagas=request.evaluateRagas,
                    answerLimit=result.answerLimit,
                )
            )
        except (TypeError, ValueError):
            continue
    return summaries


def get_eval_run(run_id: str | None = None) -> KnowledgeEvalRunRecord | None:
    init_db()
    with connection() as conn:
        if run_id:
            row = conn.execute(
                """
                SELECT id, request_json, response_json, duration_ms, created_at
                FROM rag_eval_runs
                WHERE id = ?
                """,
                (run_id,),
            ).fetchone()
        else:
            row = conn.execute(
                """
                SELECT id, request_json, response_json, duration_ms, created_at
                FROM rag_eval_runs
                ORDER BY created_at DESC
                LIMIT 1
                """
            ).fetchone()
    if not row:
        return None
    try:
        return KnowledgeEvalRunRecord(
            runId=row["id"],
            createdAt=row["created_at"],
            durationMs=row["duration_ms"],
            request=KnowledgeEvalRunRequest.model_validate_json(row["request_json"]),
            result=KnowledgeEvalRunResponse.model_validate_json(row["response_json"]),
        )
    except (TypeError, ValueError):
        return None


def prune_eval_runs(
    conn: sqlite3.Connection,
    retention_limit: int = EVAL_RUN_RETENTION_LIMIT,
) -> None:
    safe_limit = max(1, min(int(retention_limit or EVAL_RUN_RETENTION_LIMIT), 1000))
    conn.execute(
        """
        DELETE FROM rag_eval_runs
        WHERE id NOT IN (
            SELECT id
            FROM rag_eval_runs
            ORDER BY created_at DESC
            LIMIT ?
        )
        """,
        (safe_limit,),
    )


def load_chunks(conn: sqlite3.Connection, chunk_ids: list[str]) -> list[IndexedChunk]:
    if not chunk_ids:
        return []
    placeholders = ",".join("?" for _ in chunk_ids)
    rows = conn.execute(
        f"""
        SELECT
            c.id AS chunk_id,
            c.paragraph_id,
            c.document_id,
            c.content AS chunk_content,
            p.title AS paragraph_title,
            p.content AS paragraph_content,
            d.title AS document_title,
            d.source_type,
            d.url,
            d.path
        FROM chunks c
        JOIN documents d ON d.id = c.document_id
        LEFT JOIN paragraphs p ON p.id = c.paragraph_id
        WHERE c.id IN ({placeholders})
        ORDER BY c.chunk_index
        """,
        chunk_ids,
    ).fetchall()
    return [
        IndexedChunk(
            id=row["chunk_id"],
            document_id=row["document_id"],
            paragraph_id=row["paragraph_id"],
            title=display_paragraph_title(row["document_title"], row["paragraph_title"]),
            source_type=row["source_type"],
            url=row["url"],
            path=row["path"],
            content=row["chunk_content"],
        )
        for row in rows
    ]


def row_to_citation(row: sqlite3.Row, score: float) -> KnowledgeCitation:
    document_title = row_value(row, "document_title", row_value(row, "title", "未命名文档"))
    paragraph_title = row_value(row, "paragraph_title")
    chunk_content = row_value(row, "chunk_content", row_value(row, "content", ""))
    paragraph_content = row_value(row, "paragraph_content", chunk_content)
    return KnowledgeCitation(
        documentId=row["document_id"],
        paragraphId=row_value(row, "paragraph_id"),
        chunkId=row["chunk_id"],
        title=display_paragraph_title(document_title, paragraph_title),
        paragraphTitle=paragraph_title,
        sourceType=row["source_type"],
        url=row["url"],
        path=row["path"],
        content=paragraph_content,
        matchedContent=chunk_content,
        score=score,
    )


def row_to_eval_case(row: sqlite3.Row) -> KnowledgeEvalCase:
    return KnowledgeEvalCase(
        id=row["id"],
        question=row["question"],
        caseType=normalize_eval_case_type(row_value(row, "case_type", "keyword")),
        expectedText=row["expected_text"],
        expectedPath=row["expected_path"],
        expectedTitle=row["expected_title"],
        expectedDocumentId=row["expected_document_id"],
        expectedParagraphId=row["expected_paragraph_id"],
        additionalRelevantTargets=parse_eval_relevant_targets(
            row_value(row, "additional_relevant_targets_json", "[]")
        ),
        expectedAnswer=row_value(row, "expected_answer", ""),
        answerKeywords=row_value(row, "answer_keywords", ""),
        shouldRefuse=bool(row_value(row, "should_refuse", 0)),
        isCore=bool(row_value(row, "is_core", 0)),
        note=row["note"],
        dataset=row_value(row, "dataset", "legacy"),
        createdAt=row["created_at"],
        updatedAt=row["updated_at"],
    )


def serialize_eval_relevant_targets(targets: list[KnowledgeEvalRelevantTarget]) -> str:
    cleaned = [
        {
            "text": target.text.strip(),
            "path": target.path.strip(),
            "title": target.title.strip(),
            "documentId": target.documentId.strip(),
            "paragraphId": target.paragraphId.strip(),
        }
        for target in targets
        if any(
            value.strip()
            for value in (
                target.text,
                target.path,
                target.title,
                target.documentId,
                target.paragraphId,
            )
        )
    ]
    return json.dumps(cleaned, ensure_ascii=False, separators=(",", ":"))


def parse_eval_relevant_targets(value: str | None) -> list[KnowledgeEvalRelevantTarget]:
    try:
        payload = json.loads(value or "[]")
    except (TypeError, json.JSONDecodeError):
        return []
    if not isinstance(payload, list):
        return []
    targets: list[KnowledgeEvalRelevantTarget] = []
    for item in payload:
        if not isinstance(item, dict):
            continue
        try:
            target = KnowledgeEvalRelevantTarget.model_validate(item)
        except (TypeError, ValueError):
            continue
        if any(
            field.strip()
            for field in (
                target.text,
                target.path,
                target.title,
                target.documentId,
                target.paragraphId,
            )
        ):
            targets.append(target)
    return targets


def row_to_document_index_status(row: sqlite3.Row) -> DocumentIndexStatus:
    return DocumentIndexStatus(
        id=row["id"],
        source_type=row["source_type"],
        title=row["title"],
        url=row["url"],
        path=row["path"],
        note_id=row["note_id"],
        source_key=row_value(row, "source_key", "") or "",
        content_hash=row["content_hash"],
        content_bytes=int(row_value(row, "content_bytes", 0) or 0),
        paragraph_count=int(row_value(row, "paragraph_count", 0) or 0),
        chunk_count=int(row_value(row, "chunk_count", 0) or 0),
        index_status=row_value(row, "index_status", "ready") or "ready",
        embedding_status=row_value(row, "embedding_status", "disabled") or "disabled",
        last_error=row_value(row, "last_error", "") or "",
        updated_at=row["updated_at"],
        indexed_at=row["indexed_at"],
        last_seen_at=row_value(row, "last_seen_at"),
    )


def normalize_eval_case_type(value: str | None) -> str:
    normalized = (value or "keyword").strip().casefold()
    if normalized in EVAL_CASE_TYPES:
        return normalized
    return "keyword"


def upsert_document_node(conn: sqlite3.Connection, document_id: str, title: str, now: str) -> None:
    node_id = f"document:{document_id}"
    conn.execute(
        """
        INSERT INTO graph_nodes (id, kind, label, document_id, created_at)
        VALUES (?, 'document', ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET label = excluded.label, document_id = excluded.document_id
        """,
        (node_id, title, document_id, now),
    )


def count_paragraphs(conn: sqlite3.Connection, document_id: str) -> int:
    row = conn.execute(
        "SELECT COUNT(*) AS count FROM paragraphs WHERE document_id = ?",
        (document_id,),
    ).fetchone()
    return int(row["count"] if row else 0)


def display_paragraph_title(document_title: str | None, paragraph_title: str | None) -> str:
    doc = (document_title or "").strip() or "未命名文档"
    paragraph = (paragraph_title or "").strip()
    if not paragraph or paragraph == doc:
        return doc
    if paragraph.startswith(f"{doc} /"):
        return paragraph
    return f"{doc} / {paragraph}"


def row_value(row: sqlite3.Row, key: str, default: str | None = None) -> str | None:
    if key not in row.keys():
        return default
    value = row[key]
    return default if value is None else value


def make_document_id(source_type: str, stable_key: str) -> str:
    return hashlib.sha1(f"{source_type}:{stable_key}".encode("utf-8")).hexdigest()


def sha1_text(text: str) -> str:
    return hashlib.sha1(text.encode("utf-8")).hexdigest()


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")
