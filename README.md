# TabKeep

TabKeep 是一个本地优先的浏览器与桌面知识工作流工具：从浏览器收集网页和标签页，把内容保存到笔记或本地知识库，再通过搜索、RAG 问答和知识图谱使用这些资料。

项目目前处于个人开发和验证阶段。下文按仓库当前代码说明功能、运行方式和发布状态。

## 功能

- **浏览器扩展**：按域名整理 Chrome/Edge 标签页；可用配置的 LLM 按自定义类别分组；提取网页正文并收藏链接、全文或摘要；自动同步 Chrome 和 Edge 116+ 的原生标签组到桌面端归档。
- **笔记集成**：将收藏保存到本地 Markdown、Obsidian/Markdown 目录或思源笔记。
- **资讯采集与阅读**：从桌面端侧栏打开本地资讯网页，在网页中管理 RSSHub、RSS/Atom、贴吧、小黑盒、GitHub 和 Civitai 来源；GitHub 支持从 Watch 列表导入仓库，并按日汇总 Release、Issue/PR、评论/评审和默认分支 Commit；Civitai 支持导入账号收藏并跟踪后续公开模型版本。GitHub 和 Civitai 每天自动检查一次，可在资讯页手动立即检查这两类来源或刷新全部来源。资讯可按“最新”或基于本地兴趣关键词的“推荐”查看。
- **资讯 Agent**：整批来源采集结束后，再由后端独立 worker 翻译 GitHub Release 与 Civitai 版本说明、提炼摘要和要点，并总结 GitHub 每日动态。任务、重试和结果保存在本地 SQLite；来源原文保留，内容变更会重新排队。未配置大模型但已配置百度或火山翻译时，会先完成条目翻译；需要归纳的 GitHub 日报会等大模型可用后生成。两类服务都未配置时，任务会保留等待配置。
- **桌面端**：集中管理模型、分组、笔记和知识库设置；提供资讯网页入口、翻译、截图 OCR、区域翻译、便签、提醒和知识图谱等功能。
- **知识库**：同步 Markdown/Obsidian 目录、思源笔记和 TabKeep 收藏；用 SQLite/FTS 与可选 LanceDB 向量索引进行检索，再以配置的模型生成带引用的回答。
- **评估工具**：独立页面用于检查知识检索效果和 RAG 样本。

## 架构

extension/ 是 Chrome MV3 扩展，支持 Chrome 和 Edge 116+，负责浏览器标签页和网页内容采集。它向本机 FastAPI 服务 38471 发送分类、配置、笔记和标签组归档请求；桌面能力可选地通过 38472 本机服务调用。

desktop/ 使用 Tauri 2、React 和 Rust。React 提供主要界面，Rust 负责桌面窗口、托盘、快捷键、截图等系统集成。资讯阅读页使用独立的 Vite 入口，开发时运行在 5176；发布版由 FastAPI 在 `/reader/` 提供静态页面。发布版桌面端会启动单独打包的 FastAPI 后端 sidecar。

backend/ 保存配置和笔记，运行知识同步、索引、检索、RAG 与 OCR 模型 API。知识库数据默认存放在本机；模型调用由用户配置的 API 提供方执行。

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

- Windows 10/11、PowerShell 和 Conda；开发启动脚本会激活名为 tabkeep 的 Conda 环境。
- Python 3.10+、Node.js、pnpm。
- Rust 和 Tauri 2 工具链；Windows 桌面构建需要 Visual Studio C++ Build Tools。
- Chrome，用于加载和调试扩展。
- 可选：思源笔记、Obsidian/Markdown 目录，以及兼容 OpenAI API 的模型服务。语义检索默认使用 SiliconFlow API 地址和 BAAI/bge-m3 模型；API Key 在桌面端知识库设置中配置。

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

需要用到 RAG 评估页面时，执行：

~~~powershell
pnpm dev:eval
~~~

仅启动一个部分：

~~~powershell
pnpm dev:backend
pnpm dev:extension
pnpm dev:desktop
pnpm dev:news-reader
pnpm dev:eval
~~~

开发启动器会为桌面端和资讯阅读页在后台隐藏启动进程，日志保存在 `.tmp/dev-logs/desktop.stdout.log`、`.tmp/dev-logs/desktop.stderr.log`、`.tmp/dev-logs/news-reader.stdout.log` 和 `.tmp/dev-logs/news-reader.stderr.log`；其他服务仍使用独立 PowerShell 窗口。它使用 Conda 环境 tabkeep 运行后端。手动启动后端时，可在 backend/ 目录运行 python main.py。桌面 Tauri 开发构建还需要 Windows MSVC 工具链。

| 服务 | 默认地址 | 说明 |
| --- | --- | --- |
| FastAPI 后端 | http://127.0.0.1:38471 | 配置、笔记、知识库、检索和问答 |
| Tauri 本机服务 | http://127.0.0.1:38472 | 桌面翻译、截图/OCR 和扩展桌面集成 |
| 扩展开发服务 | http://localhost:3000 | Plasmo 开发页面 |
| 资讯阅读页 | http://127.0.0.1:5176 | 开发版阅读页；安装版由后端提供 `/reader/` |
| RAG 评估页面 | http://127.0.0.1:5175/eval.html | 独立的检索评估工作台 |

### 打开资讯阅读页

在 TabKeep 桌面端侧栏点击“资讯”，阅读页会在系统默认浏览器的新标签打开。开发时用 `pnpm dev:app` 启动后端和阅读页；单独运行 `pnpm dev:news-reader` 只启动网页开发服务器，仍需要后端运行。安装版由本机 FastAPI 提供阅读页，不会开放到局域网。若网页提示服务或会话已断开，请确认 TabKeep 正在运行，再从桌面端重新点击“资讯”。

