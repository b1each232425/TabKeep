"""Run from TabKeep with TABKEEP_MANGA_SOURCE pointing at the original local model. Build experimental CPU models."""
from pathlib import Path
import os
import sys

out = Path(".release/manga-onnx")
source = Path(os.getenv("TABKEEP_MANGA_SOURCE", ".release/manga-build/dist/manga-worker/model"))


def export():
    import torch
    from manga_ocr.ocr import MangaOcrModel
    model = MangaOcrModel.from_pretrained(source, attn_implementation="eager").eval()

    class Encoder(torch.nn.Module):
        def __init__(self):
            super().__init__()
            self.encoder = model.encoder

        def forward(self, pixels):
            return self.encoder(pixels).last_hidden_state

    class Decoder(torch.nn.Module):
        def __init__(self):
            super().__init__()
            self.decoder = model.decoder

        def forward(self, ids, memory):
            return self.decoder(input_ids=ids, encoder_hidden_states=memory,
                                use_cache=False).logits[:, -1, :]

    params = dict(opset_version=17, dynamo=False)
    with torch.no_grad():
        pixels = torch.zeros(1, 3, 224, 224)
        encoder = Encoder().eval()
        torch.onnx.export(encoder, (pixels,), str(out / "encoder.onnx"),
                          input_names=["pixels"], **params)
        memory = encoder(pixels).expand(4, -1, -1).contiguous()
        torch.onnx.export(Decoder().eval(), (torch.ones(4, 3, dtype=torch.long), memory),
                          str(out / "decoder.onnx"), input_names=["ids", "memory"],
                          dynamic_axes={"ids": {1: "length"}}, **params)


if __name__ == "__main__":
    out.mkdir(parents=True, exist_ok=True)
    if "quantize" in sys.argv:
        from onnxruntime.quantization import quantize_dynamic, QuantType
        for part in ("encoder", "decoder"):
            quantize_dynamic(out / f"{part}.onnx", out / f"{part}.int8.onnx",
                             op_types_to_quantize=["MatMul", "Gemm"],
                             weight_type=QuantType.QInt8, per_channel=True)
    else:
        export()
