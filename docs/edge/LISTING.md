# TabKeep 商店资料

## 基本信息

- 名称为 TabKeep，默认语言选简体中文，分类建议选生产力工具（Productivity）。
- 简介由安装包的 manifest.json 提供。整理标签页、归档分组和稍后再看，连接 TabKeep 桌面端管理本机资料。
- 支持页建议使用 [项目反馈页](https://github.com/b1each232425/TabKeep/issues)，提交前须确认可以匿名访问并填写有效支持邮箱。

## 简体中文（zh_CN）

搜索词：标签页管理、标签分组、工作空间、稍后再看、网页收藏、会话恢复、网页翻译

### 详细描述

TabKeep 帮你整理打开的网页，把一次浏览中用到的资料留到下次继续使用。在扩展弹窗中输入标题或网址的一部分，就能筛选当前普通窗口中的标签页。即使尚未连接桌面端，也能查看和搜索已打开的标签页。

配合 Windows 版 TabKeep 桌面端使用，你可以：

• 勾选多篇文章，批量加入「稍后再看」，也可以从网页右键菜单添加。
• 按项目整理标签组，归档后再恢复，或把多个窗口保存为工作空间，下一次接着浏览。
• 在网页上收藏全文或摘要，将阅读资料写入配置好的笔记目录，查找相关笔记。
• 对需要持续关注的网页设置监控，按设定的间隔检查变化并接收提醒。
• 阅读外语网页时翻译正文或可用的视频字幕。
• 用「订阅当前网站」查找 RSS、Atom 或支持的平台订阅，确认后在桌面端查看更新。
• 按需开启浏览记录同步和活跃时长统计，在本机查找看过的网页。

首次使用请先安装并启动 TabKeep Windows 桌面端，打开本扩展，点击「连接桌面端」。如果出现配对码，请在桌面端「概览」核对并允许连接。使用扩展商店版本无需另行加载桌面端内置的扩展。

扩展需要访问普通网页，以显示网页工具、读取所选内容并按设置检查页面变化。浏览记录同步为可选功能，需要另行授权。连接桌面端后，普通窗口的标签页和分组信息可自动同步到本机。扩展不支持 InPrivate 窗口。

智能分组、摘要等功能需要配置模型服务。网页与字幕翻译需要配置百度翻译或火山翻译。相关内容会发送至所选服务，可能产生费用。视频字幕功能取决于网站是否提供可读取的字幕。

## English (United States)

Search terms: tab manager, tab groups, workspaces, read later, web clipper, session restore, page translation

### Description

Find an open tab by typing part of its title or URL in TabKeep. You can browse and search tabs in your current Edge window without installing the desktop app. The interface is primarily in Simplified Chinese.

Connect the TabKeep desktop app for Windows to pick up where you left off.

• Save multiple windows as a workspace and restore tabs and groups together.
• Select several pages for Read Later or add one from the right-click menu.
• Save articles or summaries to your notes.
• Monitor a section of a webpage and get notified when it changes.
• Translate pages and available video subtitles.
• Discover RSS and Atom feeds or subscribe to supported sites from the current page.
• Optionally sync browsing history to your computer and track active browsing time.

To connect, start TabKeep on Windows and select “连接桌面端” in the extension. If a pairing code appears, check it in the desktop overview and approve the connection.

Once paired, tabs and groups from regular windows can sync automatically to your computer. History sync requires separate permission. InPrivate windows are unsupported.

AI grouping and summaries require a configured model. Translation requires Baidu Translate or Volcengine. These features send relevant content to the selected provider and may incur charges.

## 单一用途

帮助用户管理浏览工作空间，组织当前标签页、保存其中的网页资料，并在之后查找、恢复和继续阅读。

## 审核说明

TabKeep is a companion to the Windows desktop application. No TabKeep account is needed. Use a normal Edge profile and two non-sensitive HTTPS pages. Open the extension popup, search for part of a page title, clear the search, and select two pages. The selection count should appear. These steps work without the desktop application.

For the connected workflow, install and run the Windows desktop application from https://github.com/b1each232425/TabKeep/releases . Use only the submitted extension, not the unpacked copy bundled with the desktop app. Click 连接桌面端 in the extension. If a six-digit code appears, match it in 概览 in the desktop app and click 允许连接. Select two pages, click 稍后再看, then view 标签管理 → 稍后再看 on the desktop. Revoke access in 概览 → 连接与隐私. No history permission, model subscription or paid translation key is needed for these steps.

Optional AI, translation, note integration and monitoring features depend on user-configured services. History import requires an additional permission. The extension communicates with a local desktop service and uses native messaging for pairing. Browser restrictions may require pairing by code.
