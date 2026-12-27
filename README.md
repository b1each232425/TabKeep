<div align="center">
  <img src="desktop/src-tauri/icons/128x128.png" width="88" alt="TabKeep 图标">
  <h1>TabKeep</h1>
  <p>在 Chrome 和 Edge 中整理标签页、保存工作空间，把分散在各个平台的文章收进自己的笔记库。</p>
  <p>
    <a href="https://github.com/b1each232425/TabKeep/releases"><strong>下载 Windows 版</strong></a> ·
    <a href="https://microsoftedge.microsoft.com/addons/detail/fenaegemljekolljlbldjflpnmafmijh"><strong>安装 Edge 扩展</strong></a> ·
    <a href="#核心功能概览">功能概览</a> ·
    <a href="#系统兼容性">系统要求</a> ·
    <a href="#快速开始">快速开始</a> ·
    <a href="#模型与翻译服务">服务配置</a> ·
    <a href="#功能介绍">功能介绍</a> ·
    <a href="https://github.com/b1each232425/TabKeep/issues">反馈问题</a>
  </p>
</div>

![TabKeep 桌面端概览，展示工作空间、当前标签页、稍后再看、智能日报和最近收藏](docs/images/overview.png)

<p align="center"><sub>TabKeep 桌面端概览 · 使用示例数据展示</sub></p>

## 为什么开发 TabKeep

我习惯用 Edge 的垂直标签页。开得多了，找一个网页要翻半天，重启浏览器时还容易卡顿。遇到想留着慢慢读的文章，我又常常随手收藏到不同平台，等真正需要时，反而想不起来存在哪儿了。

于是我给自己做了 TabKeep。最初只想把标签页和收藏整理好，后来又陆续加上了工作、学习时常用的资讯订阅、翻译和桌面便签。如果它也帮到了你，欢迎给项目点个 Star！

## 核心功能概览

