from __future__ import annotations

import asyncio
import unicodedata
from collections.abc import Awaitable, Callable

from schemas.knowledge import (
    KnowledgeCitation,
    KnowledgeCitationSource,
    KnowledgeHitTestItem,
    KnowledgeHitTestResponse,
    KnowledgeSearchResponse,
)
from services import storage
from services.knowledge import db, vector_store
from services.knowledge.embeddings import embed_texts, embedding_config_ready
from services.knowledge.query_normalization import normalize_query
from services.knowledge.rerank import rerank_citations, rerank_config_from_embedding, rerank_config_ready
from logger import logger

VALID_SEARCH_MODES = {"fts", "vector", "hybrid"}
RRF_K = 60
QueryRewriter = Callable[[], Awaitable[str | None]]
QueryRewriteObserver = Callable[[str, str], None]


async def search_knowledge(
    query: str,
    limit: int = 8,
    *,
    query_rewriter: QueryRewriter | None = None,
    use_rewritten_query_for_rerank: bool = False,
) -> KnowledgeSearchResponse:
    clean_query = query.strip()
    if not clean_query:
        return KnowledgeSearchResponse(ok=False, query=query, sourceMode="fts", error="请输入搜索内容")
    retrieval_query = normalize_query(clean_query, db.get_fts_correction_candidates)
    if not retrieval_query:
        return KnowledgeSearchResponse(ok=False, query=clean_query, sourceMode="fts", error="请输入搜索内容")

    limit = max(1, min(limit, 20))
    config = storage.get_knowledge_config()
    rerank_config = rerank_config_from_embedding(config.embedding)
    candidate_limit = max(limit, min(int(rerank_config.topN or 20), 50)) if rerank_config_ready(rerank_config) else limit
    vector_available = embedding_config_ready(config.embedding) and vector_store.availability()[0]
    vector_query = retrieval_query
    if query_rewriter and vector_available:
        async def run_query_rewriter() -> str | None:
            try:
                return await query_rewriter()
            except Exception as exc:
                logger.warning(f"查询改写失败，回退原查询: {type(exc).__name__}")
                return None

        rewrite_task = asyncio.create_task(run_query_rewriter())
        try:
            fts_items = await asyncio.to_thread(db.search_fts, retrieval_query, candidate_limit * 2)
            rewritten_query = await rewrite_task
        finally:
            if not rewrite_task.done():
                rewrite_task.cancel()
        if rewritten_query:
            normalized_rewrite = normalize_query(rewritten_query, db.get_fts_correction_candidates)
            if normalized_rewrite:
                vector_query = normalized_rewrite
    else:
        fts_items = db.search_fts(retrieval_query, candidate_limit * 2)

    vector_items: list[KnowledgeCitation] = []
    vector_used = False

    if vector_available:
        try:
            vectors = await embed_texts(config.embedding, [vector_query])
            vector_rows = vector_store.search(vectors[0], candidate_limit * 2)
            vector_items = vector_rows_to_citations(vector_rows)
            vector_used = bool(vector_items)
        except Exception as exc:
            logger.warning(f"向量检索失败，回退 FTS: {type(exc).__name__}")

    merged = rrf_merge(fts_items, vector_items, candidate_limit * 3)
    rerank_used = False
    rerank_message = None
    if rerank_config_ready(rerank_config) and merged:
        try:
            rerank_query = vector_query if use_rewritten_query_for_rerank else retrieval_query
            reranked = await rerank_citations(rerank_config, rerank_query, merged)
            merged = reranked.items
            rerank_used = reranked.used
            rerank_message = reranked.message
        except Exception as exc:
            diagnostic = f"Rerank 失败，已使用 RRF 排序: {type(exc).__name__}"
            rerank_message = f"{diagnostic}: {exc}"
            logger.warning(diagnostic)
    merged = deduplicate_citations(merged)
    source_mode = "hybrid" if vector_used and fts_items else "vector" if vector_used else "fts"
    return KnowledgeSearchResponse(
        ok=True,
        query=clean_query,
        sourceMode=source_mode,
        items=merged[:limit],
        rerankUsed=rerank_used,
        rerankMessage=rerank_message,
    )


