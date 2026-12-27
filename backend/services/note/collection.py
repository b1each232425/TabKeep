"""在本机按整理偏好、主题和相似笔记推荐目录。"""
import hashlib
from collections.abc import Iterable, Iterator
from dataclasses import dataclass
import json
import os
import re
from functools import lru_cache
from pathlib import Path
from urllib.parse import unquote_plus, urlsplit, urlunsplit

from schemas.collection import CollectionSettings
from services.note.base import SaveRequest, SaveResult
from services.note.formatting import markdown_note, safe_filename
from services.note.markdown_files import create_markdown, normalized_lines

GUIDES = {
    "开源项目": "说明项目用途、技术栈、核心能力、安装和最小使用示例。区分已实现能力和路线图。",
    "技术文章": "提炼问题、实现原理、关键代码、取舍与限制。",
    "论坛讨论": "先说明楼主的问题，再区分主要观点、分歧、可行方案与未经验证的说法。",
    "学术论文": "按研究问题、方法、数据集、实验结果和局限组织，保留关键数字。",
    "教程": "列出前置条件、操作步骤、关键参数、验证方法和常见错误。",
    "新闻": "说明事件时间、主体、事实与影响，区分已证实事实和推测。",
    "软件产品": "提炼用途、适用平台、关键能力、限制和原文明确给出的价格。",
    "其他": "",
}
TOPICS = {
    "MySQL": r"mysql", "Golang": r"golang|go语言", "面试": r"面试", "LoRA": r"lora", "ComfyUI": r"comfyui",
    "Python": r"\bpython\b", "Java": r"\bjava\b", "React": r"\breact\b",
    "RAG": r"\brag\b|检索增强", "Agent": r"\bagents?\b|智能体",
    "Obsidian": r"\bobsidian\b", "Markdown": r"\bmarkdown\b",
    "AI": r"\b(?:ai|llm|gpt)\b|人工智能|大模型", "前端": r"前端|typescript|javascript",
}
SITES = {
    "论坛讨论": ("v2ex.com", "reddit.com", "tieba.baidu.com", "stackoverflow.com"),
    "学术论文": ("arxiv.org", "openreview.net", "pubmed.ncbi.nlm.nih.gov"),
    "技术文章": ("juejin.cn", "csdn.net", "dev.to", "cnblogs.com"),
    "新闻": ("news.cn", "36kr.com", "thepaper.cn"),
    "软件产品": ("producthunt.com", "apps.microsoft.com"),
}


def matches(host: str, domain: str) -> bool:
    return host == domain or host.endswith("." + domain)


def classify(host: str, path: str, title: str) -> str:
    if host in ("github.com", "gitlab.com", "gitee.com") and len(path.strip("/").split("/")) >= 2:
        return "论坛讨论" if re.search(r"/(issues|discussions)/",path) else "开源项目"
    for kind, domains in SITES.items():
        if any(matches(host,d) for d in domains):
            return kind
    for kind, pattern in (("教程",r"教程|入门|快速开始|how to|tutorial|getting started"),
                          ("学术论文",r"论文|arxiv:"),("软件产品",r"官网|官方网站|pricing"),
                          ("技术文章",r"源码|架构|技术|编程|实现原理|开发实践"),("新闻",r"快讯|新闻|报道")):
        if re.search(pattern,title,re.I):
            return kind
    return "其他"


def folders(vault: Path) -> list[str]:
    return [p.relative_to(vault).as_posix() for p in directories(vault) if p != vault]


def directories(vault: Path) -> list[Path]:
    if not vault.is_dir():
        return []
    result = []
    for base, names, _ in os.walk(vault):
        parent = Path(base)
        names[:] = sorted(n for n in names if not n.startswith(".") and not (parent/n).is_symlink()
                          and (parent/n).resolve().is_relative_to(vault.resolve()))
        result.append(parent)
    return result


