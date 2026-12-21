"""本地兴趣词库。只保留当前阅读窗口内仍有标题依据的词和别名。"""
import re
import unicodedata
from collections import defaultdict
from typing import Any

Row = dict[str, Any]
_LATIN = re.compile(r"(?<![a-z0-9])[a-z][a-z0-9]*(?:[.+#-][a-z0-9]+)*(?![a-z0-9])", re.I)


def key(text: str) -> str:
    """统一大小写、全半角和排版空白，保留版本号和有意义的符号。"""
    return "".join(unicodedata.normalize("NFKC", text).casefold().split())


def _match(title: str, term: str) -> str:
    left = r"(?<![a-z0-9])" if term[0].isascii() else ""
    right = r"(?![a-z0-9])" if term[-1].isascii() else ""
    pattern = r"\s*".join(map(re.escape, term))
    found = re.search(left + pattern + right, title)
    return found[0] if found else ""


def normalize(samples: list[Row], raw: dict[str, Row], previous: list[Row]) -> tuple[dict[str, Row], list[Row], list[Row]]:
    from services.news.interest import _GENERIC_TOPICS, _tokens
    blocked = {key(w) for w in _GENERIC_TOPICS}
    # 仅标题中的独立专名、作品名和获模型印证的分词可补充漏标。
    titles = {s["hash"]: unicodedata.normalize("NFKC", s["title"]).casefold() for s in samples}
    names: dict[tuple[str, str], str] = {}
    aliases: dict[tuple[str, str], set[str]] = defaultdict(set)
    tokens: dict[str, set[str]] = defaultdict(set)
    spelling: dict[str, str] = {}
    for record in previous:
        k = record["kind"], key(record["name"])
        names.setdefault(k, record["name"])
        aliases[k].update(record["aliases"])
    for s in samples:
        h = s["hash"]
        title = unicodedata.normalize("NFKC", s["title"])
        terms = set(_LATIN.findall(title)) | set(re.findall("《([^《》]{2,24})》", title))
        evidence = [key(t[f]) for t in raw[h].values() for f in ("quote", "name")]
        terms.update(t for t in _tokens(title) if re.fullmatch(r"[一-鿿]{2,12}", t)
                     and any(t in e for e in evidence))
        for term in sorted(terms):
            word = key(term)
            if (len(word) < 2 or word in blocked or len(word) > 24
                    or (word.isascii() and len(word) < 3)):
                continue
            tokens[word].add(h)
            spelling.setdefault(word, term)
        for kind, item in raw[h].items():
            label, quote = key(item["name"]), key(item["quote"])
            k = kind, label
            names.setdefault(k, item["name"])
            if _match(titles[h], quote) and quote not in blocked:
                if quote == label or (len(quote) >= 3 and quote in label and
                                      re.findall(r"\d+", quote) == re.findall(r"\d+", label)):
                    aliases[k].add(quote)
    for word, hits in tokens.items():
        if len(hits) >= 2:
            k = "entity", word
            names.setdefault(k, spelling[word])
            aliases[k].add(word)

    vocab = []
    anchors = []
    lookup: dict[tuple[str, str], set[str]] = defaultdict(set)
    for (kind, label), display in names.items():
        words = sorted(aliases[kind, label] | {label}, key=lambda t: (-len(t), t))
        words = [w for w in words if w and w not in blocked and len(w) >= 2]
        hits = {}
        live = []
        for word in words:
            matched = False
            for h, title in titles.items():
                if phrase := _match(title, word):
                    hits.setdefault(h, phrase)
                    matched = True
            if matched:
                live.append(word)
        if not hits:
            continue
        vocab.append({"kind": kind, "name": display, "aliases": live})
        for word in live:
            lookup[kind, word].add(display)
        if len(hits) >= 2:
            anchors.append({"label": display, "kind": kind, "members": list(hits),
                            "keywords": sorted(set(hits.values())), "confidence": 1.,
                            "evidence": hits})
    axes = {}
    for h, items in raw.items():
        axes[h] = {}
        for kind, item in items.items():
            k = kind, key(item["name"])
            choices = lookup[k]
            name = next(iter(choices)) if len(choices) == 1 else names[k]
            axes[h][kind] = {**item, "name": name}
    return axes, anchors, vocab
