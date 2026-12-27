"""将固定日期的归档保存到用户显式选择的现有笔记位置。"""
import asyncio
import hashlib
from pathlib import Path

from fastapi import HTTPException

from schemas.news_review import NotebookTarget, SaveReview, SavedReview
from services import storage
from services.news import review
from services.note import NoteAdapter, SaveRequest, build_note_adapter


async def targets() -> tuple[NoteAdapter, list[tuple[NotebookTarget, str, str | None]]]:
    config = storage.get_note_adapter()
    if not config or config.provider not in {"siyuan", "local", "obsidian"}:
        raise HTTPException(409, "请先在桌面端配置笔记软件。")
    adapter = build_note_adapter(config)
    try:
        books = await adapter.list_notebooks()
    except Exception:
        raise HTTPException(502, "无法读取笔记位置，请检查桌面端的笔记连接。") from None

    result = []
    for book in books:
        target = config.defaultTargetDoc or None
        if config.provider == "local":
            target = target or "资讯简报.md"
            label = "本地 Markdown · " + target
        elif config.provider == "obsidian":
            vault = Path(config.vault or "")
            folder = target or config.defaultFolder or "TabKeep Inbox"
            if not config.vault or not (vault / folder).resolve().is_relative_to(vault.resolve()):
                raise HTTPException(409, "请在桌面端选择笔记库内的目录或文件。")
            label = "Obsidian · " + vault.name + " / " + folder
        else:
            # 思源已指定追加文档时不能将其他笔记本误标为目的地。
            if target and book.id != config.defaultNotebook:
                continue
            label = "思源笔记 · " + book.name + (f" / {target}" if target else "")
        identity = (config.provider, config.endpoint, config.vault, book.id, label, target)
        key = hashlib.sha256(repr(identity).encode()).hexdigest()
        result.append((NotebookTarget(key=key, label=label), book.id, target))
    if not result:
        raise HTTPException(409, "没有可用的笔记位置，请检查桌面端的默认笔记本。")
    return adapter, result


async def save(payload: SaveReview) -> SavedReview:
    report = await asyncio.to_thread(review.read, payload.day, payload.period, payload.revision)
    content = review.markdown(report)
    adapter, choices = await targets()
    for option, notebook, target in choices:
        if option.key != payload.destination:
            continue
        request = SaveRequest(
            title=report.title, url=f"tabkeep://news/{payload.period}/{report.start}",
            notebook_id=notebook, target_doc=target, content=content.partition("\n\n")[2],
            mode="full", manual_folder=False, collection_folder="",
        )
        try:
            result = await adapter.save(request)
        except Exception:
            raise HTTPException(502, "保存失败，请检查笔记连接和目标位置。") from None
        if not result.ok:
            raise HTTPException(502, "未能写入笔记，请检查访问权限和目标位置。")
        return SavedReview(destination=option.label, duplicate=result.duplicate)
    raise HTTPException(409, "笔记位置已变化，请重新选择。")
