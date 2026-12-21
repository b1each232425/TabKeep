"""Run against a disposable local snapshot; never bootstrap the live profile."""
import asyncio
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from contextlib import closing

ROOT = Path(__file__).resolve().parents[1]
BACKEND = ROOT / "backend"
SOURCE = BACKEND / "data"
sys.path.insert(0, str(BACKEND))


async def check(stage: str) -> None:
    from services import config_vault, storage
    from services.knowledge import db, background as bg, vector_store, indexing
    from services.note.base import SaveRequest, SaveResult

    raw = json.loads((SOURCE / "config.json").read_text(encoding="utf-8"))
    config = raw["knowledgeConfig"]
    config["markdownPaths"] = []
    ref = raw.get("credentials", {}).get("embedding")
    config_vault.restore({"knowledgeConfig": config, "credentials": {"embedding": ref}})
    storage._state["knowledgeConfig"] = config
    bg.initialize()
    if not bg.status()["semantic"] or not bg.status()["enabled"]:
        raise RuntimeError("本机未启用语义检索或凭据不可用")
    print("模型", storage.get_knowledge_config().embedding.model)
    if stage == "prepare":
        with db.connection() as conn:
            print("副本状态", [tuple(r) for r in conn.execute(
                "SELECT embedding_status,COUNT(*) FROM documents GROUP BY 1")])
            conn.execute("DELETE FROM chunk_fts WHERE rowid=(SELECT MIN(rowid) FROM chunk_fts)")
            large = conn.execute("SELECT id,chunk_count FROM documents WHERE chunk_count BETWEEN 17 AND 31 ORDER BY chunk_count LIMIT 1").fetchone()
        if large:
            vector_store.delete_documents([large[0]])
            bg.record("test-size", str(large[1]))
            print("模拟丢失向量的文档分块数", large[1])
        await indexing.index_saved_note(
            SaveRequest(title="后台验收", url="https://example.org/knowledge", notebook_id="test",
                        mode="full", content="数据库更新中断后，从上次提交的任务继续建立索引。"),
            SaveResult(ok=True, note_id="test-resume"))
        bg.request_sync()
        if not await bg.step() or bg.status()["pending"] < 1:
            raise RuntimeError("任务未入队")
        print("已建立本地索引，在生成向量前退出", bg.status()["pending"], flush=True)
        os._exit(73)

    calls = []
    original = bg.embed_texts

    async def counted(model, texts):
        if stage == "interrupt" and calls and calls[-1] == 16:
            print("首批 16 个分块已持久化，在下一批请求前强制退出", flush=True)
            os._exit(74)
        calls.append(len(texts))
        return await original(model, texts)

    bg.embed_texts = counted
    size = bg.progress("test-size")
    if stage == "interrupt" and not size:
        raise SystemExit(74)
    for iteration in range(2):
        if iteration:
            calls.clear()
            bg.request_sync()
        while await bg.step():
            if len(calls) > 15:
                raise RuntimeError("本次验证超出小批量限制")
        print("轮次", iteration + 1, "模型请求批次", calls, "状态", bg.status())
        if size and not iteration and (int(size) - 16 not in calls or 16 in calls):
            raise RuntimeError("分批续传失败")
        if bg.status()["pending"] or (iteration and calls):
            raise RuntimeError("未完成或重复请求")
        with db.connection() as conn:
            ids = {r[0] for r in conn.execute("SELECT id FROM chunks")}
            fts = {r[0] for r in conn.execute("SELECT chunk_id FROM chunk_fts")}
            failed = conn.execute("SELECT COUNT(*) FROM chunks WHERE embedding_status!='ready'").fetchone()[0]
        missing = ids - vector_store.chunk_ids()
        print("分块", len(ids), "全文缺失", len(ids - fts), "向量缺失", len(missing), "未就绪", failed)
        if missing or failed or ids != fts:
            raise RuntimeError("索引不一致")


if __name__ == "__main__":
    lab = ROOT / ".tmp/knowledge-lab"
    lab.mkdir(parents=True, exist_ok=True)
    if len(sys.argv) == 1:
        with tempfile.TemporaryDirectory(dir=lab) as directory:
            dest = Path(directory)
            with closing(sqlite3.connect((SOURCE / "knowledge.db").as_uri() + "?mode=ro", uri=True)) as source:
                with closing(sqlite3.connect(dest / "knowledge.db")) as output:
                    source.backup(output)
            shutil.copytree(SOURCE / "knowledge.lance", dest / "knowledge.lance")
            for phase, expected in (("prepare", 73), ("interrupt", 74), ("resume", 0)):
                result = subprocess.run([sys.executable, "-Bu", __file__, phase],
                                        env=dict(os.environ, TABKEEP_DATA_DIR=directory), cwd=dest, timeout=300)
                if result.returncode != expected:
                    raise SystemExit(1)
    else:
        dest = Path(os.environ["TABKEEP_DATA_DIR"]).resolve()
        if dest.parent != lab.resolve() or dest != Path.cwd():
            raise RuntimeError("拒绝在隔离目录外运行")
        asyncio.run(check(sys.argv[1]))