async def hit_test_knowledge(
    query: str,
    limit: int = 8,
    search_mode: str = "hybrid",
    min_score: float = 0,
    corpus_profile: str = "notes",
    *,
    query_rewriter: QueryRewriter | None = None,
    query_rewrite_observer: QueryRewriteObserver | None = None,
) -> KnowledgeHitTestResponse:
    clean_query = query.strip()
    normalized_mode = normalize_search_mode(search_mode)
    if not clean_query:
        return KnowledgeHitTestResponse(
            ok=False,
            query=query,
            searchMode=normalized_mode,
            sourceMode="fts",
            error="请输入搜索内容",
        )

    limit = max(1, min(limit, 50))
    min_score = max(0, float(min_score or 0))
    if corpus_profile not in {"notes", "rgb"}:
        return KnowledgeHitTestResponse(
            ok=False,
            query=clean_query,
            searchMode=normalized_mode,
            sourceMode="fts",
            error=f"未知的检索语料: {corpus_profile}",
        )
    rgb_corpus = None
    if corpus_profile == "rgb":
        from services.knowledge import rgb_benchmark

        rgb_corpus = rgb_benchmark
    term_lookup = rgb_corpus.get_fts_correction_candidates if rgb_corpus else db.get_fts_correction_candidates
    retrieval_query = normalize_query(clean_query, term_lookup)
    if not retrieval_query:
        return KnowledgeHitTestResponse(
            ok=False,
            query=clean_query,
            searchMode=normalized_mode,
            sourceMode="fts",
            error="请输入搜索内容",
        )

    config = storage.get_knowledge_config()
    if rgb_corpus:
        vector_ok = rgb_corpus.vector_index_available()
        vector_message = None if vector_ok else "RGB 向量索引尚未构建"
    else:
        vector_ok, vector_message = vector_store.availability()
    vector_ready = embedding_config_ready(config.embedding) and vector_ok
    if not embedding_config_ready(config.embedding):
        vector_message = "Embedding 未配置或未启用"

    rerank_config = rerank_config_from_embedding(config.embedding)
    rerank_ready = rerank_config_ready(rerank_config)
    candidate_limit = max(limit, min(int(rerank_config.topN or 20), 50)) if rerank_ready else limit
    query_rewrite_attempted = False
    query_rewrite_used = False
    vector_query = retrieval_query

    def search_fts() -> list[db.FtsSearchHit]:
        return (
            rgb_corpus.search_fts_hits(retrieval_query, candidate_limit * 3)
            if rgb_corpus
            else db.search_fts_hits(retrieval_query, candidate_limit * 3)
        )

    can_rewrite_query = bool(
        query_rewriter
        and vector_ready
        and normalized_mode in {"vector", "hybrid"}
    )
    if normalized_mode in {"fts", "hybrid"}:
        if can_rewrite_query:
            fts_task = asyncio.create_task(asyncio.to_thread(search_fts))
        else:
            fts_hits = search_fts()
    else:
        fts_hits = []

    if can_rewrite_query and query_rewriter:
        query_rewrite_attempted = True

        async def run_query_rewriter() -> str | None:
            try:
                return await query_rewriter()
            except Exception as exc:
                logger.warning(f"查询改写失败，回退原查询: {type(exc).__name__}")
                return None

        rewrite_task = asyncio.create_task(run_query_rewriter())
        try:
            if normalized_mode == "hybrid":
                fts_hits, rewritten_query = await asyncio.gather(fts_task, rewrite_task)
            else:
                rewritten_query = await rewrite_task
        finally:
            if not rewrite_task.done():
                rewrite_task.cancel()
        if rewritten_query:
            normalized_rewrite = normalize_query(rewritten_query, term_lookup)
            if normalized_rewrite and normalized_rewrite != retrieval_query:
                vector_query = normalized_rewrite
                query_rewrite_used = True
                if query_rewrite_observer:
                    query_rewrite_observer(retrieval_query, normalized_rewrite)

    vector_rows: list[dict] = []
    vector_error: str | None = None
    if normalized_mode in {"vector", "hybrid"}:
        if vector_ready:
            try:
                vectors = await embed_texts(config.embedding, [vector_query])
                vector_rows = (
                    rgb_corpus.search_vectors(vectors[0], candidate_limit * 3)
                    if rgb_corpus
                    else vector_store.search(vectors[0], candidate_limit * 3)
                )
            except Exception as exc:
                diagnostic = f"向量检索失败: {type(exc).__name__}"
                vector_error = f"{diagnostic}: {exc}"
                logger.warning(diagnostic)
        elif normalized_mode == "vector":
            return KnowledgeHitTestResponse(
                ok=False,
                query=clean_query,
                searchMode=normalized_mode,
                sourceMode="vector",
                vectorAvailable=False,
                vectorMessage=vector_message,
                queryRewriteAttempted=query_rewrite_attempted,
                queryRewriteUsed=query_rewrite_used,
                error=vector_message or "向量检索不可用",
            )

    candidates: dict[str, dict] = {}
    for rank, hit in enumerate(fts_hits, start=1):
        item = candidates.setdefault(citation_key(hit.citation), {"citation": hit.citation, "rrf": 0.0})
        fts_score = 1 / rank
        if item.get("ftsRank") is None:
            item["ftsRank"] = rank
            item["ftsScore"] = fts_score
            item["ftsRawRank"] = hit.raw_rank
        item["rrf"] = float(item["rrf"]) + 1 / (RRF_K + rank)

    vector_citations = (
        rgb_corpus.vector_rows_to_citation_map(vector_rows)
        if rgb_corpus
        else vector_rows_to_citation_map(vector_rows)
    )
    for rank, row in enumerate(vector_rows, start=1):
        chunk_id = str(row.get("chunk_id", ""))
        citation = vector_citations.get(chunk_id)
        if not citation:
            continue
        item = candidates.setdefault(citation_key(citation), {"citation": citation, "rrf": 0.0})
        distance = row.get("_distance")
        vector_score = 1 / (1 + float(distance)) if distance is not None else 1 / rank
        if item.get("vectorRank") is None:
            item["vectorRank"] = rank
            item["vectorScore"] = vector_score
            item["vectorDistance"] = float(distance) if distance is not None else None
        item["rrf"] = float(item["rrf"]) + 1 / (RRF_K + rank)

    ranked = sorted(
        candidates.values(),
        key=lambda item: (
            -float(item["rrf"]),
            item.get("ftsRank") or 999999,
            item.get("vectorRank") or 999999,
            item["citation"].title.lower(),
        ),
    )

    result_items: list[KnowledgeHitTestItem] = []
    for item in ranked:
        best_score = max(float(item.get("ftsScore") or 0), float(item.get("vectorScore") or 0))
        if best_score < min_score:
            continue
        citation: KnowledgeCitation = item["citation"]
        matched_by = []
        if item.get("ftsRank") is not None:
            matched_by.append("fts")
        if item.get("vectorRank") is not None:
            matched_by.append("vector")
        citation_payload = citation.model_dump()
        citation_payload["score"] = round(float(item["rrf"]), 6)
        result_items.append(
            KnowledgeHitTestItem(
                **citation_payload,
                rank=len(result_items) + 1,
                matchedBy=matched_by,
                ftsRank=item.get("ftsRank"),
                ftsScore=_round_optional(item.get("ftsScore")),
                ftsRawRank=_round_optional(item.get("ftsRawRank")),
                vectorRank=item.get("vectorRank"),
                vectorScore=_round_optional(item.get("vectorScore")),
                vectorDistance=_round_optional(item.get("vectorDistance")),
                rrfScore=round(float(item["rrf"]), 6),
                rrfRank=len(result_items) + 1,
            )
        )

    rerank_used = False
    rerank_message = None
    if rerank_ready and result_items:
        try:
            reranked = await rerank_citations(rerank_config, retrieval_query, result_items)
            rerank_used = reranked.used
            rerank_message = reranked.message
            if reranked.used:
                result_items = [
                    KnowledgeHitTestItem(
                        **item.model_dump(exclude={"rank", "matchedBy"}),
                        rank=index,
                        matchedBy=[*item.matchedBy, "rerank"] if "rerank" not in item.matchedBy else item.matchedBy,
                    )
                    for index, item in enumerate(reranked.items, start=1)
                ]
        except Exception as exc:
            diagnostic = f"Rerank 失败，已使用 RRF 排序: {type(exc).__name__}"
            rerank_message = f"{diagnostic}: {exc}"
            logger.warning(diagnostic)

    deduplicated = deduplicate_citations(result_items)
    result_items = [
        KnowledgeHitTestItem(
            **item.model_dump(exclude={"rank"}),
            rank=index,
        )
        for index, item in enumerate(deduplicated, start=1)
    ]
    result_items = result_items[:limit]

    source_mode = "hybrid" if any("fts" in item.matchedBy for item in result_items) and any(
        "vector" in item.matchedBy for item in result_items
    ) else "vector" if any("vector" in item.matchedBy for item in result_items) else "fts"
    return KnowledgeHitTestResponse(
        ok=True,
        query=clean_query,
        searchMode=normalized_mode,
        sourceMode=source_mode,
        items=result_items,
        vectorAvailable=vector_ready,
        vectorMessage=vector_error or vector_message,
        rerankUsed=rerank_used,
        rerankMessage=rerank_message,
        queryRewriteAttempted=query_rewrite_attempted,
        queryRewriteUsed=query_rewrite_used,
    )


