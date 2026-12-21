"""配置文件只保留随机凭据引用。新凭据回读成功后才原子替换旧文件。"""
import json
import re
from copy import deepcopy
from pathlib import Path
from typing import Any
from uuid import uuid4

from services.news.xiaoheihe_auth import WindowsCredentialVault

MASK = "••••••••"
FIELDS = {
    "model": ("modelConfig", "apiKey"),
    "embedding": ("knowledgeConfig", "embedding", "apiKey"),
    "siyuan": ("noteAdapter", "token"),
    "local": ("apiToken",),
    "legacyEmbedding": ("legacyEmbeddingKey",),
}
vault = WindowsCredentialVault()


def target(kind: str, ref: str) -> str:
    if not re.fullmatch("[0-9a-f]{32}", ref):
        raise ValueError("凭据引用无效")
    return f"TabKeep/{kind}/{ref}"


def field(data: dict[str, Any], keys: tuple[str, ...]) -> dict[str, Any]:
    for key in keys[:-1]:
        data = data.get(key) or {}
    return data


def restore(data: dict[str, Any]) -> bool:
    migrate = False
    for kind, keys in FIELDS.items():
        node = field(data, keys)
        ref = data.get("credentials", {}).get(kind)
        if ref:
            blob = vault._read_blob(target(kind, ref))
            if not blob:
                if kind == "local":
                    raise RuntimeError("本机连接凭据不可用，请检查 Windows 凭据管理器")
                node[keys[-1]] = ""
                data["credentials"].pop(kind)
                continue
            node[keys[-1]] = blob.decode()
        elif node.get(keys[-1]):
            migrate = True
    return migrate


def cleanup(names: list[str]) -> None:
    for name in names:
        try:
            vault._delete_blob(name)
        except OSError:
            # 文件已经提交，清理旧条目失败不应回滚新配置。
            pass


def persist(path: Path, state: dict[str, Any], previous: dict[str, Any]) -> None:
    data = deepcopy(state)
    refs = {}
    created = []
    obsolete = []
    tmp = path.with_suffix(f".{uuid4().hex}.tmp")
    try:
        for kind, keys in FIELDS.items():
            node = field(data, keys)
            secret = node.pop(keys[-1], None)
            old = previous.get("credentials", {}).get(kind)
            if old and secret and secret == field(previous, keys).get(keys[-1]):
                refs[kind] = old
                continue
            if old:
                obsolete.append(target(kind, old))
            if not secret:
                continue
            ref = uuid4().hex
            name = target(kind, ref)
            payload = secret.encode()
            vault._write_blob(name, payload)
            created.append(name)
            if vault._read_blob(name) != payload:
                raise OSError("凭据回读校验失败")
            refs[kind] = ref
        data["credentials"] = refs
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(path)
    except Exception:
        cleanup(created)
        raise
    finally:
        tmp.unlink(missing_ok=True)
    state["credentials"] = refs
    cleanup(obsolete)