| 想做什么 | 在 TabKeep 中怎么做 |
| --- | --- |
| [整理标签页](#标签页管理) | 按域名或自定义主题分组，快速找到散落在不同窗口里的网页。 |
| [接着上次的工作](#工作空间) | 保存一组窗口和标签页，下次按工作空间恢复。 |
| [把网页存进笔记](#收藏与笔记) | 保存全文或摘要到思源笔记、Obsidian 或本地 Markdown 文件夹。 |
| [集中追踪更新](#资讯与订阅) | 订阅 RSS 和论坛板块，追踪 GitHub 仓库、模型和 Steam 游戏动态。 |
| [读懂外语内容](#翻译) | 翻译网页、视频字幕和选定的屏幕区域，也可以直接在漫画上阅读译文。 |
| [随手记录](#桌面便签) | 把便签固定在桌面，分栏查看 Markdown 原文和预览。 |

## 系统兼容性

| 组件 | 支持范围 |
| --- | --- |
| 桌面端 | Windows 10 / 11（x64） |
| 浏览器扩展 | Google Chrome 116 及以上，或 Microsoft Edge 116 及以上 |

管理浏览器标签页、保存工作空间和从网页收藏内容时，需要同时运行桌面端和浏览器扩展。使用多个浏览器时，请分别加载扩展并连接桌面端。

## 快速开始

1. **安装桌面端。** 从 [Releases](https://github.com/b1each232425/TabKeep/releases) 下载 Windows 安装包，安装并启动 TabKeep，然后打开 Chrome 或 Edge。
2. **安装浏览器扩展。** 每个浏览器配置只启用一份 TabKeep。切换到商店版前，先停用手动加载的版本。
   - **Edge** 直接从 Microsoft Edge 加载项商店[安装 TabKeep 扩展](https://microsoftedge.microsoft.com/addons/detail/fenaegemljekolljlbldjflpnmafmijh)，无需开启开发者模式。
   - **Chrome 或无法访问商店的 Edge** 打开 `chrome://extensions/` 或 `edge://extensions/`，开启「开发者模式」，点击「加载已解压的扩展程序」，选择安装目录下的 `browser-extension` 文件夹。
3. **连接桌面端。** 从浏览器工具栏打开 TabKeep，点击「连接桌面端」。若出现六位配对码，在桌面端「概览」核对后点击「允许连接」。

连接后，可以先试试保存工作空间或按域名整理标签页。需要智能分组、生成摘要或翻译网页时，再[配置相应服务](#模型与翻译服务)。

## 模型与翻译服务

打开桌面端「设置 → 模型与服务」。主模型和翻译服务可以分别配置，按需展开下面的教程。

### 主模型

选择「API 服务」或「ChatGPT 订阅」即可。

<details>
<summary>使用 API 服务</summary>

1. 启用主模型，将「主模型来源」设为「API 服务」。
2. 点击「填写示例」，查看部分服务商的模型名称和接口地址。可使用 MiniMax、DeepSeek、硅基流动（SiliconFlow）、Gemini、OpenAI 等服务。
3. 按服务商提供的信息填写模型名称、接口地址和 API Key，保存模型设置。

![主模型 API 设置界面](docs/images/image-1.png)

![主模型 API 填写示例](docs/images/image-2.png)

</details>

<details>
<summary>使用 ChatGPT 订阅</summary>

1. 启用主模型，将「主模型来源」设为「ChatGPT 订阅」。
2. 点击「使用 ChatGPT 登录」或「添加账号」，在浏览器打开的授权页完成登录。
3. 返回 TabKeep，选择账号和可用模型，保存模型设置。

![ChatGPT 订阅授权与账号设置](docs/images/chatgpt-settings.png)

</details>

### 翻译服务

<details>
<summary>配置火山翻译</summary>

1. 打开[火山引擎机器翻译](https://www.volcengine.com/product/machine-translation)并登录。
2. 点击右上角头像，选择「API 密钥管理」。

   ![从火山引擎账号菜单进入 API 密钥管理](docs/images/volcengine-menu.png)

3. 在密钥管理页面创建访问密钥。

   ![火山引擎访问密钥管理页面](docs/images/volcengine-keys.png)

4. 回到 TabKeep，在「翻译服务」中选择火山翻译，填入密钥，保存并测试连接。

</details>

<details>
<summary>配置百度翻译</summary>

1. 打开[百度翻译开放平台](https://fanyi-api.baidu.com/)，注册开发者账号并登录。
2. 点击顶部「管理控制台」，在左侧展开「开发者中心」并选择「开发者信息」。在右侧「申请信息」中找到 **APP ID** 和 **密钥**，分别复制。

   ![百度翻译开放平台的开发者信息页，右侧申请信息中的 APP ID 和密钥已打码](docs/images/baidu-translate.png)

3. 回到 TabKeep，在「翻译服务」中选择百度翻译，填入 App ID 和密钥，保存并测试连接。

</details>

## 功能介绍

[标签页管理](#标签页管理) · [工作空间](#工作空间) · [收藏与笔记](#收藏与笔记) · [资讯与订阅](#资讯与订阅) · [翻译](#翻译) · [桌面便签](#桌面便签)

### 标签页管理

在桌面端打开「标签管理 → 标签分组」，设置分组名称和描述。回到浏览器，点击「悬浮球 → 智能整理标签页」即可整理当前标签页。

未配置主模型时，TabKeep 会按网站域名分组。

遇到想读又暂时没空看的文章，点击浏览器悬浮球里的「稍后再看」，有空时从桌面端「概览」重新打开。概览里也能找到最近浏览和收藏的网页，还可以用「智能清理」整理闲置的标签页。

<details>
<summary>查看垂直标签页分组效果</summary>

![浏览器侧栏中按主题分组的标签页](docs/images/tab-groups.png)

</details>

### 工作空间

把当前窗口保存为工作空间，下次点击「继续工作」即可恢复。TabKeep 支持多个浏览器和窗口，也会自动保存窗口中的标签页。

例如，可以把查资料的窗口保存为「学习」，把项目文档和代码仓库保存为「开发」，需要时再分别打开。

### 收藏与笔记

在浏览器扩展中点击「整理收藏夹」，首次使用时授权读取和调整书签。选好文件夹后，先查看分类预览，再勾选要移动的书签。整理只处理当前层级，优先使用已有子文件夹，重复网址和分类不明确的书签保留原位。

在同一浏览器会话中重新打开整理页，可以撤销最近一次整理。再次整理、重载扩展或结束会话会清除上次的撤销记录。若浏览器开启了书签同步，移动操作可能同步到其他设备。

在「设置 → 笔记集成」中选择思源笔记、Obsidian 或本地 Markdown 文件夹。浏览网页时，可以直接保存全文，也可以生成摘要后再保存。

开启「智能归档」后，TabKeep 可以为新收藏推荐保存目录。想自己决定保存位置时，按住 **Shift** 再点击收藏。

### 资讯与订阅

在桌面端的「资讯」中选择「打开独立窗口」或「在浏览器中打开资讯」。通过「阅读设置」调整主题、字体、字号、行距和正文宽度。阅读时可以翻译正文、保存到知识库，或下次继续阅读。

- **管理订阅源**支持批量暂停、恢复和调整刷新频率。更新失败时可以查看原因和下次重试时间。
- **动态追踪**可以过滤项目更新、追踪 Steam 游戏价格。设置目标价后，价格从目标价以上降至目标价或更低时会标注到价提醒，首次报价只作记录。

- **资讯看板**可切换分类、调整列数和拖动平台排序。打开看板时每两小时刷新，历史日期展示当天最后一次成功获取的榜单。排名变化与上一次快照比较，热度单位以各平台提供的数据为准。
- **订阅源市场**可按分类订阅整组来源，也可导入、导出 RSS 和 Atom 订阅的 OPML 文件。导入前可以移除不需要的来源。
- **兴趣与屏蔽**支持屏蔽关键词、作者和订阅源，或减少某个来源的推荐。屏蔽不会取消订阅。
- **我的阅读**集中展示从看板和阅读器保存的稍后再看、资讯收藏及浏览记录。

| 功能 | 用途 |
| --- | --- |
| 智能日报 | 汇总你可能感兴趣的内容，也可以切换到「每周回顾」并保存到笔记 |
| 话题搜索 | 跨平台检索并对比内容与评论，可手动生成观点分析。部分平台需要登录 |
| 浏览记录 | 找回在 TabKeep 资讯中打开过的文章 |
| 网页监控 | 跟踪指定网页的变化，目前仍在测试中 |

![TabKeep 资讯工作台与智能日报](docs/images/image-9.png)

#### 订阅论坛帖子

在「资讯 → 添加来源」中粘贴板块链接。订阅后，在「论坛与博客」中按平台或板块查看帖子。

- **Steam 社区**支持游戏讨论区和子版块，例如[星露谷物语的问题反馈区](https://steamcommunity.com/app/413150/discussions/1/)。如果想追踪游戏公告和价格，请使用游戏商店页链接。
- **NGA** 打开板块首页，点击「悬浮球 → 订阅当前网站」即可订阅，也可以粘贴含 `fid` 或 `stid` 的板块链接。每次刷新优先直连 NGA，遇到访客限制时会将板块编号发给公共 RSSHub 实例 `rsshub.rssforever.com` 获取帖子。也可以直接添加自己的 RSSHub 订阅地址。

> 直接订阅只读取公开列表的第一页，跳过能识别的置顶帖。同一主题再次出现时，TabKeep 会更新原有记录。Steam 社区公开列表不可用时，TabKeep 会尝试通过已连接的扩展读取讨论区。需要登录或确认内容偏好的板块仍可能无法采集。

### 翻译

点击浏览器悬浮球，可以翻译当前网页，也可以为 YouTube 视频显示翻译字幕。只想翻译画面中的一部分时，打开翻译框选择区域。漫画模式可将译文覆盖在原文位置。

<details>
<summary>查看网页翻译、视频字幕和漫画翻译效果</summary>

**网页翻译**

![网页内容翻译效果](docs/images/9ef8d7bd2d5d00ddb495ced63cc9c4d6.png)

**视频字幕**

![YouTube 视频双语字幕](docs/images/image-8.png)

**漫画翻译**

![漫画区域翻译与译文覆盖效果](docs/images/986ec035c9e75955f7efdb3ede82a271.jpg)

</details>

### 桌面便签

支持将便签固定为桌面磁贴，也可以分栏阅读 Markdown。配置支持视觉输入的模型后，在背景设置中上传图片，即可生成便签主题。

![桌面便签的 Markdown 分栏阅读与自定义背景](docs/images/image-10.png)

## 项目架构

![TabKeep 项目架构：后端负责数据与模型服务，软件前端提供桌面工具和资讯阅读器，浏览器扩展负责标签操作与网页交互](docs/images/architecture.svg)

TabKeep 由[本机后端](backend/)、[软件前端](desktop/)和[浏览器扩展](extension/)组成。以恢复工作空间为例，你在桌面端选择工作空间，后端读取保存的窗口和标签信息，再由扩展在浏览器中恢复标签页。

## 开源协议

TabKeep 的原创代码采用 [MIT 许可证](https://github.com/b1each232425/TabKeep/blob/master/LICENSE)。你可以使用、修改和分发这些代码，包括用于商业项目。分发代码副本或其中的重要部分时，请保留版权声明和许可声明。

第三方依赖、模型和运行库各自遵循原有许可。重新分发时，请查阅[第三方软件与模型说明](https://github.com/b1each232425/TabKeep/blob/master/THIRD_PARTY_NOTICES.md)和[前端及扩展依赖许可](https://github.com/b1each232425/TabKeep/blob/master/THIRD_PARTY_FRONTEND.txt)。可选的 PaddleOCR 和 MangaOCR 组件包内还附有 `licenses/NOTICE.md`，列出模型来源、修改说明和运行库许可。

[返回顶部](#tabkeep)
