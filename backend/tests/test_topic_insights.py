import unittest
from unittest.mock import AsyncMock, patch
from fastapi import HTTPException
from services.news import topic_insights as ti


class TopicInsightsTest(unittest.IsolatedAsyncioTestCase):
    def test_partial_report(self) -> None:
        report = ti.parse_report('{"findings":[{"view":"越界","refs":[1,3]},'
                                 '{"view":"布尔","refs":[true]},{"view":"可用","refs":["2",2]}]}', 2)
        self.assertEqual(report.model_dump(), {"findings": [{"view": "可用", "refs": [2]}]})

    def test_response_errors(self) -> None:
        for answer, detail in [("", "没有返回"), ("not json", "格式"), ('{"findings":[]}', "未提取")]:
            with self.assertRaises(HTTPException) as error:
                ti.parse_report(answer, 2)
            self.assertIn(detail, error.exception.detail)

    @patch.object(ti.storage, "get_model_config")
    @patch.object(ti, "chat_completion", new_callable=AsyncMock)
    async def test_references_and_redaction(self, chat, config):
        body = ti.TopicRequest(query="主题", samples=[ti.Sample(
            platform="知乎", kind="评论", text="反馈 @测试 https://example.com 13800138000")])
        chat.return_value = '{"findings":[{"view":"观点","refs":[1]}]}'
        report = await ti.analyze(body)
        self.assertEqual(report.findings[0].refs, [1])
        for term in ["@测试", "example.com", "13800138000"]:
            self.assertNotIn(term, str(chat.call_args.args[1]))
        chat.return_value = '{"findings":[{"view":"观点","refs":[2]}]}'
        with self.assertRaises(HTTPException) as error:
            await ti.analyze(body)
        self.assertEqual(error.exception.status_code, 502)
        config.return_value = None
        with self.assertRaises(HTTPException) as error:
            await ti.analyze(body)
        self.assertEqual(error.exception.status_code, 409)
