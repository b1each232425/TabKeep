"""话题分析接口。引用编号仅在本次请求中有效。"""
from typing import Literal

from pydantic import BaseModel, Field


class Sample(BaseModel):
    platform: Literal["本地资讯", "百度贴吧", "小黑盒", "知乎", "微博", "抖音", "哔哩哔哩"]
    kind: Literal["内容", "评论"]
    text: str = Field(min_length=1, max_length=300)


class TopicRequest(BaseModel):
    query: str = Field(min_length=1, max_length=160)
    samples: list[Sample] = Field(min_length=1, max_length=56)


class Finding(BaseModel):
    view: str = Field(min_length=1, max_length=240)
    refs: list[int] = Field(min_length=1, max_length=5, strict=True)
    kind: Literal["观点", "争议", "平台差异"] = "观点"


class Keyword(BaseModel):
    term: str
    refs: list[int]


class Report(BaseModel):
    findings: list[Finding] = Field(min_length=1, max_length=12)
    sentiments: dict[str, list[int]] = Field(default_factory=dict)
    keywords: list[Keyword] = Field(default_factory=list)
