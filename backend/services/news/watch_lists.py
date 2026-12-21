"""只根据条目结构、可见字段和链接关系归并，不依赖来源网站。"""
from collections import defaultdict
import re
from typing import Annotated
from urllib.parse import parse_qs, urljoin, urlsplit

from bs4 import Tag
from pydantic import Field

LABELS = {"new_item": "新增条目", "title": "标题", "comments": "评论数", "bookmarks": "收藏数",
          "likes": "点赞数", "price": "价格", "published": "发布时间"}
METRICS = tuple(key for key in LABELS if key not in ("new_item", "title"))
CUSTOM = r"field:[\w][\w .()（）%/-]{0,31}"
ListField = Annotated[str, Field(pattern=r"^(?:" + "|".join(LABELS) + "|" + CUSTOM + ")$")]
Row = dict[str, str]
ALIASES = {
    "comments": ("comment", "comments", "commentcount", "replies", "评论", "评论数", "回复数"),
    "bookmarks": ("bookmark", "bookmarks", "saves", "favorites", "收藏", "收藏数", "收藏量"),
    "likes": ("like", "likes", "likecount", "点赞", "点赞数"),
    "price": ("price", "价格", "售价"),
    "published": ("datepublished", "published", "发布时间", "发布日期"),
}


def column_key(name: str) -> str:
    name = name.strip(" ：:")
    for key, names in ALIASES.items():
        if name.casefold() in names:
            return key
    return "field:" + name


def field_name(key: str) -> str:
    return LABELS.get(key, key.removeprefix("field:"))


def fields(rows: list[Row]) -> list[str]:
    return list(dict.fromkeys(k for row in rows for k in row if k in METRICS or re.fullmatch(CUSTOM, k)))[:24]


def _put(row: Row, label: str, value: str) -> None:
    key = column_key(label)
    value = " ".join(value.split())[:100]
    if value and len(row) < 27 and (key in METRICS or re.fullmatch(CUSTOM, key)):
        row.setdefault(key, value)


def _card(anchor: Tag, root: Tag) -> Tag:
    for parent in anchor.parents:
        if parent.name in ("li", "article", "tr") or parent.has_attr("itemscope") or (
            parent.name == "div" and (parent is root or parent.find_next_sibling("div") or parent.find_previous_sibling("div"))
        ):
            # 多个普通链接无法确定字段归属，除非当前链接是明确的标题。
            if len(parent.select("a[href]", limit=2)) == 1 or anchor.find_parent(["h1","h2","h3","h4"]):
                return parent
        if parent is root:
            break
    return anchor


def _card_fields(card: Tag) -> Row:
    result: Row = {}
    for node in card.select('[itemprop],[data-price],time[datetime],[data-label],dt,[aria-label],span,p'):
        label = ""
        value = node.get_text(" ", strip=True)
        if node.name == "dt":
            sibling = node.find_next_sibling()
            if not sibling or sibling.name != "dd":
                continue
            label, value = value, sibling.get_text(" ", strip=True)
        elif node.has_attr("data-price"):
            label, value = "price", str(node["data-price"]) or value
        elif node.name == "time" and node.has_attr("datetime"):
            label, value = "published", str(node["datetime"])
        elif node.get("data-label") or node.get("itemprop"):
            label = str(node.get("data-label") or node["itemprop"])
            value = str(node.get("content") or value)
        elif node.has_attr("aria-label") and re.fullmatch(r"[\d,.%]+", value):
            label = str(node.get("aria-label", ""))
        elif node.name in ("span", "p") and not node.find() and not node.find_parent("a"):
            pair = re.fullmatch(r"([^:：]{1,32})[:：]\s*(.{1,100})", value)
            if pair and pair[1].casefold() not in ("http", "https"):
                label, value = pair[1], pair[2]
        if label and label not in ("name", "url", "image"):
            _put(result, label, value)
    return result


def extract_rows(root: Tag, url: str, limit: int = 3001) -> list[Row]:
    """表格按表头提取，卡片按局部标签提取。无链接表格用第一列标识行。"""
    output: list[Row] = []
    consumed: set[int] = set()
    for table in ([root] if root.name == "table" else root.select("table")):
        head = table.select_one("tr")
        headers = [cell.get_text(" ", strip=True) for cell in head.find_all("th", recursive=False)] if head else []
        if len(headers) < 2:
            continue
        for tr in table.select("tr"):
            cells = tr.find_all(["td", "th"], recursive=False)
            if tr is head or len(cells) != len(headers) or tr.find_parent("table") is not table:
                continue
            link = tr.select_one('a[href]:not([href^="#"])')
            title = (link or cells[0]).get_text(" ", strip=True)
            if not title:
                continue
            row = {"text": title, "url": urljoin(url, link["href"]) if link else "", "id": ""}
            for label, cell in zip(headers, cells):
                if (link and cell.find("a") is link) or (not link and cell is cells[0]):
                    continue
                _put(row, label, cell.get_text(" ", strip=True))
            consumed.add(id(tr))
            output.append(row)
            if len(output) >= limit:
                return output
    for a in root.select("a[href]"):
        if id(a.find_parent("tr")) in consumed or str(a["href"]).startswith("#"):
            continue
        text = a.get_text(" ", strip=True)
        if text:
            output.append({"text": text, "url": urljoin(url, a["href"]), "id": a.get("id",""),
                           **_card_fields(_card(a, root))})
            if len(output) >= limit:
                break
    return output


