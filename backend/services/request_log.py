"""用路由模板定位失败请求，不记录用户网址、会话或工作空间标识。"""
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from logger import logger


class RequestLogMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def send_response(message: Message) -> None:
            if message["type"] == "http.response.start" and message["status"] >= 400:
                # 路由仅在匹配后可用。找不到时也不能退回到请求本身的路径。
                route = getattr(scope.get("route"), "path", None) or "<unknown>"
                method = scope["method"]
                if method not in {"GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"}:
                    method = "HTTP"
                logger.warning("{} {} {}", method, route, message["status"])
            await send(message)

        await self.app(scope, receive, send_response)
