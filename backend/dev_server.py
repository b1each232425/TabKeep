"""Windows 开发入口。每次热更新都由新进程重新监听，保留浏览器子进程支持。"""

import argparse
import multiprocessing
from multiprocessing.connection import Connection
import os
from pathlib import Path
import threading
import time

import uvicorn

from services.news import web_sessions


def serve(port: int, control: Connection, sessions: dict[str, tuple[float, bool]] | None = None) -> None:
    if sessions:
        web_sessions.restore_sessions(sessions)
    # 每个进程独立创建监听套接字，避免在不同的 I/O 完成端口之间复用。
    config = uvicorn.Config(
        "dev_app:app",
        host="127.0.0.1",
        port=port,
        access_log=False,
        loop="asyncio:ProactorEventLoop",
        timeout_graceful_shutdown=10,
    )
    server = uvicorn.Server(config)

    def wait_for_parent() -> None:
        # 仅在开发热重载时通过私有管道交接会话，退出启动器时直接失效。
        try:
            if control.recv() == "reload":
                control.send(web_sessions.active_sessions())
        except (EOFError, OSError):
            pass
        finally:
            server.should_exit = True

    threading.Thread(target=wait_for_parent, daemon=True).start()
    try:
        server.run()
    except KeyboardInterrupt:
        pass


def source_versions() -> dict[str, tuple[int, int]]:
    # Windows 的目录项已包含时间和大小，无需每半秒重新打开每个文件查询。
    root = str(Path(__file__).parent)
    watched = {"routers", "schemas", "services", "models", "evaluation"}
    versions: dict[str, tuple[int, int]] = {}
    pending = [root]
    while pending:
        directory = pending.pop()
        try:
            with os.scandir(directory) as entries:
                for entry in entries:
                    if entry.is_dir(follow_symlinks=False):
                        if entry.name == "__pycache__" or (directory == root and entry.name not in watched):
                            continue
                        if hasattr(entry, "is_junction") and entry.is_junction():
                            continue
                        pending.append(entry.path)
                    elif entry.name.lower().endswith(".py") and entry.is_file(follow_symlinks=False):
                        try:
                            info = entry.stat(follow_symlinks=False)
                        except FileNotFoundError:
                            continue  # 编辑器刚刚替换了文件，下次扫描会读到新版本。
                        versions[entry.path] = (info.st_mtime_ns, info.st_size)
        except (FileNotFoundError, NotADirectoryError, PermissionError):
            continue
    return versions


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, required=True)
    args = parser.parse_args()
    sessions: dict[str, tuple[float, bool]] = {}
    while True:
        versions = source_versions()
        child, parent = multiprocessing.Pipe()
        process = multiprocessing.Process(target=serve, args=(args.port, child, sessions))
        process.start()
        child.close()
        sessions = {}
        reported_exit = False
        try:
            while True:
                time.sleep(0.5)
                if not reported_exit and not process.is_alive():
                    print("后端已退出，请检查上方日志。修改代码后会自动重试。", flush=True)
                    reported_exit = True
                if source_versions() != versions:
                    print("TabKeep 后端代码已变化，正在重载…", flush=True)
                    try:
                        parent.send("reload")
                        if parent.poll(5):
                            sessions = parent.recv()
                    except (EOFError, OSError):
                        pass  # 旧进程已退出，下次启动仍可恢复服务。
                    break
        except KeyboardInterrupt:
            return
        finally:
            parent.close()
            process.join()
            process.close()


if __name__ == "__main__":
    main()
