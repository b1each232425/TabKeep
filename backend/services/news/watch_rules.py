"""把重复的页面结构编码为可选列。模型只分配列的用途，路径由本地生成。"""
from __future__ import annotations

import re
from collections import defaultdict
from copy import deepcopy
from dataclasses import dataclass
from typing import Annotated, Any, Literal
from urllib.parse import urljoin

from bs4 import BeautifulSoup, NavigableString, Tag
from fastapi import HTTPException
from pydantic import BaseModel, Field

from services.news.watch_lists import ListField, Row, column_key

# 每段只匹配直接子元素，冒号后的数字为同类元素的序号，从 1 开始。
Step = Annotated[str, Field(pattern=r"^[a-z][a-z0-9-]{0,39}(\.[a-zA-Z0-9_-]{1,48}){0,2}(:[1-9][0-9]{0,3})?$")]
Path = Annotated[list[Step], Field(max_length=24)]


class StructureLost(HTTPException):
    def __init__(self) -> None:
        super().__init__(400, "未找到原来的条目或字段，请重新分析监控范围。")


class Column(BaseModel):
    path: Path
    adjacent: bool = False
    basis: Literal["", "label", "pending", "user", "vision"] = ""


class ListRule(BaseModel):
    parent: Path
    item: Step
    title: Column
    link: Column | None = None
    nested: bool = False
    prefix: str = Field(default="", max_length=32)
    title_label: str = Field(default="", max_length=32)
    metrics: dict[ListField, Column] = Field(default_factory=dict, max_length=12)


@dataclass
class Pattern:
    parent: list[str]
    item: str
    columns: dict[str, Column]
    description: dict[str, Any]
    scope: str
    items: list[Tag]
    nested: bool


def _classes(node: Tag) -> list[str]:
    return [c for c in node.get("class", []) if re.fullmatch(r"[a-zA-Z0-9_-]{1,48}", c)][:2]


def _step(node: Tag) -> str:
    return ".".join([node.name, *_classes(node)])


def _children(root: Tag, step: str, nested: bool = False) -> list[Tag]:
    token, _, pos = step.partition(":")
    tag, *classes = token.split(".")
    matches = [x for x in root.find_all(tag, recursive=nested)
               if all(c in x.get("class", []) for c in classes)]
    return matches[int(pos)-1:int(pos)] if pos else matches


def _path(root: Tag, node: Tag) -> list[str]:
    steps = []
    while node is not root:
        # 唯一的行标题常用不同样式表示置顶、已读或锁定状态。
        step = "th" if node.name == "th" and len(_children(node.parent, "th")) == 1 else _step(node)
        siblings = _children(node.parent, step)
        if len(siblings) > 1:
            step += ":" + str(next(i for i, sibling in enumerate(siblings, 1) if sibling is node))
        steps.append(step)
        node = node.parent
    return steps[::-1]


def _one(root: Tag | None, path: list[str]) -> Tag | None:
    for step in path:
        if root is None:
            return None
        found = _children(root, step)
        root = found[0] if len(found) == 1 else None
    return root


def _value(node: Tag) -> str:
    if node.find("svg") and not node.has_attr("datetime") and not node.has_attr("data-price"):
        return " ".join(" ".join(s for s in node.strings if not s.find_parent("svg")).split())
    return " ".join(str(node.get("datetime") or node.get("data-price") or
                        node.get_text(" ", strip=True)).split())


def _field(row: Tag, column: Column) -> Tag | None:
    return _one(row.find_next_sibling() if column.adjacent else row, column.path)


def _read(item: Tag, url: str, rule: ListRule) -> Row | None:
    title = _field(item, rule.title)
    if title is None:
        return None
    text = _value(title).removeprefix(rule.title_label).strip()
    if not text or not text.startswith(rule.prefix):
        return None
    link = _field(item, rule.link) if rule.link else title
    if link and link.name != "a":
        link = link.find("a", href=True)
    if rule.link and (not link or not link.get("href")):
        return None
    href = str(link.get("href", "")) if link else ""
    row = {"text": text, "url": urljoin(url, href) if href else "", "id": ""}
    for name, col in rule.metrics.items():
        node = _field(item, col)
        if node and (value := _value(node)):
            row[name] = value[:100]
    return row


