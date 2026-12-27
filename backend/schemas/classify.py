"""标签页主题分类和本地按域名整理的协商。"""
from typing import Literal

from pydantic import BaseModel
from schemas.tab import TabData
from schemas.config import TabCategory


class ClassifyRequest(BaseModel):
    tabs: list[TabData]
    categories: list[TabCategory] | None = None
    # 只有支持域名分组的新版客户端才会请求回退。
    domainFallback: bool = False


class ClassifyResponse(BaseModel):
    mode: Literal["topic", "domain"] = "topic"
    result: dict[int, str] = {}      # tabId(int) → 分类名(str)
    raw: str | None = None
    error: str | None = None         # 失败时填错误信息
