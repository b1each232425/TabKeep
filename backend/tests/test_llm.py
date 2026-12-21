import sys
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from schemas.config import ModelConfig
from services.llm import build_chat_completion_kwargs


class LlmConfigTestCase(unittest.TestCase):
    def test_standard_model_request_omits_thinking_extension_by_default(self) -> None:
        config = ModelConfig(
            model="gpt-4o-mini",
            baseURL="https://api.openai.com/v1",
            apiKey="test-key",
        )

        kwargs = build_chat_completion_kwargs(config, [{"role": "user", "content": "hi"}])

        self.assertEqual(kwargs["model"], "gpt-4o-mini")
        self.assertNotIn("temperature", kwargs)
        self.assertNotIn("extra_body", kwargs)

    def test_old_thinking_setting_is_ignored(self) -> None:
        for url in ("https://api.siliconflow.cn/v1", "https://generativelanguage.googleapis.com/v1beta/openai/"):
            with self.subTest(url=url):
                config = ModelConfig.model_validate({
                    "model": "test-model", "baseURL": url, "apiKey": "test-key", "enableThinking": True,
                })
                self.assertNotIn("enableThinking", config.model_dump())
                messages = [{"role": "user", "content": "hi"}]
                self.assertEqual(build_chat_completion_kwargs(config, messages), {
                    "model": "test-model", "messages": messages,
                })


if __name__ == "__main__":
    unittest.main()