def extract(root: Tag, url: str, rule: ListRule) -> list[Row]:
    parent = _one(root, rule.parent)
    rows: list[Row] = []
    for item in _children(parent, rule.item, rule.nested) if parent else []:
        row = _read(item, url, rule)
        if not row:
            continue
        rows.append(row)
        if len(rows) > 3000:
            break
    if not rows or any(not any(key in row for row in rows) for key in rule.metrics):
        raise StructureLost()
    return rows


def _headers(item: Tag) -> list[str]:
    table = item.find_parent("table") if item.name == "tr" else None
    headers = []
    if table:
        for th in table.find("tr").find_all("th", recursive=False):
            span = str(th.get("colspan", "1"))
            headers.extend([_value(th)[:32]] * (int(span) if re.fullmatch(r"[1-9]\d?", span) else 1))
    return headers


def _link(card: Tag, node: Tag) -> Tag | None:
    # 整张卡片可点击时，只取内部标题。链接仍从卡片锚点读取。
    ancestor = node
    while True:
        if ancestor.name == "a" and ancestor.has_attr("href"):
            return ancestor
        if ancestor is card:
            break
        ancestor = ancestor.parent
    return node.find("a", href=True)


_COUNTERS = {
    "浏览量": r"浏览|阅读|閲覧|表示回数|views?|viewcount|visibility|eye|reads?",
    "图片张数": r"图片数|张数|页数|枚数|枚組|images?|pictures?|pages?|layers?|gallery|photos?",
    "收藏数": r"收藏|书签|ブックマーク|bookmarks?|saves?|favou?rites?",
    "点赞数": r"点赞|赞数|いいね|likes?|thumbs?[-_]up",
    "评论数": r"评论|回复|コメント|comments?|replies|reply",
    "下载量": r"下载|ダウンロード|downloads?",
    "播放量": r"播放|再生|plays?",
}
_NUMBER = re.compile(r"[\d,.]+(?:[万亿kKmM])?")


def counter_name(value: str) -> str:
    text = re.sub(r"([a-z])([A-Z])", r"\1 \2", value.removeprefix("field:"))
    return next((name for name, terms in _COUNTERS.items()
                 if re.search(r"(?<![a-z])(?:" + terms + r")(?![a-z])", text, re.I)), "")


def _counter_hint(node: Tag, card: Tag) -> str:
    # 数字旁常只有图标。仅提取已知指标名，不把提示全文或图标地址交给模型。
    def hint(element: Tag) -> str:
        for key in ("aria-label", "title", "data-label", "itemprop", "alt", "data-icon", "data-testid"):
            if name := counter_name(str(element.get(key, ""))):
                return name
        if element.name == "use":
            return counter_name(str(element.get("href") or element.get("xlink:href") or "").split("#")[-1])
        return ""

    def icon(element: Tag) -> str:
        parts = [element, *element.find_all(["svg", "use", "img", "i", "title"], limit=6)]
        for part in parts:
            if name := hint(part) or (counter_name(_value(part)) if part.name == "title" else ""):
                return name
        for part in parts[1:]:
            if name := counter_name(str(part.get("class", ""))):
                return name
        return ""

    # 图标和可见说明优先于样式名。站点常复用评论按钮的样式展示阅读量。
    if name := icon(node):
        return name
    if node is card:
        return counter_name(str(node.get("class", "")))
    previous = node.find_previous_sibling()
    if previous and not re.search(r"\d", _value(previous)):
        if name := icon(previous) or counter_name(_value(previous)[:32]) or (
            previous.name in ("svg", "i", "img") and counter_name(str(previous.get("class", "")))
        ):
            return name
    parent = node.parent
    style = counter_name(str(node.get("class", "")))
    if parent is not card and len(re.findall(r"\d[\d,.]*", _value(parent))) == 1:
        return (counter_name(_value(parent)[:40]) or icon(parent) or style
                or counter_name(str(parent.get("class", ""))))
    return style


def _page_number(node: Tag) -> bool:
    """只排除同一容器里连续递增的页码链接，保留单独可点击的计数。"""
    if node.name != "a" or not node.parent:
        return False
    links = node.parent.find_all("a", href=True, recursive=False, limit=12)
    if len(links) < 3:
        return False
    values = [_value(link) for link in links]
    if not all(re.fullmatch(r"[0-9]{1,7}", v) for v in values):
        return False
    numbers = list(map(int, values))
    return numbers[0] in (1, 2) and numbers[:3] == list(range(numbers[0], numbers[0]+3)) and all(
        a < b for a, b in zip(numbers, numbers[1:]))


