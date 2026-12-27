"""
LLM 调用统一封装。

整个后端所有需要调大模型的地方(分类 / 摘要)都通过这一个 chat_completion() 走。
- 用 OpenAI 兼容协议,所以 modelConfig.baseURL 可以指向 OpenAI / DeepSeek / MiniMax 等
- 不主动发送 temperature,让模型使用自己的默认值(兼容仅支持默认温度的推理模型)
- 推理方式由模型服务决定
- 统一捕获鉴权 / 限流 / 网络 / API 错误,让上层用 try/except 处理
"""
import asyncio
import sys
import time
from types import ModuleType
from collections.abc import Awaitable, Callable

from loguru import logger

from schemas.config import ModelConfig


def _load_sdk() -> ModuleType:
    import openai
    return openai


async def model_sdk() -> ModuleType:
    # 首次导入较慢，避免阻塞本地服务的事件循环。
    return await asyncio.to_thread(_load_sdk)


def build_chat_completion_kwargs(
    config: ModelConfig,
    messages: list[dict],
) -> dict[str, object]:
    """只传模型和消息，保留服务商默认的推理和采样设置。"""
    return {"model": config.model, "messages": messages}


# ─────────────────────────────────────────────────────────────
# 唯一公开函数:所有 LLM 调用的入口
# ─────────────────────────────────────────────────────────────
observer: Callable[[ModelConfig, list[dict], str], Awaitable[str]] | None = None


def chat_completion(config: ModelConfig, messages: list[dict]) -> Awaitable[str]:
    if observer is not None:
        # Capture only the caller module before wait_for/create_task changes the stack.
        return observer(config, messages, sys._getframe(1).f_globals.get("__name__", ""))
    return complete_request(config, messages)


def _responses_input(messages: list[dict]) -> list[dict]:
    """仅为订阅通道转换图文消息，保留原始消息及多图顺序。"""
    result = []
    for message in messages:
        content = message.get("content")
        if not isinstance(content, list):
            result.append(message)
            continue
        parts = []
        for part in content:
            if part["type"] == "text":
                parts.append({"type": "input_text", "text": part["text"]})
            elif part["type"] == "image_url":
                image = part["image_url"]
                parts.append({"type": "input_image", "image_url": image["url"],
                              "detail": image.get("detail", "auto")})
            else:
                parts.append(part)
        result.append({**message, "content": parts})
    return result


async def complete_request(config: ModelConfig, messages: list[dict],
                           report_model: Callable[[str | None], None] | None = None) -> str:
    """
    给定 LLM 配置和消息列表,返回模型输出的 content 字符串。

    错误处理:
    - AuthenticationError → 401 / key 无效,直接 raise(调用方应 catch)
    - RateLimitError → 限流,直接 raise
    - APIConnectionError / APIError → 网络或服务端问题,直接 raise
    """
    logger.info(f"LLM input omitted from logs; message_count={len(messages)}")
    if config.provider == "chatgpt":
        from services.chatgpt_plan import complete
        return await complete(config.chatgptAccount, config.chatgptModel, _responses_input(messages),
                              report_model=report_model)
    sdk = await model_sdk()
    client = sdk.AsyncOpenAI(
        api_key=config.apiKey,
        base_url=config.baseURL,
    )
    start = time.time()
    try:
        resp = await client.chat.completions.create(**build_chat_completion_kwargs(config, messages))
    except sdk.APIError as exc:
        # 接口错误可能回显截图或用户输入，只记录类型和状态码。
        logger.error(f"LLM 请求失败 {type(exc).__name__} status={getattr(exc, 'status_code', None)}")
        raise

    duration = time.time() - start
    if report_model:
        report_model(getattr(resp, "model", None))
    content = resp.choices[0].message.content or ""
    usage = resp.usage
    logger.info(
        f"LLM 调用成功 model={config.model} {duration:.2f}s "
        f"tokens={usage.prompt_tokens if usage else '?'}+{usage.completion_tokens if usage else '?'}"
    )
    return content