def vector_rows_to_citations(rows: list[dict]) -> list[KnowledgeCitation]:
    chunk_ids = [str(row.get("chunk_id", "")) for row in rows if row.get("chunk_id")]
    details = db.get_chunks_by_ids(chunk_ids)
    items: list[KnowledgeCitation] = []
    for index, row in enumerate(rows):
        chunk_id = str(row.get("chunk_id", ""))
        item = details.get(chunk_id)
        if not item:
            continue
        distance = row.get("_distance")
        item.score = 1 / (1 + float(distance)) if distance is not None else 1 / (1 + index)
        items.append(item)
    return items


def vector_rows_to_citation_map(rows: list[dict]) -> dict[str, KnowledgeCitation]:
    chunk_ids = [str(row.get("chunk_id", "")) for row in rows if row.get("chunk_id")]
    details = db.get_chunks_by_ids(chunk_ids)
    items: dict[str, KnowledgeCitation] = {}
    for index, row in enumerate(rows):
        chunk_id = str(row.get("chunk_id", ""))
        item = details.get(chunk_id)
        if not item:
            continue
        distance = row.get("_distance")
        item.score = 1 / (1 + float(distance)) if distance is not None else 1 / (1 + index)
        items[chunk_id] = item
    return items


def rrf_merge(
    fts_items: list[KnowledgeCitation],
    vector_items: list[KnowledgeCitation],
    limit: int,
) -> list[KnowledgeCitation]:
    by_id: dict[str, KnowledgeCitation] = {}
    scores: dict[str, float] = {}
    for source in (fts_items, vector_items):
        for rank, item in enumerate(source, start=1):
            key = citation_key(item)
            by_id.setdefault(key, item)
            scores[key] = scores.get(key, 0) + 1 / (RRF_K + rank)
    ranked = sorted(by_id.values(), key=lambda item: scores.get(citation_key(item), 0), reverse=True)
    for item in ranked:
        item.score = round(scores.get(citation_key(item), 0), 6)
    return ranked[:limit]