def _cells(card: Tag, headers: list[str]) -> list[tuple[Tag, str]]:
    cells = card.find_all(["td", "th"], recursive=False) if headers else []
    result = list(zip(cells, headers))
    nodes = ([card] if card.name == "a" else []) + card.find_all(
        ["a", "time", "relative-time", "p", "span", "strong", "small", "dd", "div",
         "h1", "h2", "h3", "h4", "td", "b", "em", "output"], limit=160)
    for node in nodes:
        if headers and node.name in ("td", "th"):
            continue
        if node.name != "a" and node.find() and not (
            node.has_attr("datetime") or node.has_attr("data-price")
            or re.search(r"title|headline", _step(node), re.I)
            or (node.find(["svg", "i", "img"]) and node.find(string=True, recursive=False)
                and _NUMBER.fullmatch(_value(node)))
        ):
            continue
        if node.name == "a" and node is not card and _page_number(node):
            continue
        label = str(node.get("itemprop") or node.get("data-label") or "")
        if _NUMBER.fullmatch(_value(node)):
            label = _counter_hint(node, card) or label
        result.append((node, label[:32]))
    # 一个按钮和它的数字子节点只提供一个读数。相同数值的兄弟节点仍是独立指标。
    numeric = {id(n): value for n, _ in result if _NUMBER.fullmatch(value := _value(n))}
    wrappers: set[int] = set()
    for node, _ in result:
        if id(node) not in numeric:
            continue
        for parent in node.parents:
            if parent is card.parent:
                break
            if numeric.get(id(parent)) == numeric[id(node)]:
                wrappers.add(id(parent))
    return [(node, label) for node, label in result if id(node) not in wrappers or node.name in ("td", "th")]


def _aligned_paths(cells: list[tuple[Tag, Tag, str, bool]]) -> dict[int, list[str]]:
    """同一指标因状态样式拆成多列时，逐层验证公共路径。"""
    groups: dict[tuple[bool, str], list[tuple[Tag, Tag]]] = defaultdict(list)
    for card, node, label, adjacent in cells:
        if (name := counter_name(label)) and _NUMBER.fullmatch(_value(node)):
            groups[adjacent, name].append((card, node))
    aligned: dict[int, list[str]] = {}
    for pairs in groups.values():
        if len(pairs) < 2 or len({id(c) for c, _ in pairs}) != len(pairs):
            continue
        chains = []
        for card, node in pairs:
            chain = []
            while node is not card:
                chain.append(node)
                node = node.parent
            chains.append(chain[::-1])
        if len({len(chain) for chain in chains}) != 1:
            continue
        path = []
        for level in zip(*chains):
            if len({node.name for node in level}) != 1:
                break
            step = _common_step(list(level))
            # 公共的状态类也可能出现在其他兄弟节点。逐级去掉它，直到编号在各行一致。
            while True:
                siblings = [_children(node.parent, step) for node in level]
                if all(len(group) == 1 for group in siblings):
                    break
                positions = {next(i for i, child in enumerate(group, 1) if child is node)
                             for node, group in zip(level, siblings)}
                if len(positions) == 1:
                    step += f":{positions.pop()}"
                    break
                if "." not in step:
                    step = ""
                    break
                step = step.rsplit(".", 1)[0]
            if not step:
                break
            path.append(step)
        else:
            for _, node in pairs:
                aligned[id(node)] = path
    return aligned


