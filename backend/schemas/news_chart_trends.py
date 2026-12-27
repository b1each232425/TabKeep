"""跨平台热点与逐日排名。"""

from datetime import date

from pydantic import BaseModel, Field


class ChartFocus(BaseModel):
    platform: str = Field(min_length=1, max_length=48)
    id: str = Field(min_length=1, max_length=128)
    updated: int = Field(gt=0, le=4102444800)


class ChartTrendsRequest(BaseModel):
    platforms: list[str] = Field(min_length=1, max_length=64)
    day: date | None = None
    focus: ChartFocus | None = None


class PlatformTrend(BaseModel):
    platform: str
    title: str
    url: str
    updated: int
    # 正数为原始名次，0 为该次榜单未出现，空值表示没有榜单记录。
    ranks: list[int | None]


class SharedTopic(BaseModel):
    title: str
    platforms: list[PlatformTrend]


class ChartTrends(BaseModel):
    days: list[date]
    recordedPlatforms: int
    topics: list[SharedTopic]