def _parts(url: str) -> tuple[str, str, str]:
    """返回条目链接、稳定标识和路径类型。保留前端路由使用的片段。"""
    parts = urlsplit(url)
    if parts.fragment.startswith(("/", "!")):
        return url, "", url
    base = url.split("#", 1)[0]
    path = parts.path.rstrip("/")
    leaf = path.rsplit("/", 1)[-1]
    query = parse_qs(parts.query)
    ids = [v[0] for k, v in query.items() if k.casefold() == "id" or k.casefold().endswith("_id")]
    identifier = ids[0] if len(ids) == 1 else leaf if re.fullmatch(r"(?=.*\d)[\w-]+", leaf) else ""
    family = path.removesuffix(leaf) if identifier == leaf else path
    return base, identifier, parts.netloc + family


def _metric(row: Row) -> str:
    if not re.fullmatch(r"[\d,.]+(?:[kKmM万亿])?", row["text"]):
        return ""
    parts = urlsplit(row.get("url", ""))
    hint = parts.fragment or parts.path.rstrip("/").rsplit("/", 1)[-1]
    for token in re.split(r"[\W_]+", hint):
        key = column_key(token)
        if key in METRICS:
            return key
    return ""


def objects(url: str, rows: list[Row]) -> list[Row]:
    """旧快照和新采集共用同一规则。只有同一来源且能唯一关联时才合并跨链接计数。"""
    grouped: dict[str, list[Row]] = defaultdict(list)
    related: list[tuple[Row, str, str, str]] = []
    for row in rows:
        link = row.get("url", "")
        base, identifier, _ = _parts(link)
        metric = _metric(row)
        if metric and (identifier or link != base):
            related.append((row, metric, base, identifier))
            continue
        grouped[base or row.get("id") or row["text"]].append(row)
    output: dict[str, Row] = {}
    by_id: dict[tuple[str, str], list[str]] = defaultdict(list)
    for key, group in grouped.items():
        primary = min(group, key=lambda r: (
            bool(urlsplit(r.get("url", "")).fragment), r["text"].isdigit(), -len(r["text"]), r["text"]
        ))
        item = dict(primary)
        for row in group:
            for field in fields([row]):
                item.setdefault(field, row[field])
        output[key] = item
        link = item.get("url", "")
        _, identifier, _ = _parts(link)
        if identifier and not item["text"].isdigit() and not urlsplit(link).fragment:
            by_id[(urlsplit(link).netloc, identifier)].append(key)
    # 数字链接、导航和帮助页不应作为正文反复进入列表。用真实的重复关联推断主链接类型。
    matched: dict[str, set[str]] = defaultdict(set)
    direct = {base for _, _, base, _ in related if base in output}
    for row, metric, base, identifier in related:
        keys = [base] if base in output else by_id.get((urlsplit(base).netloc, identifier), [])
        if len(keys) > 1:
            keys = [k for k in keys if k in direct]
        if len(keys) != 1 and base == row.get("url"):
            output[base] = dict(row)
        if len(keys) == 1:
            output[keys[0]][metric] = row["text"]
            matched[keys[0]].add(metric)
    families = {_parts(output[k]["url"])[2] for k, labels in matched.items() if len(labels) >= 2}
    if len(families) == 1 and all(_parts(output[k]["url"])[1] for k in matched):
        # 同一选区可能包含不同类型的条目，不能因为其中一类有关联计数就丢弃其余条目。
        owners = {_parts(output[k]["url"])[1] for k in matched}
        hosts = {urlsplit(output[k]["url"]).netloc for k in matched}
        result = []
        for row in output.values():
            link = row.get("url", "")
            base, identifier, family = _parts(link)
            if family not in families and link:
                if len(grouped.get(base, [])) >= max(2, len(owners)):
                    continue
                if urlsplit(link).netloc in hosts and identifier in owners and urlsplit(link).query:
                    continue
                if not identifier and not fields([row]) and urlsplit(link).netloc == urlsplit(url).netloc:
                    continue
            result.append(row)
        return result
    return list(output.values())


def lost_structure(before: list[Row], after: list[Row], selected: list[str] | None) -> bool:
    prior = set(fields(before))
    expected = prior.intersection(selected) if selected else prior
    if selected and expected.difference(fields(after)):
        return True
    if expected and not expected.intersection(fields(after)):
        old = {_parts(row.get("url", ""))[2] for row in before}
        return all(_parts(row.get("url", ""))[2] not in old for row in after)
    return False


def differences(old: Row, new: Row, selected: list[str] | None) -> list[str]:
    changes = []
    for field in selected or ["title", *fields([old, new])]:
        key = "text" if field == "title" else field
        if key == "new_item" or not old.get(key) or not new.get(key) or old[key] == new[key]:
            continue
        changes.append(f"{field_name(field)}：{old[key]} → {new[key]}")
    return changes


def needs_confirmation(previous: dict[str, Row], current: dict[str, Row], selected: list[str] | None) -> bool:
    count = len(previous)
    missing = len(previous.keys() - current.keys())
    changed = sum(key not in previous or bool(differences(previous[key], row, selected))
                  for key, row in current.items())
    return (count >= 8 and missing * 2 >= count) or changed >= 30 or (changed >= 8 and changed * 5 >= count * 2)


def same_sample(previous: dict[str, Row], current: dict[str, Row], selected: list[str] | None) -> bool:
    """复查只要求同一批对象、关注的字段一致，不受顺序和无关计数影响。"""
    if previous.keys() != current.keys():
        return False
    for identity, old in previous.items():
        new = current[identity]
        for field in selected or ["title", *fields([old, new])]:
            key = "text" if field == "title" else field
            if key != "new_item" and old.get(key) != new.get(key):
                return False
    return True