def _describe(root: Tag, items: list[Tag], token: str, scope: str, container: Tag, nested: bool) -> Pattern | None:
    headers = _headers(items[0])
    samples: dict[tuple[bool, tuple[str, ...]], dict[str, Any]] = {}
    cells = []
    item_ids = {id(item) for item in items}
    for row in items[:6]:
        cards = [(row, False)]
        # 某些表格把标题和附加信息放在相邻的两行中。
        if row.name == "dt" or (row.name == "tr" and not headers):
            sibling = row.find_next_sibling()
            if sibling and id(sibling) not in item_ids and ((row.name == "dt" and sibling.name == "dd") or
                            (row.name == "tr" and sibling.name == "tr" and _step(sibling) != _step(row))):
                cards.append((sibling, True))
        for card, adjacent in cards:
            cells.extend((card, node, label, adjacent) for node, label in _cells(card, headers if not adjacent else []))
    aligned = _aligned_paths(cells)
    for card, node, label, adjacent in cells:
        value = _value(node)
        if not value or len(value) > 500:
            continue
        path = tuple(aligned[id(node)] if id(node) in aligned else _path(card, node))
        if len(path) > 24:
            continue
        key = (adjacent, path)
        entry = samples.setdefault(key, {
            "hint": ("相邻行 " if adjacent else "") + label + " " + ">".join(path[-3:]),
            "link": _link(card, node) is not None,
            "mixed": _mixed(node),
            "values": [], "count": 0,
        })
        entry["count"] += 1
        metric = counter_name(label)
        if metric and _NUMBER.fullmatch(value):
            if entry.get("metric", metric) != metric:
                entry["metric"] = "含义不一致"
            else:
                entry["metric"] = metric
        if len(entry["values"]) < 2:
            entry["values"].append(value[:65])
    columns = {}
    info = {}
    for (adjacent, path), entry in sorted(samples.items(), key=lambda pair: -pair[1]["count"]):
        if entry["count"] < 2 and len(items) > 2:
            continue
        name = f"c{len(columns)}"
        columns[name] = Column(path=list(path), adjacent=adjacent)
        info[name] = {k: v for k, v in entry.items() if k != "count"}
        if len(columns) == 28:
            break
    if not columns or (not headers and not any(x["link"] for x in info.values())):
        return None
    parent = _path(root, container)
    if len(parent) > 24:
        return None
    description = {"items": len(items), "element": token, "columns": info, "nested": nested}
    if table := items[0].find_parent("table"):
        description["table_number"] = 1 + sum(1 for _ in table.find_all_previous("table"))
    return Pattern(parent, token, columns, description, scope, items, nested)


def _title_label(pattern: Pattern, column: Column) -> str:
    # 只移除多条记录中相同的独立字段标签，保留标题本身的冒号和内嵌格式。
    labels = set()
    for row in pattern.items[:6]:
        node = _field(row, column)
        child = node.find() if node else None
        if not child or not re.fullmatch(r"[\w ]{1,30}[:：]", label := _value(child)):
            return ""
        if not _value(node).startswith(label + " "):
            return ""
        labels.add(label)
    return labels.pop() if len(labels) == 1 else ""


def _mixed(node: Tag) -> bool:
    if node.find(["time", "relative-time", "footer"]):
        return True
    # 多段独立文字（例如职位名和地点）不能作为一个完整标题。
    parts = [x for x in node.find_all(["p", "span", "h1", "h2", "h3", "h4", "div", "small"], limit=32)
             if not x.find() and x.get_text(strip=True)]
    return len(parts) > 1 and (node.name in {"a", "td", "th"} or any(
        re.search(r"(?:date|price|location|count|time|meta|publish)", _step(p), re.I) for p in parts))


def _common_step(items: list[Tag]) -> str:
    common = [c for c in _classes(items[0]) if all(c in x.get("class", []) for x in items[1:])]
    return ".".join([items[0].name, *common])


def _container(root: Tag, nodes: list[Tag]) -> Tag:
    parents = {id(p) for p in nodes[-1].parents}
    return next(p for p in nodes[0].parents if id(p) in parents or p is root)


