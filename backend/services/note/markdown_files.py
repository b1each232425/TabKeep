"""本地 Markdown 和 Obsidian 共用的文件写入保护。"""
import codecs
from dataclasses import dataclass
import hashlib
from itertools import count
import os
from pathlib import Path
from typing import BinaryIO
from uuid import uuid4


def normalized_lines(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n")


def create_markdown(path: Path, text: str) -> Path:
    """先在同一目录写完整，再独占文件名；外部程序抢先保存时换下一个名字。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.parent / f".tabkeep-{uuid4().hex}.tmp"
    stream = temporary.open("x", encoding="utf-8")
    try:
        with stream:
            text = normalized_lines(text)
            if stream.write(text) != len(text):
                raise OSError("笔记未能完整写入，请检查可用空间后重试")
            stream.flush()
            os.fsync(stream.fileno())
        for index in count(1):
            candidate = path if index == 1 else path.with_name(f"{path.stem}-{index}{path.suffix}")
            try:
                if os.name == "nt":
                    temporary.rename(candidate)
                else:
                    # POSIX rename 会覆盖目标，硬链接则在目标已存在时失败。
                    os.link(temporary, candidate)
                return candidate
            except FileExistsError:
                continue
    finally:
        temporary.unlink(missing_ok=True)


@dataclass(frozen=True)
class AppendedText:
    start: int
    end: int
    digest: bytes

    def still_present(self, path: Path) -> bool:
        # 仅在短时间重复操作时校验上次写入的片段，不扫描整本笔记。
        if not path.is_file():
            return False
        with path.open("rb") as stream:
            if stream.seek(0, os.SEEK_END) != self.end:
                return False
            stream.seek(self.start)
            digest = hashlib.sha256()
            remaining = self.end - self.start
            while remaining > 0:
                chunk = stream.read(min(65536, remaining))
                if not chunk:
                    return False
                digest.update(chunk)
                remaining -= len(chunk)
            return digest.digest() == self.digest


def _text_format(stream: BinaryIO, length: int) -> tuple[str, str]:
    """保留旧笔记的 BOM 和换行风格，拒绝在非文本或未知编码后拼接 UTF-8。"""
    if not length:
        return "utf-8", os.linesep
    stream.seek(0)
    sample = stream.read(4096)
    encoding = "utf-8"
    if sample.startswith(codecs.BOM_UTF16_LE):
        encoding = "utf-16-le"
    elif sample.startswith(codecs.BOM_UTF16_BE):
        encoding = "utf-16-be"
    try:
        head = codecs.getincrementaldecoder(encoding)().decode(sample, final=len(sample) == length)
    except UnicodeDecodeError:
        raise ValueError("请将目标笔记另存为 UTF-8 后再追加") from None
    if "\x00" in head or (encoding != "utf-8" and length % 2):
        raise ValueError("目标文件不是可追加的 Markdown 文本")
    newline = "\r\n" if "\r\n" in head else "\n" if "\n" in head else os.linesep
    return encoding, newline


def append_markdown(path: Path, text: str, header: str = "") -> AppendedText:
    """单次追加，遇到部分写入时只回退本次写入且仍位于末尾的内容。"""
    with path.open("a+b", buffering=0) as stream:
        start = stream.seek(0, os.SEEK_END)
        encoding, newline = _text_format(stream, start)
        text = (header if not start else "") + text
        data = normalized_lines(text).replace("\n", newline).encode(encoding)
        if stream.seek(0, os.SEEK_END) != start:
            raise OSError("目标笔记正在被修改，请稍后重试")
        try:
            if stream.write(data) != len(data):
                raise OSError("笔记未能完整写入，请检查可用空间后重试")
        except OSError:
            end = stream.tell()
            if start < end <= start + len(data) and stream.seek(0, os.SEEK_END) == end:
                stream.seek(start)
                if stream.read(end - start) == data[:end - start]:
                    stream.truncate(start)
            raise
        return AppendedText(start, start + len(data), hashlib.sha256(data).digest())
