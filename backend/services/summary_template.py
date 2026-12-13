"""Render safe Markdown templates for saved page summaries."""

import re
from collections.abc import Mapping
from typing import Any


_TOKEN_RE = re.compile(r"\{\{\s*(.*?)\s*\}\}|\{%\s*(.*?)\s*%\}", re.DOTALL)
_VARIABLE_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*\Z")
_IF_RE = re.compile(r"if\s+([A-Za-z_][A-Za-z0-9_]*)\Z")
_FOR_RE = re.compile(
    r"for\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([A-Za-z_][A-Za-z0-9_]*)\Z"
)
_CLOSING_TAGS = {"else", "endif", "endfor"}

SUMMARY_TEMPLATE_SCALARS = {
    "title",
    "url",
    "domain",
    "date",
    "problem",
    "summary",
    "topic_heading",
    "summary_heading",
    "key_excerpts_heading",
    "reusable_points_heading",
    "limitations_heading",
    "review_questions_heading",
    "images_heading",
    "key_excerpts_markdown",
    "reusable_points_markdown",
    "limitations_markdown",
    "review_questions_markdown",
    "images_markdown",
}
SUMMARY_TEMPLATE_COLLECTIONS = {
    "key_excerpts",
    "reusable_points",
    "limitations",
    "review_questions",
    "images",
}


def validate_summary_template(source: str) -> None:
    """Validate supported variables and block syntax without evaluating code."""
    if not source.strip():
        raise ValueError("摘要模板不能为空")

    sample: dict[str, Any] = {name: "示例" for name in SUMMARY_TEMPLATE_SCALARS}
    sample.update({name: ["示例内容"] for name in SUMMARY_TEMPLATE_COLLECTIONS})
    render_summary_template(source, sample)


def render_summary_template(source: str, variables: Mapping[str, Any]) -> str:
    """Render variables, if/else blocks and string-list loops using a safe subset."""
    rendered, _, stop_tag = _render_segment(source, dict(variables), 0, frozenset())
    if stop_tag:
        raise ValueError(f"模板中有多余的结束指令：{stop_tag}")
    rendered = rendered.replace("\r\n", "\n").replace("\r", "\n")
    rendered = re.sub(r"\n[\t ]*\n(?:[\t ]*\n)+", "\n\n", rendered)
    return rendered.strip()


def _render_segment(
    source: str,
    variables: dict[str, Any],
    position: int,
    stop_tags: frozenset[str],
) -> tuple[str, int, str | None]:
    output: list[str] = []

    while True:
        match = _TOKEN_RE.search(source, position)
        if match is None:
            tail = source[position:]
            _reject_unparsed_openers(tail)
            output.append(tail)
            return "".join(output), len(source), None

        plain_text = source[position : match.start()]
        _reject_unparsed_openers(plain_text)
        output.append(plain_text)
        position = match.end()

        variable_expression = match.group(1)
        if variable_expression is not None:
            name = variable_expression.strip()
            if not _VARIABLE_RE.fullmatch(name):
                raise ValueError(f"不支持的模板变量写法：{name}")
            if name not in variables:
                raise ValueError(f"未知模板变量：{name}")
            output.append(_stringify(variables[name]))
            continue

        directive = (match.group(2) or "").strip()
        command = directive.split(maxsplit=1)[0] if directive else ""
        if command in stop_tags:
            return "".join(output), position, command
        if command in _CLOSING_TAGS:
            raise ValueError(f"模板中有多余的结束指令：{command}")

        if_match = _IF_RE.fullmatch(directive)
        if if_match:
            name = if_match.group(1)
            if name not in variables:
                raise ValueError(f"未知条件变量：{name}")
            yes_content, position, stop_tag = _render_segment(
                source, variables, position, frozenset({"else", "endif"})
            )
            no_content = ""
            if stop_tag == "else":
                no_content, position, stop_tag = _render_segment(
                    source, variables, position, frozenset({"endif"})
                )
            if stop_tag != "endif":
                raise ValueError(f"条件块 {name} 缺少 endif")
            output.append(yes_content if variables[name] else no_content)
            continue

        for_match = _FOR_RE.fullmatch(directive)
        if for_match:
            item_name, collection_name = for_match.groups()
            if collection_name not in SUMMARY_TEMPLATE_COLLECTIONS:
                raise ValueError(f"未知模板列表：{collection_name}")
            body, position = _extract_loop_body(source, position)
            collection = variables.get(collection_name)
            if not isinstance(collection, (list, tuple)):
                raise ValueError(f"模板变量 {collection_name} 必须是列表")
            for item in collection:
                scoped_variables = dict(variables)
                scoped_variables[item_name] = item
                rendered_item, _, stop_tag = _render_segment(
                    body, scoped_variables, 0, frozenset()
                )
                if stop_tag:
                    raise ValueError(f"循环变量 {item_name} 中有未配对的模板指令")
                output.append(rendered_item)
            continue

        raise ValueError(f"不支持的模板指令：{directive}")


def _extract_loop_body(source: str, position: int) -> tuple[str, int]:
    """Find the matching endfor while allowing nested for blocks."""
    depth = 1
    for match in _TOKEN_RE.finditer(source, position):
        if match.group(1) is not None:
            continue
        directive = (match.group(2) or "").strip()
        command = directive.split(maxsplit=1)[0] if directive else ""
        if command == "for":
            depth += 1
        elif command == "endfor":
            depth -= 1
            if depth == 0:
                return source[position : match.start()], match.end()
    raise ValueError("循环块缺少 endfor")


def _stringify(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, (list, tuple)):
        return "\n".join(str(item) for item in value)
    return str(value)


def _reject_unparsed_openers(value: str) -> None:
    if "{{" in value or "{%" in value:
        raise ValueError("模板变量或指令没有正确闭合")
