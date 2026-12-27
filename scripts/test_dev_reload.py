"""在独立的 Windows 控制台验证热更新后仍能接收请求、启动浏览器子进程。"""

import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
from urllib.request import ProxyHandler, build_opener


APP = """
import os
from fastapi import FastAPI
from playwright.async_api import async_playwright
from services.news import web_sessions

app = FastAPI()

@app.get("/session")
async def session():
    if VERSION == 1:
        for trusted in (True, False):
            ticket = web_sessions.create_ticket(can_manage_background=trusted)
            web_sessions.exchange_ticket(ticket)
        web_sessions.restore_sessions({"expired": (0, True)})
    return sorted(web_sessions.can_manage_background(key) for key in web_sessions.active_sessions())

@app.get("/")
async def check():
    return {"pid": os.getpid(), "version": VERSION}

@app.get("/driver")
async def driver():
    async with async_playwright() as browser:
        return {"driver": browser.chromium.name}
"""


def run() -> None:
    if sys.platform != "win32":
        print("仅在 Windows 上运行")
        return
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    url = f"http://127.0.0.1:{port}/"
    client = build_opener(ProxyHandler({}))
    with TemporaryDirectory() as temp:
        root = Path(temp)
        source = root / "dev_app.py"
        source.write_text(APP + "from services.version import VERSION\n", encoding="utf-8")
        (root / "services").mkdir()
        (root / "services/__init__.py").touch()
        module = root / "services/version.py"
        module.write_text("VERSION = 1\n", encoding="utf-8")
        (root / "tests").mkdir()
        test_file = root / "tests/test_news.py"
        test_file.touch()
        launcher = Path(__file__).resolve().parents[1] / "backend" / "dev_server.py"
        shutil.copyfile(launcher, root / launcher.name)
        (root / "services/news").mkdir()
        shutil.copyfile(launcher.parent / "services/news/web_sessions.py", root / "services/news/web_sessions.py")
        # 隔离重载器发出的 Ctrl+C，避免干扰当前终端。
        startup = subprocess.STARTUPINFO()
        startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        startup.wShowWindow = subprocess.SW_HIDE
        log = root / "server.log"
        with log.open("wb") as output:
            process = subprocess.Popen(
                [sys.executable, "-m", "dev_server", "--port", str(port)],
                cwd=root, stdout=output, stderr=output, startupinfo=startup,
                creationflags=subprocess.CREATE_NEW_CONSOLE,
                env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
            )
        try:
            previous = None
            for version in (1, 2, 3):
                if version > 1:
                    module.write_text(f"VERSION = {version}\n", encoding="utf-8")
                deadline = time.monotonic() + 18
                while time.monotonic() < deadline and process.poll() is None:
                    try:
                        with client.open(url, timeout=0.6) as response:
                            result = json.load(response)
                        if result["version"] == version and result["pid"] != previous:
                            break
                    except OSError:
                        pass
                    time.sleep(0.2)
                else:
                    lines = log.read_text(encoding="utf-8", errors="replace").splitlines()
                    diagnostics = [line for line in lines if "200 OK" not in line]
                    raise RuntimeError("\n".join(diagnostics[-30:]))
                previous = result["pid"]
                with client.open(url + "driver?session=private-test-reload", timeout=8) as response:
                    if json.load(response)["driver"] != "chromium":
                        raise RuntimeError("Playwright 驱动没有启动")
                with client.open(url + "session", timeout=2) as response:
                    if json.load(response) != [False, True]:
                        raise RuntimeError("会话有效期或管理权限不一致")
                if b"private-test-reload" in log.read_bytes():
                    raise RuntimeError("开发服务器打印了请求中的会话标识")
                print(f"PASS version={version}, pid={previous}, HTTP + Playwright + sessions + logs")
                if version == 1:
                    test_file.write_text("# test", encoding="utf-8")
                    time.sleep(1.2)
                    with client.open(url, timeout=2) as response:
                        if json.load(response)["pid"] != previous:
                            raise RuntimeError("测试文件变化不应导致服务重载")
        finally:
            if process.poll() is None:
                subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"], check=True)
                process.wait(timeout=5)


if __name__ == "__main__":
    run()