知乎账号授权复用已有的 Edge/Chrome 浏览器。若 TabKeep 提示没有可连接的浏览器，请在 Edge 地址栏打开 `edge://inspect`，进入 **Remote debugging** 并勾选 **Allow remote debugging for this browser instance**，然后回到资讯页重试。TabKeep 会在该浏览器中新建自己的知乎标签页；取消或断开只关闭 TabKeep 创建的标签页，不关闭浏览器或退出浏览器里的知乎账号。

## 首次配置

在桌面端设置中配置：

1. **模型 API**：填写兼容 OpenAI Chat Completions 的模型名、Base URL 和 API Key，用于分类、摘要、问答和 OpenAI 兼容翻译。其他翻译供应商及凭据在翻译设置中单独配置。
2. **标签分类**：创建 AI 分组使用的类别名称和说明。
3. **笔记集成**：选择本地 Markdown、Obsidian/Markdown 文件夹或思源笔记，并设置默认保存位置；思源需要本机 API 地址和 Token。
4. **知识库**：配置 Markdown/Obsidian 路径；如需语义检索，再启用 embedding 并填写 API Key。没有 embedding 配置时仍可使用全文检索。启用 embedding 后，重排会沿用该 API 地址和 Key，并使用服务内置模型。

启用语义检索、重排或 RAG 问答时，相关文本会发送到对应的模型服务。请根据自己的数据要求选择服务并配置 API。

## 数据与限制

- 源码运行时，后端默认数据目录是 backend/data/；可用 TABKEEP_DATA_DIR 更改。安装版由桌面端放入操作系统的 TabKeep 应用数据目录。配置、资讯采集与兴趣事件数据库、知识库数据库、向量索引和本地 Markdown 笔记保存在该数据目录下。清除兴趣数据不会删除已保存的订阅或资讯。
- 推荐列表使用本地资讯行为事件和兴趣关键词排序，不调用模型；兴趣画像管理、浏览历史导入和话题建议仍是后端实验能力，尚未在阅读页提供管理入口。浏览历史导入不会后台持续监听；可选模型分析只发送汇总兴趣词和候选话题目录。
- 资讯网页通过一次性短时授权票据建立仅限资讯 API 的本机浏览器会话；API Token 不会保存到网页 URL 或浏览器存储。关闭桌面主窗口会隐藏到托盘，后端继续运行；从托盘退出 TabKeep 后，阅读页会提示本机服务已断开。
- 小黑盒话题使用可能变化的非公开客户端接口；TabKeep 只读取用户选定的话题，不发帖或评论。扫码后凭据保存在当前 Windows 用户的凭据管理器中，网页和接口响应不会返回 Cookie 或 Token。清除账号信息可在小黑盒平台弹窗中完成。
- GitHub Token 和 Civitai API Key 验证成功后保存在当前 Windows 用户的凭据管理器中；GitHub Token 用于读取 Watch 列表和增量同步公开仓库动态，Civitai 模型版本仍通过公开接口轮询。
- 配置文件可能含模型 API Key、思源 Token 和本机 API Token。请勿把运行数据、密钥、日志、网页内容或截图提交到仓库。
- 标签快照在扩展端缓存到 IndexedDB；后端 /tabs 接口当前仅使用内存，后端重启后数据会清空，它不是持久化的标签历史。
- 标签归档只记录 Chrome/Edge 普通窗口中的用户原生标签组，包括组名、颜色、折叠状态和网页 URL/标题/图标；扩展自动创建的域名/AI 分组不纳入归档。数据保存在本机 SQLite。关闭浏览器中的标签组不会删除归档；恢复会按 URL 重新加载页面，不保存网页正文、滚动位置或表单状态。浏览器重启后原生组 ID 会变化；TabKeep 仅在来源浏览器实例、组名、颜色和标签 URL 能唯一匹配时续接归档或离线删除命令。若有多个相同候选组，会保留为独立记录，不自动关闭。
- 标签展示和本地分组不依赖桌面端。AI 分类、后端笔记保存和知识库功能需要后端；翻译、截图和其他桌面能力需要桌面端运行。
- 本机服务默认仅监听 127.0.0.1。网页正文、笔记、截图、OCR 文本和剪贴板都按敏感数据处理；模型调用会把相应内容发送到用户配置的服务。桌面端启动时会检查每日诗笺；没有有效缓存时，会向今日诗词服务获取公开诗句，不会随请求上传本地笔记或网页内容。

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

desktop 的 pnpm build 会同时构建资讯阅读页到 backend/web_static；发布后端时会把这些静态资源打入 sidecar。根目录 pnpm test:backend 目前固定使用开发机上的 Python 绝对路径，不适合作为通用测试命令。跨端发布前还要在目标操作系统检查桌面系统能力和扩展连接状态。

## 发布平台

当前仓库提供的正式安装包流程是 Windows：

~~~powershell
pnpm release:windows
~~~

该流程先用 PyInstaller 生成 Windows 后端 .exe sidecar，再用 Tauri 和 MSVC 打包 Windows 安装程序；pnpm accept:windows 用于 Windows 安装验收。

Tauri 配置允许通用 bundle target，但仓库的开发启动器、sidecar 构建和正式发布脚本仍是 Windows 专用流程。当前没有已配置并验证的 macOS 安装包流程。要发布 macOS，需要在 macOS 环境构建对应架构的后端 sidecar、处理平台专属能力并完成安装验证。

浏览器扩展单独构建和分发，不包含在桌面安装程序里。扩展构建和加载步骤见 extension/README.md。
