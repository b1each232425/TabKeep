"""浏览时只匹配标题和网址。主动收藏时在本机逐段比对，不调用模型。"""
import re
from collections import Counter, defaultdict
from pathlib import Path
from urllib.parse import urlsplit

from schemas.page_knowledge import PageKnowledge, PageKnowledgeRequest, PageMatch, Passage
from services import storage
from services.knowledge import db
from services.knowledge.cjk import segment_for_fts
from services.news import db as news
from services.note.collection import canonical

_IGNORE = set("https http com github www the for and with how this that 什么 如何 一个 以及 使用 关于 通过 可以 我们 文章 教程 首页".split())


def keywords(text: str) -> list[str]:
    # 用迭代器保留英文单词和中文连续双字词的原始顺序。
    return [w for m in re.finditer(r"[a-z][a-z0-9_]{1,}|(?=([\u3400-\u9fff]{2}))", text.casefold())
            if (w := m[1] or m[0]) not in _IGNORE]


def split_blocks(text: str) -> list[Passage]:
    result: list[Passage] = []
    lines: list[str] = []
    fence = ""

    def flush() -> None:
        if lines:
            result.append(Passage(text="\n".join(lines)))
            lines.clear()

    for line in text.splitlines():
        token = line.strip()
        if fence:
            lines.append(line)
            if token.startswith(fence) and not token.strip(fence[0]):
                fence = ""
                flush()
        elif marker := re.match(r"^(\x60{3,}|~{3,})", token):
            flush()
            fence = marker[1]
            lines.append(line)
        elif not token:
            flush()
        elif re.match(r"^#{1,6}\s", line):
            flush()
            result.append(Passage(text=line, heading=True))
        else:
            lines.append(line)
    flush()
    return result


def _blocked(host: str) -> bool:
    if not news.get_db_path().exists():
        return False
    from services.history_archive import policy
    with news.connect() as conn:
        _, blocked = policy(conn)
    return any(host == site or host.endswith("." + site) for site in blocked)


def _append_target(path: str, note_id: str, source: str) -> str:
    config = storage.get_note_adapter()
    if not config or config.provider != "obsidian" or not config.vault or config.defaultTargetDoc:
        return ""
    raw = path if source == "markdown" else note_id if source == "tabkeep_note" else ""
    if not raw.lower().endswith(".md"):
        return ""
    try:
        root = Path(config.vault).expanduser().resolve()
        file = (root / raw).resolve(strict=True)
        if file.is_file() and file.is_relative_to(root):
            return file.relative_to(root).as_posix()
    except (OSError, ValueError, RuntimeError):
        pass
    return ""


def _suggest_changes(passages: list[Passage], candidates: list[tuple[str, str]]) -> None:
    # 仅提示文字高度相似的段落，不用近似度决定跳过保存。
    def grams(text: str) -> set[str]:
        text = text[:1500].casefold()
        return {text[i:i+3] for i in range(len(text)-2)}

    index: dict[str, list[int]] = defaultdict(list)
    lengths = []
    for i, (_, text) in enumerate(candidates):
        tokens = grams(text)
        lengths.append(len(tokens))
        for token in tokens:
            index[token].append(i)
    for part in passages:
        if part.heading or part.coveredBy or len(part.text) < 12:
            continue
        tokens = grams(part.text)
        counts = Counter(i for t in tokens for i in index.get(t, ()))
        if counts:
            score, best = max((2*n / (len(tokens)+lengths[i]), i) for i, n in counts.items())
            if score >= 0.68:
                part.similarBy, previous = candidates[best]
                part.previous = previous[:700]