def discover(root: Tag, scope: str) -> list[Pattern]:
    # 同一行在不同名次可能带有不同的颜色、奇偶、置顶样式。以标题所在的层次和公共类名归组。
    groups: dict[tuple[int, str], list[Tag]] = defaultdict(list)
    links: dict[str, list[Tag]] = defaultdict(list)
    cards: dict[str, list[Tag]] = defaultdict(list)
    for node in root.find_all(["article", "div", "section", "tbody", "tr", "li", "dt", "a"], limit=18000):
        if node.name == "article" and (classes := _classes(node)):
            cards[classes[0]].append(node)
        if node.name == "tr" and not node.find("td", recursive=False):
            continue
        if node.name == "a":
            if not node.has_attr("href") or not node.get_text(strip=True):
                continue
            if classes := _classes(node):
                links[classes[0]].append(node)
        groups[id(node.parent), node.name].append(node)

    ranked: list[tuple[int, str, list[Tag], Tag, bool]] = []
    for siblings in groups.values():
        if len(siblings) < 2:
            continue
        families: dict[str, list[Tag]] = defaultdict(list)
        has_headers = bool(_headers(siblings[0]))
        for node in siblings:
            # 保留交错的标题行和元数据行之间的边界。
            first = node.find("a", href=True)
            if node.name == "tr" and not has_headers:
                key = _step(node) if not first else _step(first.parent)
            elif node.name in ("li", "article", "a", "dt", "tr", "tbody"):
                key = node.name
            else:
                heading = node.find(["h1", "h2", "h3", "h4"])
                classes = [c for c in _classes(node) if c.lower() not in ("odd", "even", "pinned", "sticky")]
                key = (heading.name if heading else first.parent.name if first else "") + "." + next(iter(classes), "")
            families[key].append(node)
        for items in families.values():
            if not 2 <= len(items) <= 3000:
                continue
            sample = items[0]
            if sample.name not in ("tr", "a", "dt", "tbody") and not sample.find("a", href=True):
                continue
            token = _common_step(items)
            if len(families) > 1 and len(_children(sample.parent, token)) != len(items):
                continue
            score = min(50, len(items)) + (10 if sample.name in ("tr", "li", "article", "section", "dt") else 0)
            if sample.name == "tbody":
                score += 24
            if sample.find(["h1", "h2", "h3", "h4", "time", "relative-time"]):
                score += 10
            ranked.append((score, token, items, sample.parent, False))

    # 瀑布流中的每张卡片常单独包在一层容器内，按卡片结构区分混排的内容。
    for family in cards.values():
        if not 2 <= len(family) <= 3000 or len({id(x.parent) for x in family}) < 2:
            continue
        container = _container(root, family)
        token = _common_step(family)
        if len(_children(container, token, True)) == len(family):
            ranked.append((min(50, len(family)) + 24, token, family, container, True))

    # 分组列表中的主、次级链接可以跨父节点共享同一结构。限定在最小公共容器中。
    for anchors in links.values():
        if not 4 <= len(anchors) <= 3000 or len({id(x.parent) for x in anchors}) < 2:
            continue
        container = _container(root, anchors)
        token = _common_step(anchors)
        if token == "a" or len(_children(container, token, True)) != len(anchors):
            continue
        score = min(50, len(anchors)) + (18 if len(anchors) >= 60 else 0)
        ranked.append((score, token, anchors, container, True))

    choices = []
    for _, token, items, container, nested in sorted(ranked, key=lambda group: -group[0])[:20]:
        try:
            pattern = _describe(root, items, token, scope, container, nested)
            if pattern:
                choices.append(pattern)
        except (ValueError, StopIteration):
            continue
        if len(choices) >= 8:
            break
    return choices


def browser_patterns(fragment: str, scope: str) -> list[Pattern]:
    root = BeautifulSoup(fragment, "html.parser").find()
    return discover(root, scope) if root else []


def _verified_link(pattern: Pattern, title: Column, proposed: object) -> Column | None:
    sample = pattern.items[0]
    element = _field(sample, title)
    if element is None:
        sample = next((row for row in pattern.items[:6] if _field(row, title)), sample)
        element = _field(sample, title)
    if element is None or _mixed(element):
        raise HTTPException(400, "标题包含其他信息，请选择独立的名称列。")
    anchor = None if title.adjacent else _link(sample, element)
    if anchor is not None:
        return Column(path=_path(sample, anchor))
    if proposed:
        column = pattern.columns.get(str(proposed))
        target = _field(sample, column) if column else None
        if target and column and not column.adjacent and (link := _link(sample, target)):
            return Column(path=_path(sample, link))
        raise HTTPException(400, "没有找到对应的主链接，请重新分析。")
    if title.adjacent:
        raise HTTPException(400, "跨行标题需要指定主链接。")
    return None


