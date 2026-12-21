"""资讯地址的稳定规范化工具。"""

import html
import re
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit


_TAG = re.compile(r"</?[a-zA-Z][^<>]*>")
_LINK = re.compile(
    r"(?:https?://|(?<![\w.])www\.|(?<![a-z0-9_.-])(?:[a-z0-9-]+\.)+[a-z]{2,24}(?=[/?#]))"
    r"""[^\s<>"'，。！？；、（）【】]+""", re.I,
)


# 裸域名、分享参数和非正文区块同样不能充当阅读证据。
_NOISE = re.compile(
    r"(?<![a-z0-9_.-])(?:[a-z0-9-]+\.)+(?:com|net|org|cn|io|dev|app|co|me|ai|tech|xyz|tv|edu|gov)(?![a-z0-9_-])"
    r"|(?:[?&]|\b)(?:utm_\w+|h_src|h_camp|link_id|share_id|spm_id_from|share_source|fbclid|gclid)=[^\s，。；]+",
    re.I,
)
_HIDDEN = re.compile(r"<!--.*?-->|<(script|style|noscript)\b[^>]*>.*?</\1\s*>", re.I | re.S)


def readable_text(value: object) -> str:
    """只保留能参与内容理解的文字，保留链接的可见标题，不把地址当作兴趣证据。"""
    text = html.unescape(str(value or ""))
    if "<" in text:
        text = _TAG.sub(" ", _HIDDEN.sub(" ", text))
    if "](" in text:
        text = re.sub(r"\[([^\]\n]+)\]\(https?://[^\s)]*\)", r"\1", text, flags=re.I)
    # 批量推荐会多次清理正文，普通英文句号无需触发两次全篇地址匹配。
    if "://" in text or "=" in text or re.search(r"\.[a-zA-Z0-9-]", text):
        text = _NOISE.sub(" ", _LINK.sub(" ", text))
    return re.sub(r" +([，。！？；、])", r"\1", " ".join(text.split()))


_PLACEHOLDER = re.compile(r"(?:comments?|read more|view comments|点击查看原文|查看原文|阅读全文)[.…。!！]*", re.I)


def article_text(value: object) -> str:
    """资讯订阅中的跳转占位符没有正文信息，保留正常句子里的同名词。"""
    text = readable_text(value)
    return "" if _PLACEHOLDER.fullmatch(text) else text


_TRACKING_QUERY_KEYS = {
    "fbclid",
    "gclid",
    "mc_cid",
    "mc_eid",
    "ref_src",
}


def canonicalize_url(value: str | None) -> str | None:
    """移除片段和常见跟踪参数，保留可能决定内容身份的查询参数。"""
    if not value:
        return None
    try:
        parsed = urlsplit(value.strip())
        hostname = parsed.hostname
        port = parsed.port
    except ValueError:
        return None
    scheme = parsed.scheme.lower()
    if scheme not in {"http", "https"} or not hostname:
        return None

    try:
        host = hostname.rstrip(".").encode("idna").decode("ascii").lower()
    except UnicodeError:
        return None
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    if port is not None and not (scheme == "http" and port == 80) and not (scheme == "https" and port == 443):
        host = f"{host}:{port}"

    path = parsed.path or "/"
    if path != "/":
        path = path.rstrip("/") or "/"
    query = urlencode(
        sorted(
            (key, item)
            for key, item in parse_qsl(parsed.query, keep_blank_values=True)
            if not key.lower().startswith("utm_") and key.lower() not in _TRACKING_QUERY_KEYS
        ),
        doseq=True,
    )
    return urlunsplit((scheme, host, path, query, ""))
