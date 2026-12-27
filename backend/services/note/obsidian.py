"""
Obsidian / Markdown 文件夹适配器。

不依赖 Obsidian 插件,直接把收藏写成 Markdown 文件。这样同一套输出也能给
Logseq、VS Code、Typora、Git 仓库等普通 Markdown 工作流使用。
"""
import asyncio
import threading
from pathlib import Path
from tempfile import TemporaryFile
from weakref import WeakValueDictionary

from logger import logger
from schemas.config import NoteAdapterConfig
from services import storage
from services.note.base import DocNode, NotebookInfo, SaveRequest, SaveResult
from services.note.collection import save_organized
from services.note.formatting import markdown_note, reserved_filename, safe_filename
from services.note.markdown_files import append_markdown, create_markdown

_lock = threading.Lock()
_queues: WeakValueDictionary[asyncio.AbstractEventLoop, asyncio.Lock] = WeakValueDictionary()
_queues_guard = threading.Lock()


def _write_queue() -> asyncio.Lock:
    # 请求各自创建适配器，同一事件循环内先排队，避免等待写入的请求占满线程池。
    loop = asyncio.get_running_loop()
    with _queues_guard:
        return _queues.setdefault(loop, asyncio.Lock())


class ObsidianAdapter:
    name = "obsidian"

    def __init__(self, config: NoteAdapterConfig) -> None:
        self.config = config
        self.vault = Path(config.vault).expanduser() if config.vault else None
        self.default_folder = (config.defaultFolder or "TabKeep Inbox").strip() or "TabKeep Inbox"
        self.write_mode = config.writeMode or "new_file"

    async def test_connection(self) -> tuple[bool, str | None]:
        """验证 vault 路径存在且默认目录可写。"""
        return await asyncio.to_thread(self._test_connection)

    def _test_connection(self) -> tuple[bool, str | None]:
        if not self.vault:
            return False, "请先填写 Obsidian vault 或 Markdown 文件夹路径"
        try:
            self.vault.mkdir(parents=True, exist_ok=True)
            if not self.vault.is_dir():
                return False, f"路径不是文件夹:{self.vault}"
            folder = self._default_dir()
            folder.mkdir(parents=True, exist_ok=True)
            with TemporaryFile(dir=folder) as probe:
                probe.write(b"ok")
            return True, None
        except (OSError, ValueError) as e:
            logger.error(f"obsidian test fail: {type(e).__name__}")
            return False, f"无法写入 Markdown 文件夹:{e}"

    async def list_notebooks(self) -> list[NotebookInfo]:
        """Obsidian 模式把整个 vault 当成一个 notebook。"""
        if not self.vault:
            return []
        options = storage.get_collection()
        return [NotebookInfo(
            id="obsidian", name=f"Obsidian Vault: {self.vault}",
            auto_organize=not self.config.defaultTargetDoc and options.enabled,
            confirm_folder=options.confirm,
        )]

    async def list_docs(self, _notebook_id: str) -> list[DocNode]:
        """列出默认目录下已有 Markdown 文件,供弹窗选择追加目标。"""
        return await asyncio.to_thread(self._list_docs)

    def _list_docs(self) -> list[DocNode]:
        if not self.vault:
            return []
        base = self._default_dir()
        if not base.exists():
            return []
        return self._build_tree(base)

    async def save(self, req: SaveRequest) -> SaveResult:
        if not self.vault:
            return SaveResult(ok=False, error="请先配置 Obsidian vault 或 Markdown 文件夹路径")
        async with _write_queue():
            cancelled = threading.Event()
            try:
                return await asyncio.to_thread(self._save, req, cancelled)
            except asyncio.CancelledError:
                cancelled.set()
                raise

    def _save(self, req: SaveRequest, cancelled: threading.Event) -> SaveResult:
        # 取消协程不会停止已开始的文件写入。保留线程锁，让写入完成后再释放。
        with _lock:
            if cancelled.is_set():
                return SaveResult(ok=False, error="已取消保存")
            return self._write_note(req)

    def _write_note(self, req: SaveRequest) -> SaveResult:
        assert self.vault is not None
        try:
            self.vault.mkdir(parents=True, exist_ok=True)
            if req.target_doc:
                path = self._resolve_target(req.target_doc)
                body = markdown_note(req.title, req.url, req.content, req.mode, include_frontmatter=False)
                path.parent.mkdir(parents=True, exist_ok=True)
                append_markdown(path, "\n\n---\n\n" + body)
                return SaveResult(ok=True, note_id=self._relative(path))

            options = storage.get_collection()
            if options.enabled:
                return save_organized(self.vault, self._new_note_path(req.title).parent, req, options)

            body = markdown_note(req.title, req.url, req.content, req.mode, include_frontmatter=True)
            path = create_markdown(self._new_note_path(req.title), body)
            logger.info("obsidian save ok")
            return SaveResult(ok=True, note_id=self._relative(path))
        except (OSError, ValueError) as e:
            logger.error(f"obsidian save fail: {type(e).__name__}")
            return SaveResult(ok=False, error=f"Obsidian/Markdown 写入失败:{e}")

    def _default_dir(self) -> Path:
        assert self.vault is not None
        return self._inside_vault(self.vault / self.default_folder)

    def _inside_vault(self, path: Path) -> Path:
        assert self.vault is not None
        try:
            if path.resolve().is_relative_to(self.vault.resolve()):
                return path
        except RuntimeError:
            raise ValueError("请检查笔记目录中是否有循环链接") from None
        raise ValueError("保存目标必须位于当前笔记库内")

    def _new_note_path(self, title: str) -> Path:
        from datetime import date

        base = self._inside_vault(self._default_dir() / date.today().isoformat())
        return base / f"{safe_filename(title)}.md"

    def _resolve_target(self, target_doc: str) -> Path:
        assert self.vault is not None
        raw = Path(target_doc)
        if not raw.suffix:
            raw = raw.with_suffix(".md")
        if raw.suffix.lower() not in {".md", ".markdown"} or reserved_filename(raw.name) or any(
            ":" in part and part != raw.anchor for part in raw.parts
        ):
            raise ValueError("请选择 Markdown 文件作为追加目标")
        path = self._inside_vault(self.vault / raw)
        if path.is_symlink():
            raise ValueError("请选择 Markdown 文件本身作为追加目标")
        return path

    def _relative(self, path: Path) -> str:
        assert self.vault is not None
        try:
            return path.relative_to(self.vault).as_posix()
        except ValueError:
            return str(path)

    def _build_tree(self, base: Path) -> list[DocNode]:
        nodes: list[DocNode] = []
        for child in sorted(base.iterdir(), key=lambda p: (p.is_file(), p.name.lower())):
            if child.name.startswith(".") or child.is_symlink() or (hasattr(child, "is_junction") and child.is_junction()):
                continue
            rel = self._relative(child)
            if child.is_dir():
                nodes.append(DocNode(id=rel, name=child.name, path=rel, type="Container", children=self._build_tree(child)))
            elif child.suffix.lower() == ".md":
                nodes.append(DocNode(id=rel, name=child.stem, path=rel, type="Page", children=[]))
        return nodes
