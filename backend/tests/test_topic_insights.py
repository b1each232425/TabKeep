import unittest
from unittest.mock import AsyncMock, MagicMock, patch
from fastapi import HTTPException
from services.news import topic_insights as ti


class TopicInsightsTest(unittest.IsolatedAsyncioTestCase):
    def test_partial_report(self) -> None:
        report = ti.parse_report('{"findings":[{"view":"越界","refs":[1,3]},'
                                 '{"view":"布尔","refs":[true]},{"view":"可用","refs":["2",2]}]}', 2)
        self.assertEqual(report.findings, [ti.Finding(view="可用", refs=[2])])
        self.assertEqual(report.sentiments, {})
        self.assertEqual(report.keywords, [])

    def test_attitudes_count_only_unambiguous_comments(self) -> None:
        samples = [
            ti.Sample(platform="知乎", kind="评论", text="启动速度够快"),
            ti.Sample(platform="知乎", kind="内容", text="更新启动速度"),
            ti.Sample(platform="百度贴吧", kind="评论", text="速度太慢"),
            ti.Sample(platform="知乎", kind="评论", text="一般"),
        ]
        report = ti.parse_report(
            '{"findings":[{"kind":"平台差异","view":"同平台","refs":[1,2]},'
            '{"kind":"争议","view":"单边","refs":[1,1]},'
            '{"kind":"平台差异","view":"对速度评价相反","refs":[1,3]},'
            '{"kind":"争议","view":"速度","refs":[3,1]}],'
            '"sentiments":{"正面":[1,1,2,4,100],"负面":["3",4],"中性":[true,0,3.5]},'
            '"keywords":["启动","速度","速度","不存在","更新",false]}', len(samples), samples)
        self.assertEqual([f.kind for f in report.findings], ["平台差异", "争议"])
        self.assertEqual(report.sentiments, {"正面": [1], "中性": [], "负面": [3]})
        self.assertEqual([(k.term, k.refs) for k in report.keywords], [("速度", [1,2,3]), ("启动", [1,2])])

    def test_response_errors(self) -> None:
        for answer, detail in [("", "没有返回"), ("not json", "格式"), ('{"findings":[]}', "未提取")]:
            with self.assertRaises(HTTPException) as error:
                ti.parse_report(answer, 2)
            self.assertIn(detail, error.exception.detail)

    @patch.object(ti.storage, "get_model_config")
    @patch.object(ti, "chat_completion", new_callable=AsyncMock)
    async def test_references_and_redaction(self, chat: AsyncMock, config: MagicMock) -> None:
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