def preferences(settings: CollectionSettings, choices: list[str]) -> list[tuple[list[str], str]]:
    """只解析明确的主题和目的地，避免把描述性文字误当成路径。"""
    if settings.fallback and settings.fallback not in choices:
        raise ValueError("默认目录已变更，请重新选择")
    rules = []
    for n, line in enumerate(settings.preferences.splitlines(), 1):
        if not line.strip():
            continue
        pair = re.split(r"(?:统一|优先)?(?:放到|放入|归入|保存到|归到|→|->)", line, maxsplit=1)
        if len(pair) != 2:
            raise ValueError(f"第 {n} 行请按「面试相关内容放到 求职/面试」填写")
        source = re.sub(r"^(?:所有|将|把)", "", pair[0].strip())
        source = re.sub(r"(?:相关|的|内容|文章|资料|都|，|\s)+$", "", source)
        keys = [k.strip().casefold() for k in re.split(r"、|，|,|和|或", source) if k.strip()]
        target = pair[1].strip(" 。「」“”\"")
        if not keys or not target:
            raise ValueError(f"第 {n} 行缺少主题或目录")
        if target not in choices:
            hits = [p for p in choices if p.split("/")[-1] == target]
            if len(hits) == 1:
                target = hits[0]
            elif (hits or not settings.create or len(target) > 240 or
                  any(not re.fullmatch(r"[\w -][\w .-]{0,79}", part) or part != part.strip(" .")
                      for part in target.split("/"))):
                raise ValueError(f"第 {n} 行请填写有效且唯一的笔记库相对目录")
        rules.append((keys, target))
    return rules


def contains(text: str, key: str) -> bool:
    return bool(re.search(r"(?<![a-z0-9])"+re.escape(key)+r"(?![a-z0-9])", text, re.I)) if key.isascii() else key in text


@lru_cache(maxsize=2048)
def note_terms(file: Path, modified: int, size: int) -> tuple[set[str], bool]:
    try:
        with file.open("rb") as stream:
            head = stream.read(8192).decode("utf-8-sig", errors="ignore").replace("\r\n", "\n")
        front, _, body = head.partition("\n---\n") if head.startswith("---\n") else ("", "", head)
        return terms(body.split("\n## 相关笔记")[0]), "\ntabkeep_choice: true" in front
    except OSError:
        return set(), False


@dataclass
class NoteEvidence:
    path: str
    words: set[str]
    learned: bool = False


def markdown_notes(vault: Path, choices: list[str]) -> Iterator[NoteEvidence]:
    for parent in [vault, *(vault/path for path in choices)]:
        for file in parent.glob("*.md"):
            if file.name.startswith(".") or file.is_symlink() or not file.is_file():
                continue
            try:
                stat = file.stat()
            except OSError:
                continue
            words, learned = note_terms(file, stat.st_mtime_ns, stat.st_size)
            yield NoteEvidence(file.relative_to(vault).as_posix()[:-3], words, learned)


def recommend(settings: CollectionSettings, title: str, url: str, content: str,
              choices: list[str], vault: Path) -> dict:
    return recommend_notes(settings, title, url, content, choices, markdown_notes(vault, choices))


