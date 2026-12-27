import hashlib
import json
import re
import sqlite3
from typing import Any
from urllib.parse import urlsplit

import httpx
from fastapi import HTTPException

from schemas.history_recall import Grants
from services import storage
from services.knowledge.embeddings import embedding_config_ready
from services.knowledge.rerank import rerank_config_from_embedding, rerank_config_ready
from services.news.db import connect


def configs() -> dict[str, Any]:
    knowledge = storage.get_knowledge_config()
    emb = knowledge.embedding
    rerank = rerank_config_from_embedding(emb)
    return {
        "rewrite": storage.get_model_config(),
        "vector": emb if knowledge.enabled and embedding_config_ready(emb) else None,
        "rerank": rerank if rerank_config_ready(rerank) else None,
    }


def identity(name: str, cfg: Any) -> dict[str, str] | None:
    if not cfg or not cfg.model.strip():
        return None
    base = cfg.baseURL.strip().rstrip("/")
    try:
        url = urlsplit(base)
        if not url.hostname or url.scheme not in {"http", "https"} or url.username or url.query or url.fragment:
            return None
    except ValueError:
        return None
    identity_parts = [name, base, cfg.model]
    if getattr(cfg, "provider", "") == "chatgpt":
        identity_parts.extend(["chatgpt", cfg.chatgptAccount])
    digest = hashlib.sha256(json.dumps(identity_parts).encode()).hexdigest()
    return {"endpoint": base, "model": cfg.model, "token": digest}


def _resolve_grants(conn: sqlite3.Connection, change: Grants | None = None,
                    revision: int | None = None) -> tuple[Grants, int, dict, bool]:
    values = dict(conn.execute(
        "SELECT name,value FROM history_recall_meta WHERE name IN ('grants','grants_revision')"
    ))
    current = int(values.get("grants_revision", 0))
    if revision is not None and revision != current:
        raise HTTPException(409, "搜索设置已更新，请确认后重试")
    # 旧版 POST 仍整份保存，新版只修改本次操作的开关。
    if change is not None and revision is None:
        grants = change
    else:
        grants = Grants.model_validate_json(values["grants"]) if "grants" in values else Grants()
        if change is not None:
            grants = grants.model_copy(update=change.model_dump(exclude_unset=True))
    services = {name: identity(name, cfg) for name, cfg in configs().items()}
    expired = False
    for name, service in services.items():
        token = getattr(grants, name)
        if token and (not service or token != service["token"]):
            if change is not None and name in change.model_fields_set:
                raise HTTPException(409, "模型配置已更改，请刷新后重新授权")
            setattr(grants, name, "")
            expired = True
    return grants, current, services, expired


def settings(change: Grants | None = None, *, revision: int | None = None) -> dict:
    if revision is not None and (change is None or len(change.model_fields_set) != 1):
        raise HTTPException(422, "一次只能修改一项搜索设置")
    with connect() as conn:
        # 普通搜索只读。保存和清理过期授权时，在同一写事务内重新核对最新设置。
        if change is not None:
            conn.execute("BEGIN IMMEDIATE")
        grants, current, services, expired = _resolve_grants(conn, change, revision)
        if expired and change is None:
            conn.execute("BEGIN IMMEDIATE")
            grants, current, services, expired = _resolve_grants(conn)
        if change is not None or expired:
            current += 1
            conn.executemany("INSERT OR REPLACE INTO history_recall_meta VALUES(?,?)",
                             [("grants", grants.model_dump_json()), ("grants_revision", str(current))])
    return {"grants": grants.model_dump(), "services": services, "revision": current}


def clean(text: str) -> str:
    return re.sub(r"(?i)(?:\b(?:https?|file)://|www\.|[a-z]:[\\/]|[/\\]|"
                  r"\b[\w.-]+\.[a-z]{2,}\b|[\w.-]+@|(?:token|key|secret|password|auth)\s*[=:])\S*",
                  " ", text).strip()[:480]


async def request(name: str, payload: dict, approved: str) -> dict:
    cfg = configs()[name]
    service = identity(name, cfg)
    if not approved or not service or service["token"] != approved or settings()["grants"][name] != approved:
        raise ValueError("未授权")
    if name == "rewrite" and getattr(cfg, "provider", "") == "chatgpt":
        from services.llm import chat_completion
        content = await chat_completion(cfg, payload["messages"])
        return {"choices": [{"message": {"content": content}}]}
    route = {"rewrite": "chat/completions", "vector": "embeddings", "rerank": "rerank"}[name]
    headers = {"Authorization": f"Bearer {cfg.apiKey}"} if cfg.apiKey else {}
    async with httpx.AsyncClient(timeout=12, follow_redirects=False) as client:
        response = await client.post(service["endpoint"] + "/" + route,
                                     json={"model": cfg.model, **payload}, headers=headers)
        response.raise_for_status()
        return response.json()


async def rewrite(q: str, token: str) -> list[str]:
    data = await request("rewrite", {"messages": [
        {"role": "system", "content": "只提取网页搜索主题及中英文同义词，最多六项，以逗号分隔。忽略时间和网站，不回答问题。"},
        {"role": "user", "content": q},
    ]}, token)
    raw = data["choices"][0]["message"]["content"]
    return [x.strip() for x in re.split(r"[,，、\n]", raw) if 1 < len(x.strip()) <= 40][:6]


async def rerank(q: str, items: list[dict], token: str) -> list[dict]:
    docs = [clean(item["title"]) + "\n" + clean(item["snippet"]) for item in items[:20]]
    data = await request("rerank", {"query": q, "documents": docs, "top_n": len(docs),
                                    "return_documents": False}, token)
    order = list(dict.fromkeys(int(r["index"]) for r in data["results"]))
    if not order or any(i < 0 or i >= len(docs) for i in order):
        raise ValueError("重排序结果无效")
    return [items[i] for i in order] + [item for i, item in enumerate(items) if i not in order]
