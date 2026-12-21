# 第三方软件与模型

TabKeep 原创代码按根目录 LICENSE 中的 MIT 条款授权。第三方代码、依赖和模型保留各自许可。项目名和图标不代表对第三方发行版的认可。

- 前端与扩展直接依赖的版权和许可文本见 THIRD_PARTY_FRONTEND.txt。
- 中文分词的版权声明见 backend/services/news/THIRD_PARTY_NOTICES.md。
- 两个可选 OCR 包均在 licenses/NOTICE.md 中标明模型来源、修改和运行库，附带许可证正文和逐文件 SHA-256 清单。模型和第三方运行库不改授 MIT。
- MangaOCR 使用 kha-white/manga-ocr-base 的模型和词表，以及 ogkalu/comic-text-and-bubble-detector 的检测模型。识别模型经 ONNX 转换和 INT8 量化，检测权重仅改名。后端使用的 ONNX Runtime 许可与第三方声明见 scripts/ocr-licenses/manga/。
- PaddleOCR 的代码和模型使用 Apache-2.0。Intel 数学库、微软运行库等另有条款。分发者需满足 Visual Studio 许可条件，保持厂商运行库原样。参见 scripts/ocr-licenses/paddle/NOTICE.md。
- 本分支不提供用于抖音评论采集的非商业授权签名脚本。只读取页面上可见的一级评论。

公开分发前仍需核对二进制内的传递依赖、原生库和模型许可。
