"""本地资讯语义排序共用的 embedding 清理、缓存和打分逻辑。"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from datetime import datetime, timedelta
import math
import re
import sqlite3
import struct
from collections import Counter
from contextlib import closing
from pathlib import Path
from threading import Lock
from typing import Awaitable, Callable

from schemas.knowledge import EmbeddingConfig
from services import storage
from services.news import db
from services.knowledge.embeddings import embed_texts
from services.news.url_utils import article_text


MAX_EMBED_TEXTS_PER_REQUEST = 24
BODY_TEXT_LIMIT = 5_000
TOPIC_TEXT_LIMIT = 300
# 相似度不是概率。要求主题本身足够相关，且与次选有区分度，再应用用户偏好。
_MIN_SIMILARITY = 0.55
_MIN_LEAD = 0.045
_MIN_CONTEXT_SIMILARITY = 0.48
_MIN_SUPPORTED_SIMILARITY = 0.46
_MIN_SPARSE_SIMILARITY = 0.70
_MIN_CONTEXT_EXAMPLES = 8
_CACHE_WRITE_LOCK = Lock()


def body_embedding_text(row: dict[str, object]) -> str:
    """准备正文向量输入，不包含标题、网址或来源信息。"""
    return article_text(row.get("content"))[:BODY_TEXT_LIMIT]


def topic_embedding_text(topic: dict[str, object]) -> str:
    label = str(topic.get("label") or topic.get("key") or "").strip()
    keywords = [str(value).strip() for value in topic.get("keywords", []) if str(value).strip()]
    return re.sub(r"\s+", " ", " ".join([label, *keywords])).strip()[:TOPIC_TEXT_LIMIT]


def model_signature(config: EmbeddingConfig) -> str:
    value = f"{config.baseURL.rstrip('/')}\0{config.model}"
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def embedding_cache_path() -> Path:
    return storage.DATA_DIR / "news_recommendation_evaluations" / "embedding-cache.sqlite3"


def _legacy_cache(cache_path: Path) -> dict[str, list[float]]:
    if not cache_path.exists():
        return {}
    try:
        raw = json.loads(cache_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    if not isinstance(raw, dict):
        return {}
    cache: dict[str, list[float]] = {}
    for key, value in raw.items():
        if isinstance(key, str) and isinstance(value, list):
            try:
                vector = [float(component) for component in value]
            except (TypeError, ValueError):
                continue
            if vector and all(math.isfinite(component) for component in vector):
                cache[key] = vector
    return cache


def _write_vectors(connection: sqlite3.Connection, entries: dict[str, list[float]]) -> None:
    connection.executemany(
        "INSERT OR REPLACE INTO vectors(digest, vector) VALUES (?, ?)",
        ((key, struct.pack(f"<{len(values)}d", *values)) for key, values in entries.items()),
    )


def load_embedding_cache(path: Path | None = None, keys: list[str] | None = None) -> dict[str, list[float]]:
    """只读本批所需向量。首次升级在同一事务导入旧缓存，保留原文件。"""
    path = path or embedding_cache_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(path, timeout=30)) as connection:
        with _CACHE_WRITE_LOCK, connection:
            if not connection.execute("PRAGMA user_version").fetchone()[0]:
                connection.execute("BEGIN IMMEDIATE")
                connection.execute("CREATE TABLE IF NOT EXISTS vectors(digest TEXT PRIMARY KEY, vector BLOB NOT NULL)")
                _write_vectors(connection, _legacy_cache(path.with_suffix(".json")))
                connection.execute("PRAGMA user_version=1")
        result = {}
        requested = list(dict.fromkeys(keys)) if keys is not None else None
        for start in range(0, len(requested) if requested is not None else 1, 500):
            sql = "SELECT digest, vector FROM vectors"
            batch = []
            if requested is not None:
                batch = requested[start:start + 500]
                sql += " WHERE digest IN (" + ",".join("?" for _ in batch) + ")"
            for key, blob in connection.execute(sql, batch):
                if blob and len(blob) % 8 == 0:
                    result[key] = list(struct.unpack(f"<{len(blob) // 8}d", blob))
        return result


def _save_embedding_cache(entries: dict[str, list[float]], path: Path) -> None:
    with closing(sqlite3.connect(path, timeout=30)) as connection, connection:
        _write_vectors(connection, entries)


async def embed_cached(
    config: EmbeddingConfig,
    texts: list[str],
    *,
    embedder: Callable[[EmbeddingConfig, list[str]], Awaitable[list[list[float]]]] | None = None,
    cache_path: Path | None = None,
) -> list[list[float]]:
    """调用配置的 embedding provider，按 provider/model/正文摘要复用本机向量。"""
    if not texts:
        return []
    path = cache_path or embedding_cache_path()
    signature = model_signature(config)
    keys = [
        hashlib.sha256(f"{signature}\0{text}".encode("utf-8")).hexdigest()
        for text in texts
    ]
    cached = await asyncio.to_thread(load_embedding_cache, path, keys)
    result: list[list[float] | None] = [cached.get(key) for key in keys]
    missing: dict[str, tuple[str, list[int]]] = {}
    for index, (key, text) in enumerate(zip(keys, texts, strict=True)):
        if result[index] is None:
            if key not in missing:
                missing[key] = (text, [])
            missing[key][1].append(index)

    call_embedder = embedder or embed_texts
    missing_entries = list(missing.items())
    for offset in range(0, len(missing_entries), MAX_EMBED_TEXTS_PER_REQUEST):
        chunk = missing_entries[offset:offset + MAX_EMBED_TEXTS_PER_REQUEST]
        vectors = await call_embedder(config, [text for _key, (text, _indices) in chunk])
        if len(vectors) != len(chunk):
            raise ValueError("embedding 服务返回的向量数量不匹配")
        new_entries: dict[str, list[float]] = {}
        for (key, (_text, indices)), raw_vector in zip(chunk, vectors, strict=True):
            vector = [float(component) for component in raw_vector]
            if not vector or not all(math.isfinite(component) for component in vector):
                raise ValueError("embedding 服务返回了无效向量")
            new_entries[key] = vector
            for index in indices:
                result[index] = vector
        await asyncio.to_thread(_save_embedding_cache, new_entries, path)

    dimensions = {len(vector) for vector in result if vector is not None}
    if len(dimensions) > 1 or any(vector is None for vector in result):
        raise ValueError("embedding 服务返回的向量维度不一致")
    return [vector for vector in result if vector is not None]


def cosine(left: list[float], right: list[float]) -> float:
    if len(left) != len(right):
        raise ValueError("embedding 向量维度不匹配")
    left_norm = math.sqrt(sum(value * value for value in left))
    right_norm = math.sqrt(sum(value * value for value in right))
    if left_norm <= 0 or right_norm <= 0:
        return 0.0
    return sum(a * b for a, b in zip(left, right, strict=True)) / (left_norm * right_norm)


def topic_strength(score: float) -> float:
    """两路排序共用缓慢趋近上限的强度，保留高分主题间的差距。"""
    magnitude = abs(score)
    return magnitude / (magnitude + 2.5)


def semantic_scores(
    profile_topics: list[dict[str, object]],
    topic_vectors: list[list[float]],
    item_vectors: dict[str, list[float]],
    item_terms: dict[str, set[str]] | None = None,
) -> dict[str, dict[str, object]]:
    if not item_vectors or not profile_topics:
        return {}
    import numpy as np

    def normalized(vectors: list[list[float]] | np.ndarray) -> np.ndarray:
        matrix = np.asarray(vectors, dtype=np.float32)
        norms = np.linalg.norm(matrix, axis=1, keepdims=True)
        norms[norms == 0] = 1
        return matrix / norms

    articles = normalized(list(item_vectors.values()))
    similarities = articles @ normalized(topic_vectors).T
    scores = np.array([float(t.get("score") or 0.) for t in profile_topics])
    scored: dict[str, dict[str, object]] = {
        key: {"positive_score": 0., "negative_penalty": 0., "positive_labels": [], "negative_labels": []}
        for key in item_vectors
    }
    # 正负兴趣各自取最相关的一项。避免高频兴趣以微弱相似度给无关文章加分或降权。
    for positive in (True, False):
        indices = np.flatnonzero(scores > 0 if positive else scores < 0)
        if not len(indices):
            continue
        group = similarities[:, indices]
        winners = group.argmax(axis=1)
        best = group[np.arange(len(group)), winners]
        runner_up = np.partition(group, -2, axis=1)[:, -2] if len(indices) > 1 else 0.
        clear = best - runner_up >= _MIN_LEAD
        qualified = (best >= _MIN_SIMILARITY) & clear
        if positive and item_terms is not None and len(articles) >= 50:
            # 只用明确提到该主题的其他文章校验语义联想，减去语料均值以削弱共同文风。
            # 直接命中的文章不参加自身校验，仍走原有的相似度门槛。
            centered = normalized(articles - articles.mean(axis=0))
            terms = [item_terms.get(key, set()) for key in item_vectors]
            # 相关主题中反复共同出现的实体可以辅助判断，如赛事报道中的参赛队伍。
            entities = {str(word) for idx in indices for word in profile_topics[idx].get("keywords", [])
                        if len(str(word)) >= 3}
            for column, topic_index in enumerate(indices):
                winners_here = (winners == column) & clear & (best >= _MIN_SUPPORTED_SIMILARITY)
                if not winners_here.any():
                    continue
                words = set(profile_topics[topic_index].get("keywords", []))
                mentions = np.array([not words.isdisjoint(tokens) for tokens in terms])
                inferred = winners_here & ~mentions
                if not inferred.any():
                    continue
                if mentions.sum() < _MIN_CONTEXT_EXAMPLES:
                    qualified[inferred] = best[inferred] >= _MIN_SPARSE_SIMILARITY
                    continue
                examples = centered[mentions]
                center = normalized(examples.mean(axis=0, keepdims=True))[0]
                context = centered[inferred] @ center
                supported = context >= _MIN_CONTEXT_SIMILARITY
                # 边界样本需有同主题文章中重复出现的关联实体，或接近至少两篇具体报道。
                borderline = np.flatnonzero((context >= 0.35) & ~supported)
                if len(borderline):
                    positions = np.flatnonzero(inferred)[borderline]
                    related = Counter(word for j in np.flatnonzero(mentions) for word in entities & terms[j])
                    common = {word for word, count in related.items() if count >= 2}
                    nearest = centered[positions] @ examples[:256].T
                    supported[borderline] = (np.partition(nearest, -2, axis=1)[:, -2] >= 0.38) | np.array(
                        [not common.isdisjoint(terms[j]) for j in positions]
                    )
                qualified[inferred] = supported
        for i, item_id in enumerate(item_vectors):
            if not qualified[i]:
                continue
            index = indices[winners[i]]
            topic = profile_topics[index]
            label = str(topic.get("label") or topic.get("key") or "")
            contribution = float(best[i]) * topic_strength(scores[index])
            if positive:
                scored[item_id].update(positive_score=contribution, positive_labels=[label])
            else:
                scored[item_id].update(negative_penalty=0.72 * contribution, negative_labels=[label])
    return scored


def reading_examples(now, effective_events, preferences):
    """只使用获准处理的资讯内容，排除浏览记录、监控和被屏蔽的内容。"""
    policy = db.background_policy()
    if policy == "off":
        return []
    start = now - timedelta(days=90)
    if policy != "all":
        start = max(start, datetime.fromisoformat(policy))
    weights = {"saved_note": 1., "like": 1., "reader_deep_read": .8, "reader_read": .55,
               "open_original": .45, "not_interested": -1., "less_like_this": -.7}
    examples = {}
    ignored = [p["value"].casefold() for p in preferences if p["action"] in {"block", "ignore"}]
    for event in effective_events:
        weight = weights.get(event["event_type"])
        key = event.get("news_item_id")
        if not key or not weight or event["origin"] != "reader" or event.get("source_type") == "web_monitor":
            continue
        seen = datetime.fromisoformat(event["occurred_at"].replace("Z", "+00:00"))
        if not start <= seen <= now:
            continue
        text = article_text(event.get("linked_item_content"))[:500]
        if len(text) < 24 or any(t in (str(event.get("linked_item_title")) + text).casefold() for t in ignored):
            continue
        value = weight * 0.5 ** ((now - seen).total_seconds() / (30 * 86400))
        if key not in examples or abs(value) > abs(examples[key][1]):
            examples[key] = (text, value)
    return sorted(((k, *v) for k, v in examples.items()), key=lambda r: -abs(r[2]))[:40]


def blend_readings(scored, items, examples, vectors):
    """相似文章的反馈只对足够接近的候选生效，不用自身预测自身。"""
    import numpy as np
    def unit(values):
        x = np.asarray(values, dtype=np.float32)
        return x / np.maximum(np.linalg.norm(x, axis=1, keepdims=True), 1e-9)

    similarity = unit(list(items.values())) @ unit(vectors).T
    weights = np.asarray([e[2] for e in examples])
    signals = np.clip((similarity - .56) / .34, 0, 1) * weights
    positions = {key: i for i, key in enumerate(items)}
    for j, (key, _, _) in enumerate(examples):
        if key in positions:
            signals[positions[key], j] = 0
    for key, high, low in zip(items, signals.max(axis=1), signals.min(axis=1), strict=True):
        bonus = max(0., float(high)) * .42
        penalty = max(0., -float(low)) * .65
        if bonus or penalty:
            entry = scored.setdefault(key, {"positive_labels": [], "negative_labels": []})
            entry["reading_delta"] = bonus - penalty
            entry["positive_score"] = entry.get("positive_score", 0.) + bonus
            entry["negative_penalty"] = entry.get("negative_penalty", 0.) + penalty


async def scores_for_candidates(
    config: EmbeddingConfig,
    profile_topics: list[dict[str, object]],
    candidates: list[dict[str, object]],
    *,
    item_terms: dict[str, set[str]] | None = None,
    examples: list | None = None,
    embedder: Callable[[EmbeddingConfig, list[str]], Awaitable[list[list[float]]]] | None = None,
) -> dict[str, dict[str, object]]:
    topic_pairs = [
        (topic, topic_embedding_text(topic))
        for topic in profile_topics
        if topic_embedding_text(topic)
    ]
    item_texts: dict[str, str] = {}
    for row in candidates:
        item_id = str(row.get("id") or "")
        if not item_id:
            continue
        text = body_embedding_text(row)
        if text:
            item_texts[item_id] = text
    if not item_texts or not (topic_pairs or examples):
        return {}
    topic_vectors = await embed_cached(
        config, [text for _topic, text in topic_pairs], embedder=embedder
    )
    item_ids = list(item_texts)
    item_vectors = await embed_cached(
        config, [item_texts[item_id] for item_id in item_ids], embedder=embedder
    )
    scored = await asyncio.to_thread(
        semantic_scores,
        [topic for topic, _text in topic_pairs],
        topic_vectors,
        dict(zip(item_ids, item_vectors, strict=True)),
        item_terms,
    )
    if examples:
        try:
            vectors = await embed_cached(config, [e[1] for e in examples], embedder=embedder)
            await asyncio.to_thread(blend_readings, scored, dict(zip(item_ids, item_vectors)), examples, vectors)
        except Exception as error:
            logging.getLogger(__name__).warning("阅读偏好向量暂不可用 (%s)", type(error).__name__)
    return scored
