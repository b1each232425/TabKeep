# 第三方软件与模型

TabKeep 原创代码按根目录 LICENSE 中的 MIT 条款授权。第三方代码、依赖和模型保留各自许可。项目名和图标不代表对第三方发行版的认可。

- THIRD_PARTY_FRONTEND.txt 收录了前端与扩展直接依赖的版权和许可文本，也包含 Tiptap 编辑器引入的运行时依赖。
- 中文分词的版权声明见 backend/services/news/THIRD_PARTY_NOTICES.md。
- 两个可选 OCR 包均在 licenses/NOTICE.md 中标明模型来源、修改和运行库，附带许可证正文和逐文件 SHA-256 清单。模型和第三方运行库不改授 MIT。
- MangaOCR 使用 kha-white/manga-ocr-base 的模型和词表，以及 ogkalu/comic-text-and-bubble-detector 的检测模型。识别模型经 ONNX 转换和 INT8 量化，检测权重仅改名。后端使用的 ONNX Runtime 许可与第三方声明见 scripts/ocr-licenses/manga/。
- PaddleOCR 的代码和模型使用 Apache-2.0。Intel 数学库、微软运行库等另有条款。分发者需满足 Visual Studio 许可条件，保持厂商运行库原样。参见 scripts/ocr-licenses/paddle/NOTICE.md。
- 本分支不提供用于抖音评论采集的非商业授权签名脚本。只读取页面上可见的一级评论。

公开分发前仍需核对二进制内的传递依赖、原生库和模型许可。

## Windows 桌面端的 WebView2 绑定

[webview2-com 0.38.2 和 webview2-com-sys 0.38.2](https://github.com/wravery/webview2-rs/blob/b74dc5e2b394044bea5191052868ce7a106c202c/LICENSE)、[webview2-com-macros 0.8.1](https://github.com/wravery/webview2-rs/blob/dffa41a8a46d3f5565eefbff2de57d38d399f158/LICENSE) 均来自 webview2-rs，采用以下 MIT 许可。

```text
MIT License

Copyright (c) 2021 Bill Avery

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
