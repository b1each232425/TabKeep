"""只重试订阅读取过程中的临时网络错误，保留原有登录、限流和内容校验逻辑。"""

import asyncio
import ssl
from collections.abc import Awaitable, Callable
from typing import TypeVar

import httpx

T = TypeVar("T")
READ_ERRORS = (httpx.ConnectError, httpx.ConnectTimeout, httpx.ReadError,
               httpx.ReadTimeout, httpx.RemoteProtocolError)


def is_transient(error: BaseException) -> bool:
    """平台异常可能包装网络错误；仅检查明确的异常链，不根据提示文案猜测。"""
    transient = False
    cause: BaseException | None = error
    while cause is not None:
        if isinstance(cause, (ssl.SSLCertVerificationError, httpx.HTTPStatusError)):
            return False
        if isinstance(cause, READ_ERRORS):
            transient = True
        cause = cause.__cause__
    return transient


async def retry_read(read: Callable[[], Awaitable[T]]) -> T:
    """仅用于无副作用的 GET，已收到的 HTTP 错误状态不重试。"""
    try:
        return await read()
    except httpx.TransportError as exc:
        if not is_transient(exc):
            raise
    await asyncio.sleep(1)
    return await read()
