# TabKeep 在 Microsoft Edge 加载项商店发布

## 首次提交

1. 用发布者账号注册 [Microsoft Edge 扩展开发者](https://learn.microsoft.com/microsoft-edge/extensions-chromium/publish/create-dev-account)，核对开发者名称和公开支持邮箱。进入 [Partner Center](https://partner.microsoft.com/dashboard/microsoftedge/overview) 创建扩展草稿。
2. 在仓库根目录、已激活的 tabkeep 环境中运行 `pnpm release:edge`。若需指定 Python，设置 `TABKEEP_PYTHON` 为 python.exe 的完整路径。若 Plasmo 在高并发下崩溃，可设置 `PARCEL_WORKERS=2` 和 `RAYON_NUM_THREADS=2` 后重试。在 `.release/edge` 下仅上传 `TabKeep-Edge-版本.zip`。不要直接上传桌面内置版或开发构建。该脚本从生产包中移除本地版固定 key，保留内置版原文件，并检查权限、入口和 ZIP 完整性。
3. 按 [商店资料](LISTING.md) 填写描述和审核说明，上传 logo.png 和 popup-1.png、popup-2.png。截图使用示例标签页。提交前确认截图与将要提交的版本一致。按实际支持范围选择市场，确认发布者有权使用图标及素材。
4. 公开发布 [隐私政策](PRIVACY.md)。若使用当前仓库的 master 分支，候选地址为 https://github.com/b1each232425/TabKeep/blob/master/docs/edge/PRIVACY.md 。**需发布后再填写**，用未登录浏览器验证政策、支持渠道及审核说明中的桌面端下载链接都能访问。不要将本地文件路径填进表单。
5. 对照下文逐项填写隐私与权限表单。用独立的普通 Edge 配置文件测试，停用其他 TabKeep 扩展，核实连接、六位码配对、稍后再看、撤销授权及拒绝历史权限。核对最终声明后再提交认证。

## 权限说明

| 清单项 | 申请理由 |
| --- | --- |
| storage | 在浏览器中保存连接凭据、用户偏好、稍后再看相关状态及恢复进度。 |
| nativeMessaging | 用户点击连接时联系本机 TabKeep，唤起桌面端并登记连接凭据摘要。 |
| contextMenus | 通过普通网页右键菜单将页面添加到稍后再看。 |
| webRequest | 监听 HTTP 和 HTTPS 主文档加载的完成与失败事件，通过状态码识别失效页，供用户清理，未请求拦截或修改流量。 |
| tabs | 读取普通窗口的标签标题、地址和图标，以搜索、保存、恢复和整理标签页。 |
| tabGroups | 读取、创建和恢复浏览器标签组及其名称、颜色和成员。 |
| alarms | 定时同步工作空间，按用户设置执行网页监控、历史同步和活动采样。 |
| idle | 活跃时长采集开启时判断空闲或锁屏，减少无操作时间误计。 |
| scripting | 按操作在网页中执行随包脚本，处理网页翻译、字幕、媒体状态和关闭前检查。 |
| notifications | 展示网页变化提醒及右键保存失败通知。 |
| bookmarks（可选） | 用户选择「整理收藏夹」并授权后，在本机生成分类预览，确认后创建目录、移动书签，支持在当前会话撤销最近一次整理。 |
| history（可选） | 仅在用户开启历史同步并另行授权后，读取指定时间范围内的历史和访问时间，供本机检索、统计和推荐。 |
| `<all_urls>` | 用户可自行选择任意普通网页进行收藏、翻译和后台监控。网页工具需要跨站点运行，视觉监控需截取当前可见页并在本地裁剪所选区域。内容脚本匹配 HTTP/HTTPS，另需与本机回环服务通信。 |

## 隐私表单核对

- 按实际功能申报浏览历史、用户活动、网页内容和本机连接凭据等身份验证信息。网址、选区、截图和用户输入可能包含个人信息或私人通信，按表单定义和最终启用功能逐项核对。可选功能也要申报。
- 说明桌面服务、笔记集成、用户配置的翻译、模型及向量服务各自处理的数据。不要宣称所有功能均离线。
- 远程代码项建议选否。扩展的可执行脚本随 ZIP 分发；网页、模型、翻译与本机接口返回内容作为数据使用。更新依赖后复查动态加载及执行逻辑。由发布者核对并确认数据使用承诺。
- 明确 Windows 桌面端依赖和第三方服务可能产生的费用。若审核需要付费功能的演示，另备测试环境或录屏，不提供私人密钥或浏览数据。

## 商店 ID 与桌面端

商店 ID 需要从真实 Edge 商店条目取得，不能用产品编号、开发版 ID 或解压测试时的随机 ID。未取得 ID 时，桌面端保留内置版授权，商店版可以在桌面端运行时尝试配对码。不要放宽本机消息的来源校验。

- 取得 ID 后，在发布构建环境中持久配置 `TABKEEP_EDGE_EXTENSION_ID` 为真实的 32 位 a–p 小写字母 ID。先构建并启动新版桌面端，确认本机消息清单同时包含内置版和商店版来源。开发版仍只匹配本地开发扩展。
- 商店详情页公开可访问后，再设置 `TABKEEP_EDGE_STORE_LIVE=1` 并重新构建桌面安装包。此时「概览 → 加载扩展 → Edge」优先打开商店，可切回手动加载。Chrome 继续使用内置版。两项配置须在后续发布中沿用。
- 在干净配置中验证商店安装、首次授权与升级。旧版用户先停用手动加载的副本，再连接商店版。两者的浏览器存储独立。先处理未唤醒的恢复页并确认本机归档完整，再卸载旧版。

参考 [微软发布指南](https://learn.microsoft.com/microsoft-edge/extensions/publish/publish-extension) 和 [本机通信指南](https://learn.microsoft.com/microsoft-edge/extensions/developer-guide/native-messaging)。
