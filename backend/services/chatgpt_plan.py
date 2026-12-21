"""ChatGPT 订阅授权。注册信息保存在本机，令牌不进入模型配置或备份。"""
import asyncio
import base64
import hashlib
import json
import os
import secrets
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlsplit

import httpx
import jwt
from cryptography.fernet import Fernet

from services import storage, config_vault

AUTH = "https://auth.openai.com"
API = "https://api.openai.com/v1"
TOKEN = AUTH + "/api/accounts/oauth/token"
SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
lock = threading.RLock()
pending: threading.Event | None = None
notice = ""
recent = ""


def location():
    profile = hashlib.sha256(str(storage.DATA_DIR.resolve()).lower().encode()).hexdigest()
    return Path(os.environ["LOCALAPPDATA"]) / "TabKeepAuth" / profile / "chatgpt-session.bin"


def cipher(create=False):
    name = "TabKeep/ChatGPT/" + hashlib.sha256(str(location()).lower().encode()).hexdigest()
    key = config_vault.vault._read_blob(name)
    if not key and create:
        key = Fernet.generate_key()
        config_vault.vault._write_blob(name, key)
    if not key:
        raise ValueError("无法解锁登录信息")
    return Fernet(key)


def read():
    if not location().exists():
        return {"host": "urn:uuid:" + str(uuid.uuid4()), "accounts": {}}
    return json.loads(cipher().decrypt(location().read_bytes()))


def save(data):
    path = location()
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(".tmp")
    temp.write_bytes(cipher(not path.exists()).encrypt(json.dumps(data).encode()))
    temp.replace(path)


def status():
    with lock:
        accounts = [{"id": key, "label": value["label"], "connected": bool(value.get("refresh"))}
                    for key, value in read()["accounts"].items()]
        return dict(accounts=accounts, pending=pending is not None, notice=notice, recent=recent)


def discovery(field):
    response = httpx.get(AUTH + "/.well-known/openid-configuration", timeout=12)
    response.raise_for_status()
    url = response.json()[field]
    if not url.startswith(AUTH + "/"):
        raise ValueError("授权地址无效")
    return url


def grant(client, **fields):
    response = httpx.post(TOKEN, data=dict(client_id=client, resource=API, **fields), timeout=20)
    response.raise_for_status()
    data = response.json()
    scopes = data.get("scope", data.get("scopes"))
    if isinstance(scopes, str):
        scopes = scopes.split()
    if fields["grant_type"] == "authorization_code" or scopes is not None:
        if "chatgpt.tokens.use.direct" not in (scopes or []):
            raise ValueError("未获得订阅权限")
    return dict(scopes=scopes, access=data["access_token"], expires=time.time() + int(data["expires_in"]),
                refresh=data.get("refresh_token") or fields.get("refresh_token")), data.get("id_token")


def verify(token, client, nonce):
    keys = httpx.get(discovery("jwks_uri"), timeout=12)
    keys.raise_for_status()
    key = jwt.PyJWKSet.from_dict(keys.json())[jwt.get_unverified_header(token)["kid"]]
    claims = jwt.decode(token, key.key, algorithms=["RS256"], audience=client, issuer=AUTH,
                        options={"require": ["exp", "sub", "nonce"]})
    if claims["nonce"] != nonce:
        raise ValueError("登录校验失败")
    return claims


def login(account):
    global pending, notice, recent
    with lock:
        if pending:
            return
        data = read()
        if account and account not in data["accounts"]:
            raise ValueError("账号不存在")
        save(data)
        pending = attempt = threading.Event()
        notice, recent = "", ""
        try:
            threading.Thread(target=authorize, args=(data["host"], account, attempt), daemon=True).start()
        except Exception:
            pending = None
            raise


def cancel_login():
    global pending, notice
    with lock:
        if pending is not None:
            pending.set()
            pending = None
            notice = "已取消本次授权。"


