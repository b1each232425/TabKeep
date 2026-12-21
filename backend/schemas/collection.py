"""网页收藏的本地整理规则。"""
import re
from typing import Literal
from pydantic import BaseModel, Field, field_validator

Kind = Literal["开源项目", "技术文章", "论坛讨论", "学术论文", "教程", "新闻", "软件产品", "其他"]


class CollectionRule(BaseModel):
    domain: str = Field(default="", max_length=255)
    kind: Kind
    folder: str = Field(default="", max_length=512)
    tags: str = Field(default="", max_length=256)

    @field_validator("domain")
    @classmethod
    def clean_domain(cls, value: str) -> str:
        host = value.strip().lower().strip(".")
        if host and not re.fullmatch(r"[\w-]+(?:\.[\w-]+)*", host):
            raise ValueError("请输入纯域名，例如 github.com")
        return host.encode("idna").decode() if host else ""


class CollectionSettings(BaseModel):
    enabled: bool = False
    confirm: bool = True
    similar: bool = True
    learn: bool = False
    create: bool = False
    fallback: str = Field(default="", max_length=512)
    preferences: str = Field(default="", max_length=3000)
    templates: bool = True
    tags: bool = True
    dedupe: bool = True
    related: bool = False
    rules: list[CollectionRule] = Field(default_factory=list, max_length=100)


class CollectionPreview(BaseModel):
    settings: CollectionSettings | None = None
    content: str = Field(default="", max_length=12000)
    title: str = Field(default="", max_length=1024)
    url: str = Field(max_length=8192)
