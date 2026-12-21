"""
本地 API token 校验。

TabKeep 后端只监听 127.0.0.1。API 默认校验 `X-TabKeep-Token`；资讯网页使用
仅限 `/news/*` 的短时 HttpOnly 会话 Cookie。开发环境可通过 TABKEEP_DISABLE_AUTH=1 关闭校验。
"""
import os
import hashlib

from fastapi import Header, HTTPException

from services import storage


def is_auth_disabled() -> bool:
    """开发环境开关。值为 1/true/yes/on 时跳过本地 token 校验。"""
    return os.getenv("TABKEEP_DISABLE_AUTH", "").strip().lower() in {"1", "true", "yes", "on"}


def token_digest(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def valid_token(token: str | None) -> bool:
    expected = storage.get_api_token()
    return bool(expected and isinstance(token, str) and token and (
        token == expected or token_digest(token) in storage.paired_browsers()
    ))


def require_owner(x_tabkeep_token: str | None = Header(default=None)) -> None:
    if not is_auth_disabled() and (not x_tabkeep_token or storage.get_api_token() != x_tabkeep_token):
        raise HTTPException(401, "请从桌面端管理连接")


def require_api_token(x_tabkeep_token: str | None = Header(default=None)) -> None:
    """校验本地 API token。未初始化时提示用户先打开扩展完成同步。"""
    if is_auth_disabled():
        return
    expected = storage.get_api_token()
    if not expected:
        raise HTTPException(status_code=401, detail="请先启动 TabKeep 桌面端")
    if not valid_token(x_tabkeep_token):
        raise HTTPException(status_code=401, detail="连接未授权，请在浏览器扩展中发起配对")