def authorize(host, account, attempt=None):
    global pending, notice, recent
    state, verifier, nonce = (secrets.token_urlsafe(48) for _ in range(3))
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    callback = {}
    done = attempt or threading.Event()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            url = urlsplit(self.path)
            q = parse_qs(url.query)
            if (url.path != "/auth/callback" or self.headers.get("Host") != address
                    or q.get("state") != [state] or done.is_set()):
                self.send_error(400)
                return
            with lock:
                if done.is_set():
                    self.send_error(400)
                    return
                callback.update(q)
                done.set()
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write("请返回 TabKeep 查看授权结果，可以关闭此页。".encode())

    try:
        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
            address = f"127.0.0.1:{server.server_port}"
            redirect = f"http://{address}/auth/callback"
            params = dict(client_id=account or "dynamic_agent_client", response_type="code",
                          redirect_uri=redirect, scope=SCOPE, resource=API, state=state, nonce=nonce,
                          code_challenge=challenge, code_challenge_method="S256", ext_agent_host_id=host)
            if not account:
                params["agent_name_hint"] = "TabKeep"
            if done.is_set():
                return
            os.startfile(AUTH + "/api/accounts/authorize?" + urlencode(params))
            server.timeout = 0.25
            deadline = time.monotonic() + 180
            while not done.is_set() and time.monotonic() < deadline:
                server.handle_request()
        with lock:
            if pending is not attempt:
                return
            if "error" in callback or "code" not in callback:
                notice = "授权已取消或超时，请重新登录。"
                return
        client = callback.get("client_id", [account])[0]
        if not client or client == "dynamic_agent_client" or (account and client != account):
            raise ValueError()
        tokens, token = grant(client, grant_type="authorization_code", code=callback["code"][0],
                              code_verifier=verifier, redirect_uri=redirect)
        claims = verify(token, client, nonce)
        with lock:
            if pending is not attempt:
                return
            data = read()
            old = data["accounts"].get(client)
            if not tokens["refresh"] or (old and old["sub"] != claims["sub"]):
                raise ValueError()
            label = (claims.get("email") or "ChatGPT") + " · " + client[-6:]
            data["accounts"][client] = dict(tokens, label=label, sub=claims["sub"])
            save(data)
            recent = client
            pending = None
    except Exception:
        with lock:
            if pending is attempt:
                notice = "授权失败，请检查网络、账号资格和订阅使用权限后重试。"
    finally:
        with lock:
            if pending is attempt:
                pending = None


def logout(account):
    global recent, notice
    with lock:
        data = read()
        session = data["accounts"][account]
        if pending:
            raise ValueError()
        response = httpx.post(discovery("revocation_endpoint"), timeout=12,
                              data=dict(token=session["refresh"], token_type_hint="refresh_token",
                                        client_id=account))
        response.raise_for_status()
        data["accounts"][account] = {k: session[k] for k in ("label", "sub")}
        save(data)
        recent, notice = "", ""


def access(account):
    with lock:
        data = read()
        session = data["accounts"].get(account)
        if not session or not session.get("refresh"):
            raise ValueError("请登录 ChatGPT")
        if session["expires"] < time.time() + 90:
            tokens, _ = grant(account, grant_type="refresh_token", refresh_token=session["refresh"])
            tokens["scopes"] = tokens["scopes"] or session["scopes"]
            session.update(tokens)
            save(data)
        return {"Authorization": "Bearer " + session["access"]}


def models(account):
    resp = httpx.get(API + "/models", headers=access(account), timeout=15)
    resp.raise_for_status()
    return [{"id": m["slug"], "name": m.get("display_name") or m["slug"]}
            for m in resp.json()["models"] if m.get("visibility") == "list"]


async def complete(account, model, messages, *, report_model=None):
    try:
        headers = await asyncio.to_thread(access, account)
        body = dict(model=model, input=messages, stream=True, store=False)
        async with httpx.AsyncClient(timeout=90) as client:
            async with client.stream("POST", API + "/responses", headers=headers, json=body) as resp:
                if resp.status_code == 429:
                    raise RuntimeError("ChatGPT 额度不足或请求过于频繁，请稍后重试")
                resp.raise_for_status()
                parts = []
                async for line in resp.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    event = json.loads(line[5:])
                    if report_model and isinstance(event.get("response"), dict):
                        report_model(event["response"].get("model"))
                    if event["type"] == "response.output_text.delta":
                        parts.append(event["delta"])
                    elif event["type"] == "response.completed":
                        if parts:
                            return "".join(parts)
                        break
                    elif event["type"] in ("error", "response.failed", "response.incomplete"):
                        break
    except (httpx.HTTPError, ValueError, KeyError, OSError, TypeError):
        raise RuntimeError("ChatGPT 请求失败，请检查网络、模型或重新授权") from None
    raise RuntimeError("ChatGPT 没有返回完整结果")