def deduplicate_citations(items: list[KnowledgeCitation]) -> list[KnowledgeCitation]:
    """Collapse identical paragraph contexts while preserving every source reference."""
    unique: list[KnowledgeCitation] = []
    positions: dict[tuple[str, str], int] = {}

    for item in items:
        key = citation_context_key(item)
        if key is None:
            unique.append(item)
            continue

        position = positions.get(key)
        if position is None:
            positions[key] = len(unique)
            unique.append(item)
            continue

        primary = unique[position]
        sources = list(primary.duplicateSources)
        source_keys = {citation_source_key(source) for source in sources}
        primary_key = citation_source_key(primary)
        source = citation_source(item)
        source_key = citation_source_key(source)
        if source_key != primary_key and source_key not in source_keys:
            sources.append(source)
            source_keys.add(source_key)
        for alternate in item.duplicateSources:
            alternate_key = citation_source_key(alternate)
            if alternate_key != primary_key and alternate_key not in source_keys:
                sources.append(alternate)
                source_keys.add(alternate_key)
        unique[position] = primary.model_copy(update={"duplicateSources": sources})

    return unique


def citation_context_key(item: KnowledgeCitation) -> tuple[str, str] | None:
    content = normalize_exact_text(item.content)
    title = normalize_exact_text(item.title)
    if not content:
        return None
    return title, content


def normalize_exact_text(value: str | None) -> str:
    return " ".join(unicodedata.normalize("NFKC", value or "").split())


def citation_source(item: KnowledgeCitation) -> KnowledgeCitationSource:
    return KnowledgeCitationSource(
        documentId=item.documentId,
        paragraphId=item.paragraphId,
        chunkId=item.chunkId,
        title=item.title,
        paragraphTitle=item.paragraphTitle,
        sourceType=item.sourceType,
        url=item.url,
        path=item.path,
    )


def citation_source_key(item: KnowledgeCitation | KnowledgeCitationSource) -> tuple[str, str, str]:
    paragraph_id = item.paragraphId or ""
    return item.documentId, paragraph_id, "" if paragraph_id else item.chunkId


def normalize_search_mode(search_mode: str | None) -> str:
    mode = (search_mode or "hybrid").strip().lower()
    return mode if mode in VALID_SEARCH_MODES else "hybrid"


def _round_optional(value: object) -> float | None:
    if value is None:
        return None
    return round(float(value), 6)


def citation_key(item: KnowledgeCitation) -> str:
    return item.paragraphId or item.chunkId
