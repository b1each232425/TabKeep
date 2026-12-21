"""只检查本机注册的笔记库和思源默认地址，不读取笔记内容。"""
import json
import os
import sys
from pathlib import Path

import httpx

from schemas.note_discovery import Discovery

SIYUAN = "http://127.0.0.1:6806"


def registry_path() -> Path:
    if sys.platform == "win32":
        root = Path(os.environ.get("APPDATA") or Path.home() / "AppData/Roaming")
    elif sys.platform == "darwin":
        root = Path.home() / "Library/Application Support"
    else:
        root = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
    return root / "obsidian/obsidian.json"


def obsidian_vaults() -> list[str]:
    try:
        data = json.loads(registry_path().read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return []
    records = data.get("vaults") if isinstance(data, dict) else None
    if not isinstance(records, dict):
        return []
    paths: dict[Path, int] = {}
    for item in records.values():
        if not isinstance(item, dict) or not isinstance(item.get("path"), str):
            continue
        path = Path(item["path"])
        # 跳过网络共享、失效路径及重复注册项。
        if not path.is_absolute() or str(path).startswith(("\\\\", "//")):
            continue
        try:
            if path.is_dir():
                ts = item.get("ts")
                paths[path] = max(paths.get(path, 0), ts if isinstance(ts, int) else 0)
        except (OSError, ValueError):
            continue
    return [str(p) for p in sorted(paths, key=paths.__getitem__, reverse=True)]


async def discover() -> Discovery:
    result = Discovery(vaults=obsidian_vaults())
    try:
        # 不经代理，不附带用户凭据，不跟随重定向。
        async with httpx.AsyncClient(timeout=1.5, trust_env=False, follow_redirects=False) as client:
            response = await client.post(SIYUAN + "/api/notebook/lsNotebooks", json={})
            if response.status_code in (401, 403):
                result.requires_auth = True
            elif response.status_code == 200:
                data = response.json()
                if (isinstance(data, dict) and data.get("code") == 0 and isinstance(data.get("data"), dict)
                        and isinstance(data["data"].get("notebooks"), list)):
                    result.siyuan = SIYUAN
    except (httpx.HTTPError, ValueError):
        pass
    return result