def recommend_notes(settings: CollectionSettings, title: str, url: str, content: str,
                    choices: list[str], notes: Iterable[NoteEvidence]) -> dict:
    info = plan(settings, title, url, choices)
    rules = preferences(settings, choices)
    text = (title + "\n" + content[:12000]).casefold()
    # 明确规则优先于整理偏好，两者都不依赖笔记内容。仅在需要关联链接时继续扫描。
    if not info["folder"]:
        for keys, target in rules:
            if any(contains(text, k) for k in keys):
                info.update(folder=target, reason="符合整理偏好", create=target not in choices)
                break
    if info["folder"] and not settings.related:
        return dict(info, links=[])
    query = terms(text)
    headline = terms(title)
    ranked = []
    if query and (settings.similar or settings.related or settings.learn):
        for note in notes:
            names = terms(note.path.split("/")[-1])
            shared = query & (names | note.words)
            strong = headline & names
            if len(shared) < 2 and not any(len(w) >= 3 for w in strong):
                continue
            score = (len(shared) / (len(query)*max(1, len(note.words | names)))**0.5
                     + 0.35 * len(strong) / max(1, len(names))
                     + 0.3 * len(headline & note.words) / max(1, len(headline)))
            if score >= 0.18:
                ranked.append((-score, note.path, note.learned and settings.learn and bool(strong)))
    ranked.sort()
    info["links"] = [rel for _, rel, _ in ranked if not re.search(r"[\[\]#|^]", rel)][:3] if settings.related else []
    if info["folder"]:
        return info
    for _, rel, learned in ranked:
        if learned and "/" in rel:
            return dict(info, folder=rel.rsplit("/", 1)[0], reason="参考上次手动选择的目录")
    # 标题优先，多个同分目录时不猜测。
    host = (urlsplit(url).hostname or "").casefold()
    site_names = {host, *host.split(".")}
    scores = []
    for path in choices:
        name = path.split("/")[-1]
        if len(name) < 2 or name.isdigit() or name == info["kind"] or name.casefold() in site_names:
            continue
        pattern = TOPICS.get(name)
        weight = 2 if contains(title.casefold(), name.casefold()) else (
            1 if contains(text, name.casefold()) or (pattern and re.search(pattern, text, re.I)) else 0)
        if weight:
            # 同时出现父主题和子主题时，优先更具体的路径。
            parents = path.split("/")[:-1]
            specificity = sum(len(p) >= 2 and contains(text, p.casefold()) for p in parents)
            scores.append(((weight, specificity, len(name)), path))
    scores.sort(reverse=True)
    if scores and (len(scores) == 1 or scores[0][0] > scores[1][0]):
        return dict(info, folder=scores[0][1], reason="主题与目录名称相符", titleMatch=scores[0][0][0] == 2)
    if settings.similar:
        hits = [(score, rel.rsplit("/", 1)[0]) for score, rel, _ in ranked if "/" in rel and score <= -0.28]
        if hits and not any(folder != hits[0][1] and score < hits[0][0]+0.05 for score, folder in hits):
            return dict(info, folder=hits[0][1], reason="与该目录下的笔记相似")
    return dict(info, folder=settings.fallback, reason="没有明确匹配，使用默认目录")


def plan(settings: CollectionSettings, title: str, url: str, choices: list[str]) -> dict:
    parts = urlsplit(url)
    host = (parts.hostname or "").lower().rstrip(".").encode("idna").decode()
    kind = classify(host,parts.path,title)
    rule = max((r for r in settings.rules if r.domain and matches(host,r.domain)),
               key=lambda r:len(r.domain),default=None)
    if rule:
        kind = rule.kind
    else:
        rule = next((r for r in settings.rules if not r.domain and r.kind==kind),None)
    topics = [k for k,v in TOPICS.items() if re.search(v,title,re.I) or contains(title.casefold(), k.casefold())]
    tags = list(dict.fromkeys(([kind] if kind!="其他" else []) + topics +
                (re.findall(r"[\w-]+",rule.tags) if rule else [])))
    folder = rule.folder if rule and rule.folder else ""
    return dict(kind=kind,reason="高级规则指定目录",folder=folder if folder in choices else "",
                tags=tags if settings.tags else [],guide=GUIDES[kind] if settings.templates else "")


def canonical(url: str) -> str:
    parts = urlsplit(url)
    keep = []
    for pair in parts.query.split("&"):
        key = unquote_plus(pair.partition("=")[0]).lower()
        if key and not key.startswith("utm_") and key not in {"gclid","fbclid","spm","msclkid"}:
            keep.append(pair)
    fragment = "" if re.fullmatch("reply[0-9]+",parts.fragment) else parts.fragment
    return urlunsplit((parts.scheme.lower(),parts.netloc.lower(),parts.path or "/","&".join(keep),fragment))


def terms(text: str) -> set[str]:
    words = set(re.findall(r"[a-z][a-z0-9+#.-]{2,}",text.lower())) - {"github","https","www","com","the","and"}
    return words | set(re.findall(r"(?=([\u4e00-\u9fff]{2}))",text))


