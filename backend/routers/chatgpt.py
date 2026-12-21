"""仅允许本机桌面端管理 ChatGPT 授权。"""
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from services import chatgpt_plan as plan, llm, storage
from services.auth import require_owner

router = APIRouter(prefix="/chatgpt", dependencies=[Depends(require_owner)])


class Account(BaseModel):
    account: str = ""


@router.get("/status")
def status():
    return plan.status()


@router.post("/login")
def login(req: Account):
    try:
        plan.login(req.account)
        return plan.status()
    except Exception:
        raise HTTPException(400, "无法开始登录，请检查本机凭据管理器") from None


@router.post("/logout")
def logout(req: Account):
    try:
        plan.logout(req.account)
        return plan.status()
    except Exception:
        raise HTTPException(400, "退出未完成，请检查网络并重试") from None


@router.post("/models")
def models(req: Account):
    try:
        return plan.models(req.account)
    except Exception:
        raise HTTPException(400, "无法加载订阅模型，请检查网络或重新登录") from None


class Translation(BaseModel):
    messages: list[dict[str, str]]


@router.post("/translate")
async def translate(req: Translation):
    model = storage.get_model_config()
    if not model or model.provider != "chatgpt":
        raise HTTPException(409, "未启用 ChatGPT 订阅")
    try:
        answer = await llm.chat_completion(model, req.messages)
    except RuntimeError as error:
        raise HTTPException(502, str(error)) from None
    return {"choices": [{"message": {"content": answer}}]}
