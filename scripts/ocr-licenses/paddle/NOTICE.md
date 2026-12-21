# TabKeep · PaddleOCR 可选组件

模型与程序保留各自授权。Apache License 2.0 正文见 Apache-2.0.txt。下列说明中提及的文件均相对于组件根目录或 licenses 目录。

## 模型和本地修改

PaddlePaddle 的以下模型均按 Apache-2.0 授权，原始 inference.pdiparams 保持不变。
- https://huggingface.co/PaddlePaddle/PP-OCRv6_small_det/tree/106c97591b235f607453300d9fc8c1cad1b25488
- https://huggingface.co/PaddlePaddle/PP-OCRv6_small_rec/tree/bd619643acac4b9650c040234da8d944476ee3f1

TabKeep 为兼容 Paddle Inference 3.0.0，修改了两个模型的 inference.json 池化属性类型，并在检测模型 inference.yml 中补充 resize_long 960。
ppocr.exe 使用 PaddleOCR v3.8.0 源码构建。TabKeep 为 Windows 修改了 image_batch_sampler.cc、utility.cc 的文件系统处理，补丁见 ppocr-v3.8-windows.patch。见 PaddleOCR-LICENSE 及 THIRD_PARTY_LICENSES。
https://github.com/PaddlePaddle/PaddleOCR/tree/v3.8.0

## 运行库

- paddle_inference.dll 和 common.dll 来自 Paddle Inference 3.0.0 CPU 版，见 paddle.txt。https://github.com/PaddlePaddle/Paddle/tree/v3.0.0
- mkldnn.dll 为 oneDNN 3.6.2，Apache-2.0，附 onednn.txt。https://github.com/oneapi-src/oneDNN/tree/v3.6.2
- mklml.dll 和 libiomp5md.dll 为 Intel MKLML 2019.0.5.20190502 Windows 包内的未修改文件。Intel Simplified Software License 及第三方条款见 Intel-license.txt、Intel-third-party-programs.txt。禁止对这两个文件进行逆向工程、反编译或反汇编，未经许可不得借 Intel 或其供应商名义背书。
- opencv_world470.dll 为 OpenCV 4.7.0 Windows 官方发行文件，见 opencv.txt、opencv-4.7 内的原始第三方声明和 Intel IPP 条款。上游声明可能涵盖本组件未携带的模块，本包未附带 FFmpeg 插件。https://github.com/opencv/opencv/releases/tag/4.7.0
- abseil_dll.dll 为 Abseil C++，Apache-2.0，见 abseil-cpp.txt。polyclipping.dll 为 Angus Johnson 的 Clipper 6.4.2，Boost Software License 1.0，见 clipper_ver6.4.2.txt。编译使用的 nlohmann/json 采用 MIT，见 nlohmann.txt。
- Microsoft Visual C++ x64 CRT 和 OpenMP，© Microsoft Corporation。随本程序安装的 concrt140、msvcp140 系列、vccorlib140、vcomp140、vcruntime140 系列 DLL 来自 Microsoft.VC145.CRT 和 Microsoft.VC145.OpenMP 分发目录，未经修改。适用 Microsoft Visual Studio 分发条款，不授予单独分发权。https://learn.microsoft.com/en-us/visualstudio/releases/2026/redistribution
