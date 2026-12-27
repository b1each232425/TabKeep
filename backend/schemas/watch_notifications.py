"""网页监控通知设置与送达回执。"""

from typing import Literal

from pydantic import BaseModel, Field, model_validator


class NoticeSettings(BaseModel, extra="forbid"):
    quiet: bool = False
    start: str = Field(default="22:00", pattern=r"^(?:[01]\d|2[0-3]):[0-5]\d$")
    end: str = Field(default="08:00", pattern=r"^(?:[01]\d|2[0-3]):[0-5]\d$")
    interval: Literal[0, 5, 15, 30, 60, 180, 360, 720, 1440] = 0
    digest: Literal[0, 5, 15, 30, 60, 180, 360, 720, 1440] = 0

    @model_validator(mode="after")
    def check_hours(self) -> "NoticeSettings":
        if self.quiet and self.start == self.end:
            raise ValueError("免打扰的开始和结束时间不能相同")
        return self


class NoticeReceipt(BaseModel, extra="forbid"):
    client: str = Field(min_length=1, max_length=128)
    batch: str = Field(pattern=r"^[a-f0-9]{32}$")
    token: str = Field(pattern=r"^[a-f0-9]{32}$")
