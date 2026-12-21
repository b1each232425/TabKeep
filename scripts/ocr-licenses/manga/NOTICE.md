# TabKeep · MangaOCR INT8 可选组件

本包包含五个模型相关文件。下列上游模型采用 Apache License 2.0，全文见 Apache-2.0.txt。第三方组件保留各自授权。

- MangaOCR，由 kha-white 发布。https://huggingface.co/kha-white/manga-ocr-base/tree/aa6573bd10b0d446cbf622e29c3e084914df9741
  TabKeep 将原始权重导出为 ONNX 并进行 INT8 量化。修改后的文件为 encoder.onnx、project.onnx 和 step.onnx。vocab.txt 为同版本原始词表。
- 漫画文本及气泡检测，由 ogkalu 发布。https://huggingface.co/ogkalu/comic-text-and-bubble-detector/tree/16e8a622f91fabc6b5b65c96d32d1183f8843546
  detector-v4-s_int8.onnx 原样改名为 detector.onnx。
- 推理由 TabKeep 后端的 Microsoft ONNX Runtime 1.28.0 提供。此可选包不含运行库二进制文件。随附 ONNXRuntime-LICENSE 和 ONNXRuntime-ThirdPartyNotices.txt 供查阅。
