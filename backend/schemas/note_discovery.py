from pydantic import BaseModel


class Discovery(BaseModel):
    vaults: list[str]
    siyuan: str | None = None
    requires_auth: bool = False