@lru_cache(maxsize=8192)
def metadata(file: Path, modified: int, size: int) -> tuple[str,str]:
    try:
        with file.open("rb") as stream:
            head = stream.read(16384).decode("utf-8-sig",errors="ignore").replace("\r\n","\n")
        if not head.startswith("---\nsource: tabkeep\n"):
            return "", ""
        fields = dict(line.split(": ",1) for line in head.split("\n---\n",1)[0].splitlines() if ": " in line)
        return str(fields.get("tabkeep_key","")),str(fields.get("tabkeep_body",""))
    except OSError:
        return "", ""


def _saved_body_matches(file: Path, body: str, url: str) -> bool:
    """仅对摘要相同的候选核验正文，避免把截断的旧文件当成已成功保存。"""
    try:
        with file.open("r", encoding="utf-8-sig") as stream:
            if stream.readline(5) != "---\n":
                return False
            # 跳过属性与来源信息。末尾的相关笔记、后续追加和个人批注不参与比较。
            remaining = 32768
            separators = 0
            while remaining and separators < 2:
                line = stream.readline(remaining)
                if not line:
                    return False
                remaining -= len(line)
                if line == "---\n":
                    separators += 1
            if separators != 2 or stream.readline(2) != "\n":
                return False
            if not body:
                link = re.fullmatch(r"- \[.*?\]\((.+)\)", stream.readline(16384).rstrip("\n"))
                return bool(link and canonical(link[1]) == canonical(url))
            expected = normalized_lines(body)
            for start in range(0, len(expected), 8192):
                chunk = expected[start:start + 8192]
                if stream.read(len(chunk)) != chunk:
                    return False
            return stream.read(1) in ("", "\n")
    except (OSError, ValueError):
        return False


def save_organized(vault: Path, default: Path, req: SaveRequest, settings: CollectionSettings) -> SaveResult:
    paths = directories(vault)
    choices = [p.relative_to(vault).as_posix() for p in paths if p!=vault]
    info = recommend(settings, req.title, req.url, req.content or "", choices, vault)
    destination = req.collection_folder
    if destination is None:
        destination = info["folder"]
    elif destination and destination not in choices and destination not in {
        target for _, target in preferences(settings, choices)
    }:
        return SaveResult(ok=False, error="目录已变更，请重新选择")
    folder = vault/destination if destination else default
    if not folder.resolve().is_relative_to(vault.resolve()):
        return SaveResult(ok=False,error="收藏目录必须位于当前笔记库内")
    key = hashlib.sha256((req.mode+"\n"+canonical(req.url)).encode()).hexdigest()
    body = (req.content or "").strip()
    fingerprint = hashlib.sha256(body.encode()).hexdigest()
    candidates = info["links"]
    if settings.dedupe:
        for parent in paths:
            for file in parent.glob("*.md"):
                if file.is_symlink() or not file.is_file() or file.name.startswith("."):
                    continue
                stat = file.stat()
                existing, saved = metadata(file,stat.st_mtime_ns,stat.st_size)
                if existing == key and saved == fingerprint and _saved_body_matches(file, body, req.url):
                    return SaveResult(ok=True, note_id=file.relative_to(vault).as_posix(), duplicate=True)
    text = markdown_note(req.title,req.url,body,req.mode,include_frontmatter=True)
    props = ["type: "+info["kind"],"tabkeep_key: "+key,"tabkeep_body: "+fingerprint]
    if settings.learn and req.manual_folder and destination and destination != info["folder"]:
        props.append("tabkeep_choice: true")
    if info["tags"]:
        props.append("tags: "+json.dumps(info["tags"],ensure_ascii=False))
    text = text.replace("\n---\n","\n"+"\n".join(props)+"\n---\n",1)
    if candidates:
        text += "\n## 相关笔记\n\n" + "".join("- [["+name+"]]\n" for name in candidates)
    target = create_markdown(folder / f"{safe_filename(req.title)}.md", text)
    return SaveResult(ok=True, note_id=target.relative_to(vault).as_posix())
