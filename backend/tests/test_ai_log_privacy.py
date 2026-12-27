"""用虚构内容检查 AI 和知识库日志，同时验证原来的返回值及回退行为。"""

import json
import sys
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from routers import classify
from schemas.classify import ClassifyRequest
from schemas.config import ModelConfig, TabCategory
from schemas.knowledge import EmbeddingConfig, KnowledgeCitation, KnowledgeConfig, RgbEvalImportRequest
from schemas.tab import TabData
from services import classifier, storage, summarizer
from services.knowledge import db, indexing, retrieval, rgb_benchmark
from services.note.base import SaveRequest, SaveResult


PRIVATE = "private-fixture-539"
URL = f"https://example.invalid/{PRIVATE}"
MODEL = ModelConfig(model="fake", baseURL=URL, apiKey=PRIVATE)


class AiLogPrivacyTests(unittest.IsolatedAsyncioTestCase):
    def assert_safe_log(self, log: Mock, *details: str) -> None:
        # 直接检查日志调用，既检查格式串和参数，也防止通过异常栈输出局部变量。
        calls = str(log.mock_calls)
        self.assertNotIn(PRIVATE, calls)
        log.exception.assert_not_called()
        for detail in details:
            self.assertIn(detail, calls)

    async def test_summary_keeps_markdown_without_logging_title(self) -> None:
        raw = json.dumps({"problem": "topic", "summary": PRIVATE})
        with (
            patch.object(summarizer, "logger") as log,
            patch.object(summarizer, "chat_completion", AsyncMock(return_value=raw)),
        ):
            markdown, original = await summarizer.summarize_content(MODEL, PRIVATE, URL, PRIVATE)
        self.assertEqual(original, raw)
        self.assertIn(PRIVATE, markdown)
        self.assert_safe_log(log, f"md_chars={len(markdown)}")

    def test_invalid_classifier_output_is_not_logged(self) -> None:
        with patch.object(classifier, "logger") as log:
            with self.assertRaises(json.JSONDecodeError):
                classifier.parse_classification(f"<think>{PRIVATE}</think>{{\n{PRIVATE}")
            with self.assertRaisesRegex(ValueError, "不是 JSON 对象"):
                classifier.parse_classification(json.dumps([PRIVATE]))
        self.assert_safe_log(log, "JSONDecodeError", "line=2", "list")

    async def test_classification_preserves_result_and_error_without_logging_either(self) -> None:
        req = ClassifyRequest(tabs=[TabData(id=7, title=PRIVATE, url=URL)],
                              categories=[TabCategory(id="draft", name=PRIVATE)])
        raw = json.dumps({"7": PRIVATE})
        with (
            patch.object(classify, "logger") as log,
            patch.object(storage, "get_model_config", return_value=MODEL),
            patch.object(classifier, "chat_completion", AsyncMock(side_effect=[raw, RuntimeError(PRIVATE)])),
        ):
            result = await classify.classify(req)
            failure = await classify.classify(req)
        self.assertEqual(result.result, {7: PRIVATE})
        self.assertEqual(result.raw, raw)
        self.assertEqual(failure.error, PRIVATE)
        self.assert_safe_log(log, "tabs=1", "categories=1", "results=1", "RuntimeError")

    async def test_failed_indexing_logs_only_stages_and_error_types(self) -> None:
        req = SaveRequest(title=PRIVATE, url=URL, notebook_id=PRIVATE, content=PRIVATE)
        result = db.IndexResult(document_id=PRIVATE, indexed=True, chunk_count=0)
        with (
            patch.object(indexing, "logger") as log,
            patch.object(storage, "get_knowledge_config", return_value=KnowledgeConfig()),
            patch.object(storage, "get_note_adapter", return_value=None),
            patch("services.knowledge.background.enqueue_saved", side_effect=RuntimeError(PRIVATE)),
            patch.object(db, "upsert_document", return_value=(result, [])),
            patch.object(indexing.graph, "index_document_graph", side_effect=ValueError(PRIVATE)),
            patch.object(db, "mark_document_error") as mark,
        ):
            await indexing.index_saved_note(req, SaveResult(ok=True))
            _, _, error = indexing.index_local(source_type="test", title=PRIVATE, content=PRIVATE)
        self.assertEqual(error, f"知识图谱更新失败: ValueError: {PRIVATE}")
        mark.assert_called_once_with(PRIVATE, error)
        self.assert_safe_log(log, "索引收藏", "RuntimeError", "知识图谱", "ValueError")

    async def test_search_and_hit_test_keep_fallback_diagnostics_private(self) -> None:
        config = KnowledgeConfig(embedding=EmbeddingConfig(enabled=True, apiKey=PRIVATE))
        item = KnowledgeCitation(documentId="doc", chunkId="c", title=PRIVATE, sourceType="test", content=PRIVATE)
        with (
            patch.object(retrieval, "logger") as log,
            patch.object(storage, "get_knowledge_config", return_value=config),
            patch.object(retrieval.vector_store, "availability", return_value=(True, None)),
            patch.object(db, "get_fts_correction_candidates", return_value={}),
            patch.object(db, "search_fts", return_value=[item]),
            patch.object(db, "search_fts_hits", return_value=[db.FtsSearchHit(item, 1.0)]),
            patch.object(db, "get_chunks_by_ids", return_value={}),
            patch.object(retrieval, "embed_texts", side_effect=ValueError(PRIVATE)),
            patch.object(retrieval, "rerank_citations", side_effect=RuntimeError(PRIVATE)),
        ):
            for search in (retrieval.search_knowledge, retrieval.hit_test_knowledge):
                with self.subTest(search=search.__name__):
                    log.reset_mock()
                    result = await search(PRIVATE, query_rewriter=AsyncMock(side_effect=OSError(PRIVATE)))
                    self.assertEqual(result.sourceMode, "fts")
                    self.assertEqual(result.items[0].content, PRIVATE)
                    self.assertEqual(result.rerankMessage, f"Rerank 失败，已使用 RRF 排序: RuntimeError: {PRIVATE}")
                    if search is retrieval.hit_test_knowledge:
                        self.assertEqual(result.vectorMessage, f"向量检索失败: ValueError: {PRIVATE}")
                    self.assert_safe_log(log, "OSError", "向量检索", "ValueError", "Rerank", "RuntimeError")

    async def test_rgb_vector_failures_do_not_log_content_or_paths(self) -> None:
        config = KnowledgeConfig(embedding=EmbeddingConfig(enabled=True, apiKey=PRIVATE))
        req = RgbEvalImportRequest(fileName="test.jsonl", content=json.dumps({"query": PRIVATE, "positive": [PRIVATE]}))
        with (
            patch.object(rgb_benchmark, "logger") as log,
            patch.object(storage, "get_knowledge_config", return_value=config),
            patch.object(rgb_benchmark, "init_db"),
            patch.object(rgb_benchmark, "_connection"),
            patch.object(rgb_benchmark, "get_status"),
            patch.object(rgb_benchmark, "_vector_count", return_value=0),
            patch.object(rgb_benchmark, "embed_texts", side_effect=[ValueError(PRIVATE), [[1.0]]]),
            patch.object(rgb_benchmark, "_replace_vector_index", side_effect=RuntimeError(PRIVATE)),
            patch.dict(sys.modules, {"lancedb": Mock()}),
            patch.object(rgb_benchmark, "_lance_dir", side_effect=OSError(PRIVATE)),
        ):
            await rgb_benchmark.import_dataset(req)
            await rgb_benchmark.import_dataset(req)
        self.assert_safe_log(log, "RGB Embedding", "ValueError", "passages=1",
                             "LanceDB", "RuntimeError", "vectors=1", "清理", "OSError")


if __name__ == "__main__":
    unittest.main()