def inspect_page(req: PageKnowledgeRequest) -> PageKnowledge:
    if not storage.get_knowledge_config().enabled:
        return PageKnowledge(state="disabled")
    try:
        parsed = urlsplit(req.url)
        if parsed.scheme not in ("http", "https") or parsed.username is not None or not parsed.hostname:
            return PageKnowledge(state="excluded")
        if _blocked(parsed.hostname.lower().rstrip(".")):
            return PageKnowledge(state="excluded")
    except ValueError:
        return PageKnowledge(state="excluded")
    if not db.DB_PATH.exists():
        return PageKnowledge(state="empty")
    passages = split_blocks(req.content)
    pending = {p.text for p in passages if not p.heading}
    candidates: list[tuple[str, str]] = []
    covered: dict[str, str] = {}
    excerpts: dict[str, str] = {}
    titles = set(keywords(req.title))
    common = Counter(keywords(req.content[:12000]))
    keys = list(dict.fromkeys(keywords(req.title)))[:18] + [k for k, _ in common.most_common(12)]
    query = " OR ".join('"' + segment_for_fts(k).strip() + '"' for k in dict.fromkeys(keys))
    scores: dict[str, float] = {}
    same: set[str] = set()
    page = canonical(req.url)
    with db.connection() as conn:
        if not conn.execute("SELECT 1 FROM sqlite_master WHERE name='documents'").fetchone():
            return PageKnowledge(state="empty")
        docs = {row["id"]: row for row in conn.execute(
            "SELECT id,title,source_type,url,path,note_id FROM documents WHERE index_status!='error'")}
        if not docs:
            return PageKnowledge(state="empty")
        for doc, row in docs.items():
            url = row["url"] or ""
            if url.startswith(("https://", "http://")) and canonical(url) == page:
                same.add(doc)
            overlap = titles.intersection(keywords(row["title"]))
            if len(overlap) >= 2 or any(len(w) >= 3 for w in overlap):
                scores[doc] = len(overlap) * 3 / max(1, len(titles))
        if query:
            for row in conn.execute("""SELECT c.document_id,c.content FROM chunk_fts
                    JOIN chunks c ON c.id=chunk_fts.chunk_id WHERE chunk_fts MATCH ?
                    ORDER BY bm25(chunk_fts) LIMIT 50""", (query,)):
                doc = row["document_id"]
                if doc not in docs or doc in excerpts:
                    continue
                overlap = set(keys).intersection(keywords(row["content"]))
                if len(overlap) >= 3 or any(len(w) >= 5 and w in titles for w in overlap):
                    scores[doc] = scores.get(doc, 0) + len(overlap) / len(set(keys))
                    excerpts[doc] = row["content"]
        if pending:
            # 仅完整段落的原文一致才可跳过。保留标点、数字、代码缩进和大小写。
            related = same | set(sorted(scores, key=lambda k: scores[k], reverse=True)[:10])
            for row in conn.execute("SELECT document_id,content FROM paragraphs ORDER BY rowid DESC"):
                doc = row["document_id"]
                if doc not in docs:
                    continue
                for old in split_blocks(row["content"]):
                    key = old.text
                    if doc in related and not old.heading and len(key) >= 12 and len(candidates) < 250:
                        candidates.append((docs[doc]["title"], key))
                    if key in pending and not old.heading:
                        pending.remove(key)
                        covered[key] = doc
                        excerpts[doc] = old.text
                if not pending:
                    break
        counts = Counter(covered.values())
        best = sorted(set(scores) | same | set(counts),
                      key=lambda d: (d in same, counts[d], scores.get(d, 0), d), reverse=True)[:5]
        matches = []
        for doc in best:
            row = docs[doc]
            if doc not in excerpts:
                hit = conn.execute("SELECT content FROM paragraphs WHERE document_id=? ORDER BY paragraph_index LIMIT 1",
                                   (doc,)).fetchone()
                excerpts[doc] = hit[0] if hit else ""
            url = row["url"] or ""
            matches.append(PageMatch(
                id=doc, title=row["title"], source=row["source_type"], excerpt=excerpts[doc][:700],
                url=url if url.startswith(("https://", "http://")) else "",
                target=_append_target(row["path"] or "", row["note_id"] or "", row["source_type"]) if passages else "",
                reason="同一网页" if doc in same else "包含相同段落" if counts[doc] else "主题相关"))
    for passage in passages:
        if not passage.heading and (doc := covered.get(passage.text)):
            passage.coveredBy = docs[doc]["title"] or "已有笔记"
    if pending and candidates:
        _suggest_changes(passages, candidates)
    return PageKnowledge(matches=matches, passages=passages)
