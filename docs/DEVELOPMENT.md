# TabKeep 开发与发布

[返回首页](../README.md) · [使用指南](USAGE.md)

以下命令默认从仓库根目录运行。使用安装版请直接阅读[安装与连接](../README.md#安装与连接)。

## 架构

extension/ 是 Chrome MV3 扩展，支持 Chrome 和 Edge 116+，负责浏览器标签页和网页内容采集。它向本机 FastAPI 服务 38471 发送分类、配置、笔记和标签组归档请求。桌面能力可选地通过 38472 本机服务调用。

desktop/ 使用 Tauri 2、React 和 Rust。React 提供主要界面，Rust 负责桌面窗口、托盘、快捷键、截图等系统集成。资讯阅读页使用独立的 Vite 入口，开发时与桌面端共享 Vite 服务。发布版由 FastAPI 在 `/reader/` 提供静态页面。发布版桌面端会启动单独打包的 FastAPI 后端 sidecar。

Windows 发布版使用匿名 Job Object 托管自己启动的后端。隐藏到托盘时后端继续运行，桌面进程退出时系统回收后端及其子进程。若系统拒绝托管，桌面端会记录警告，正常退出时只停止直接启动的后端。退出期间不会启动 `taskkill.exe`。

backend/ 保存配置和笔记，运行知识同步、索引、检索、RAG 与 OCR 模型 API。知识库数据默认存放在本机。模型调用由用户配置的 API 提供方执行。

主要目录：

~~~text
TabKeep/
├── backend/                  # FastAPI API、笔记适配器、知识库与 OCR 服务
├── desktop/                  # Tauri 2 + React + Rust 桌面应用
├── extension/                # Chrome MV3 扩展
├── scripts/                  # Windows 开发启动、打包和验收脚本
├── AGENTS.md                 # Agent 项目边界与工作说明
├── claude.md                 # 代码规范
├── design.md                 # 设计工作参考
└── README.md                 # 本文件
~~~

## 开发环境

根目录的一键启动和正式打包脚本针对 Windows 编写。建议准备：

- Windows 10/11、PowerShell 和 Conda。开发启动脚本会激活名为 tabkeep 的 Conda 环境。
- Python 3.10+、Node.js、pnpm。
- Rust 和 Tauri 2 工具链。Windows 桌面构建需要 Visual Studio C++ Build Tools。
- Chrome，用于加载和调试扩展。
- 可选：思源笔记、Obsidian/Markdown 目录，以及兼容 OpenAI API 的模型服务。语义检索固定使用硅基流动，在桌面端「设置 → 模型与服务 → AI 与语义检索」填写 API Key。

## 安装依赖

在 Windows PowerShell 中从仓库根目录运行：

~~~powershell
conda create -n tabkeep python=3.10
conda activate tabkeep
python -m pip install -r backend/requirements.txt

cd desktop
pnpm install

cd ..\extension
pnpm install

cd ..
~~~

如果 Conda 环境已存在，跳过创建步骤。第一次安装依赖需要网络连接。

## 启动开发环境

一键启动后端、扩展、桌面端和资讯阅读页：

~~~powershell
pnpm dev
~~~

日常开发默认检查配对授权。单独启动 RAG 评估页面可执行

~~~powershell
pnpm dev:eval
~~~

需要使用仅限开发的资讯评估接口时，先停止普通开发后端，再在隔离测试环境执行 `pnpm dev:backend:eval`。这个专用后端会跳过鉴权，不能用于验证配对、撤销或正式使用。评估后退出并用 `pnpm dev:backend` 恢复日常后端。

在装好依赖的 Windows 开发机上执行 `pnpm check:beta` 可依次检查版本、扩展类型和模拟测试、隔离后端与数据迁移回归、Rust 单元测试、桌面端和资讯页构建、扩展构建及权限。使用 PowerShell 7，优先读取 `TABKEEP_PYTHON` 或已激活的 Conda 环境。检查会更新本地前端生成目录，不生成安装包。请避免在同一目录并行运行其他测试。

仅启动一个部分时可选以下命令

~~~powershell
pnpm dev:backend
pnpm dev:extension
pnpm dev:desktop
pnpm dev:news-reader
pnpm dev:eval
~~~

`pnpm dev` 一次为后端、桌面 API、共享前端分配端口。默认使用 38471、38472、38474，遇到占用或 Windows 保留端口会自动避让。终端显示实际地址。需要联动时请一起启动，分开执行的开发命令不会继承上一次分配的地址。评估页仅在 `pnpm dev:eval` 时启动。

开发启动器会在后台启动桌面端和共用的网页服务，日志保存在 `.tmp/dev-logs/desktop.stdout.log` 和 `.tmp/dev-logs/desktop.stderr.log`。其他服务仍使用独立 PowerShell 窗口。它使用 Conda 环境 tabkeep 运行后端。手动启动后端时，可在 backend/ 目录运行 python main.py。桌面 Tauri 开发构建还需要 Windows MSVC 工具链。

Windows 开发时用 `pnpm dev:backend` 启动带热更新的后端。修改服务代码后，新进程会重新监听原端口，修改测试文件不会触发重启。请避免手动组合 `uvicorn --reload` 和 `--loop asyncio:ProactorEventLoop`，否则可能在重载后出现 WinError 87。可在 tabkeep 环境运行 `python scripts/test_dev_reload.py` 验证连续重载、HTTP 响应和 Playwright 驱动启动。

开发版扩展检测到待加载标签时会跳过此次自动重载，避免浏览器关闭这些标签。待加载标签全部打开或关闭后，下一次开发构建可正常重载。浏览器扩展管理页的手动重载、禁用和卸载无法拦截，请先保存工作空间。

| 服务 | 默认地址 | 说明 |
| --- | --- | --- |
| FastAPI 后端 | http://127.0.0.1:38471 | 配置、笔记、知识库、检索和问答 |
| Tauri 本机服务 | http://127.0.0.1:38472 | 桌面翻译、截图/OCR 和扩展桌面集成 |
| 扩展开发服务 | http://localhost:3000 | Plasmo 开发页面 |
| 资讯阅读页 | http://localhost:38474/news-reader/ | 开发版阅读页。安装版由后端提供 `/reader/` |
| RAG 评估页面 | http://127.0.0.1:38475/eval.html | 独立的检索评估工作台 |

### 打开资讯阅读页

在 TabKeep 桌面端侧栏点击“资讯”，阅读页会在系统默认浏览器的新标签打开。开发时用 `pnpm dev:app` 启动后端和阅读页。单独运行 `pnpm dev:news-reader` 只启动网页开发服务器，仍需要后端运行。安装版由本机 FastAPI 提供阅读页，不会开放到局域网。若网页提示服务或会话已断开，请确认 TabKeep 正在运行，再从桌面端重新点击“资讯”。

知乎、抖音和哔哩哔哩通过已配对的 TabKeep 扩展连接。点击「连接账号」后，在扩展打开的页面登录并完成验证。勾选「使用账号搜索」后，扩展通过临时标签页读取结果。登录凭据留在浏览器内，断开不会退出网站账号。旧版登录需重新连接一次。

### 检查主模型调用

用 `pnpm dev` 启动开发环境，打开「开发调试 → 模型调用」。测试连接会使用已保存的主模型发送一次简短请求。检查调用渠道、请求模型和服务返回的模型。此处仅记录经后端主模型接口的调用，最近 50 条保存在内存中。直接运行 `python main.py` 不挂载调试接口。

## 构建与验证

桌面 UI、资讯阅读页和扩展构建：

~~~powershell
cd desktop
pnpm build

cd ..\extension
pnpm build
~~~

后端单元测试：

~~~powershell
cd backend
python -m unittest discover -s tests
~~~

desktop 的 pnpm build 会同时构建资讯阅读页到 backend/web_static。发布后端时会把这些静态资源打入 sidecar。也可以在仓库根目录运行 `pnpm test:backend`。跨端发布前还要在目标操作系统检查桌面系统能力和扩展连接状态。

## 发布平台

当前仓库提供的正式安装包流程是 Windows：

~~~powershell
pnpm release:windows
~~~

该流程先用 PyInstaller 生成 Windows 后端 .exe sidecar，再用 Tauri 和 MSVC 打包 Windows 安装程序。pnpm accept:windows 用于 Windows 安装验收。

Tauri 配置允许通用 bundle target，但仓库的开发启动器、sidecar 构建和正式发布脚本仍是 Windows 专用流程。当前没有已配置并验证的 macOS 安装包流程。要发布 macOS，需要在 macOS 环境构建对应架构的后端 sidecar、处理平台专属能力并完成安装验证。

Windows 发布构建会先生成生产扩展，并把内容打包到安装目录的 `browser-extension`。首次使用时在浏览器的扩展管理页加载该目录。扩展构建和加载步骤见[扩展说明](../extension/README.md)。

### 发布带更新清单的版本

1. 在仓库根目录执行 `pnpm version:sync 1.1.0`（替换为目标版本）。不带版本参数时仅检查一致性。运行 `node scripts/test-update.mjs` 演练同步和签名。
2. 在发布机使用与 `desktop/src-tauri/update.pub` 匹配的 Ed25519 私钥。默认路径为 `~/.tabkeep-update.pem`，也可用 `TABKEEP_SIGNING_KEY_FILE` 指定仓库外路径。妥善离线备份，不上传私钥。仅首次建立全新信任链时使用 `node scripts/sign-update.mjs init`。更换公钥需要让旧用户手动安装可信版本。
3. 准备纯文本更新说明，执行 `pnpm release:windows -SignUpdate -ReleaseNotes notes.txt`。默认不加签名参数的本地构建仅用于手动安装。更新签名独立于 Windows Authenticode。
4. 在干净的 Windows 虚拟机中执行 `pnpm accept:upgrade -PreviousInstaller <旧包路径> -NewInstaller <新包路径>`，确认版本、备份和数据保留。上架前还要实测从应用内下载、安装和重启。
5. 在 `b1each232425/TabKeep` 的公开 GitHub Releases 发布对应的 `v1.1.0` 正式标签，上传本次生成的 `TabKeep_1.1.0_x64-setup.exe` 和同目录的 `tabkeep.json`，保留文件名并设为最新正式版。没有公开清单时客户端会提示暂时无法检查。不要复用旧清单或在生成后修改安装包。

### 分发文件

Edge 商店包在仓库根目录用 `pnpm release:edge` 构建。商店 ID、桌面授权和提交前检查见 [Edge 发布指南](edge/README.md)。

- 桌面安装包与更新清单应来自同一次构建。
- 确认安装后的 `browser-extension/manifest.json` 版本正确，并在 Chrome 和 Edge 验证加载与连接。独立 ZIP 可按需额外分发。
- 将同次构建生成的 `.release/ocr-components/TabKeep-*-x64.zip` 上传到对应版本的 Release，保留原文件名。使用自定义下载目录时，在构建前配置 `TABKEEP_OCR_RELEASE_URL`。在无组件的环境验证首次下载与识字。
