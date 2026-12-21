from typing import Annotated, Literal

from pydantic import BaseModel, Field

Color = Annotated[str, Field(pattern=r"^#[0-9a-fA-F]{6}$")]


class ThemeRequest(BaseModel):
    image: str = Field(max_length=900000, pattern=r"^data:image/jpeg;base64,[A-Za-z0-9+/]+={0,2}$")
    direction: str = Field(default="", max_length=160)


class Controls(BaseModel):
    shape: Literal["cut", "round", "soft"]
    surface: Literal["outline", "solid", "flat"]
    bar: Color
    highlight: Color
    divider: Literal["dots", "solid", "dashed"]


class Theme(BaseModel):
    mode: Literal["cover", "immersive", "minimal"]
    background: Color
    accent: Color
    x: int = Field(ge=0, le=100)
    y: int = Field(ge=0, le=100)
    controls: Controls | None = None