def _verify(pattern: Pattern, rule: ListRule) -> None:
    """在脱离原文档的样本上验证新增、改名、字段和干扰变化。"""
    url = "https://example.invalid/"
    rows = [(node, row) for node in pattern.items
            if (row := _read(node, url, rule)) is not None]
    if not rows or (not rule.prefix and len(rows) * 5 < len(pattern.items) * 4):
        raise HTTPException(400, "标题列只覆盖部分条目，请选择更多行共有的标题。")
    if not rule.link and len({row["text"] for _, row in rows}) < len(rows):
        raise HTTPException(400, "条目名称重复，请选择稳定的主链接或行标识。")
    for key in rule.metrics:
        if not any(key in row for _, row in rows):
            raise HTTPException(400, "所选字段没有数据，请重新选择字段。")
    for original, current in rows[:2]:
        fragment = BeautifulSoup("", "html.parser")
        item = deepcopy(original)
        fragment.append(item)
        if rule.title.adjacent or any(x.adjacent for x in rule.metrics.values()):
            if sibling := original.find_next_sibling():
                fragment.append(deepcopy(sibling))
        title = _field(item, rule.title)
        for node in item.select("time,relative-time,footer,small,[data-price]"):
            if node is not title and not node.find() and not any(p is node for p in title.parents):
                node.string = "probe-meta"
        if (result := _read(item, url, rule)) is None or result["text"] != current["text"]:
            raise HTTPException(400, "修改辅助信息会改变标题，请改选独立标题。")
        # 只改文字，不破坏内嵌链接的定位层级。
        text_node = next((x for x in title.find_all(string=True)
                          if type(x) is NavigableString and x.strip() and x.strip() != rule.title_label), None)
        if not text_node:
            raise HTTPException(400, "标题缺少可读取的文字。")
        text_node.replace_with(rule.prefix + "probe-title")
        renamed = _read(item, url, rule)
        if not renamed or "probe-title" not in renamed["text"] or renamed["url"] != current["url"]:
            raise HTTPException(400, "标题修改后不能稳定定位条目。")
        if rule.link:
            link = _field(item, rule.link)
            original_href = link["href"]
            link["href"] = "/probe-new"
            fresh = _read(item, url, rule)
            link["href"] = original_href
            if not fresh or fresh["url"] != url + "probe-new":
                raise HTTPException(400, "新增条目无法通过链接区分。")
        for key, col in rule.metrics.items():
            field = _field(item, col)
            if field is None:
                continue
            if field.has_attr("datetime"):
                field["datetime"] = "probe-field"
            elif field.has_attr("data-price"):
                field["data-price"] = "probe-field"
            else:
                field.string = "probe-field"
            changed = _read(item, url, rule)
            if (not changed or changed.get(key) != "probe-field" or changed["text"] != renamed["text"]
                    or changed["url"] != renamed["url"]):
                raise HTTPException(400, "字段变化干扰了标题或主链接，请调整字段。")


def counter_options(pattern: Pattern, title: Column, name: str) -> list[str]:
    kind = counter_name(name)
    if not kind:
        return []
    columns = pattern.description["columns"]
    numeric = [key for key, info in columns.items() if pattern.columns[key] != title and
               info["values"] and all(_NUMBER.fullmatch(v) for v in info["values"])]
    known = [key for key in numeric if columns[key].get("metric") == kind]
    return known or [key for key in numeric if not columns[key].get("metric")]


def compile_rule(pattern: Pattern, output: dict[str, Any], intent: str = "") -> ListRule:
    title = pattern.columns.get(str(output.get("title_column", "")))
    if title is None:
        raise HTTPException(400, "没有识别出稳定的标题或行标识，请重新分析。")
    fields = output.get("field_columns") or {}
    if not isinstance(fields, dict) or len(fields) > 12:
        raise HTTPException(400, "无法识别关注字段，请重新分析。")
    metrics = {}
    for name, col in fields.items():
        column = pattern.columns.get(str(col))
        options = counter_options(pattern, title, name)
        if options:
            # 有唯一明确标签时纠正模型选列，否则保留候选并等待用户核对。
            key = str(col) if str(col) in options else options[0]
            certain = len(options) == 1 and pattern.description["columns"][key].get("metric")
            column = pattern.columns[key].model_copy(update={"basis": "label" if certain else "pending"})
        elif counter_name(name) and column:
            raise HTTPException(400, "没有找到与该指标对应的数字，请选择包含目标数据的区域。")
        if not column or column == title or name in ("title", "new_item"):
            raise HTTPException(400, "未找到对应的监控字段，请重新分析。")
        metrics[column_key(name[6:]) if name.startswith("field:") else name] = column
    prefix = str(output.get("title_prefix") or "").strip()
    if prefix and prefix not in intent:
        raise HTTPException(400, "标题前缀必须来自关注内容。")
    try:
        rule = ListRule(parent=pattern.parent, item=pattern.item, title=title, nested=pattern.nested,
                        title_label=_title_label(pattern, title),
                        link=_verified_link(pattern, title, output.get("link_column")), prefix=prefix, metrics=metrics)
    except ValueError as exc:
        raise HTTPException(400, "监控规则无效，请重新分析。") from exc
    _verify(pattern, rule)
    return rule
