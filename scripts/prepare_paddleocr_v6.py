"""准备 Windows PP-OCRv6 模型，并用本地合成图验证实际推理。"""

import argparse
import os
import json
import re
import subprocess
import tempfile
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw, ImageFont


DEFAULT_PACKAGE = Path(__file__).resolve().parents[1] / ".release" / "ocr-v6" / "package"
DET = "PP-OCRv6_small_det"
REC = "PP-OCRv6_small_rec"


def prepare_models(package: Path) -> None:
    models = package / "models"
    config = models / f"{DET}_infer" / "inference.yml"
    # v3.8 的 C++ 检测器无条件读取此键。仅为空配置补上其默认长边。
    original = config.read_text(encoding="utf-8")
    updated = re.sub(
        r"(?m)^( *)- DetResizeForTest: null *$",
        r"\1- DetResizeForTest:\n\1    resize_long: 960",
        original,
    )
    if not re.search(r"(?m)^ +resize_long: [1-9]\d* *$", updated):
        raise ValueError(f"Unsupported DetResizeForTest in {config}")
    changes = {}
    if updated != original:
        changes[config] = updated

    for model in (DET, REC):
        graph = models / f"{model}_infer" / "inference.json"
        changed = False

        def adapt_pooling(op: dict[str, Any]) -> dict[str, Any]:
            nonlocal changed
            if op.get("#") == "1.pool2d":
                # Paddle Inference 3.0.0 只接受这两个属性为 int32，其他算子的 int64 保持原样。
                for attr in op["A"]:
                    if attr["N"] not in ("strides", "paddings"):
                        continue
                    for value in attr["AT"]["D"]:
                        if value["#"] == "0.a_i64":
                            if type(value["D"]) is not int or not -(2**31) <= value["D"] < 2**31:
                                raise ValueError(f"Invalid pool2d {attr['N']} in {graph}")
                            value["#"] = "0.a_i32"
                            changed = True
            return op

        program = json.loads(graph.read_bytes(), object_hook=adapt_pooling)
        if changed:
            changes[graph] = json.dumps(program, separators=(",", ":"))

    for path, content in changes.items():
        # 同目录替换，防止桌面端在写入中途读取半个模型文件。
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as output:
            output.write(content.encode("utf-8"))
        Path(output.name).replace(path)


def smoke_test(package: Path) -> None:
    # 与桌面端 recognize_paddle_v6 保持一致，不读取用户截图。
    command = [
        str(package / "ppocr.exe"), "ocr",
        f"--text_detection_model_name={DET}",
        f"--text_detection_model_dir={package / 'models' / (DET + '_infer')}",
        f"--text_recognition_model_name={REC}",
        f"--text_recognition_model_dir={package / 'models' / (REC + '_infer')}",
        "--use_doc_orientation_classify=false", "--use_doc_unwarping=false",
        "--use_textline_orientation=false", "--device=cpu", "--enable_mkldnn=true",
        "--cpu_threads=4", "--thread_num=1",
    ]
    font = ImageFont.truetype("arial.ttf", 36)
    with tempfile.TemporaryDirectory(prefix="tabkeep-ocr-") as temp:
        folder = Path(temp)
        for name, background, expected in (
            ("light", 255, "TabKeep 2026"),
            ("dark", 24, "TabKeep 2026"),
            ("empty", 255, ""),
        ):
            image = Image.new("RGB", (360, 108), (background,) * 3)
            if expected:
                ImageDraw.Draw(image).text((36, 28), expected, font=font, fill=(255 - background,) * 3)
            source = folder / f"{name}.png"
            image.save(source)
            result = subprocess.run(
                [*command, f"--input={source}", f"--save_path={folder}"],
                cwd=package, capture_output=True, timeout=60,
                env={**os.environ, "OMP_NUM_THREADS": "1", "MKL_NUM_THREADS": "1", "OPENBLAS_NUM_THREADS": "1"},
            )
            if result.returncode:
                raise RuntimeError(f"PP-OCRv6 {name} exited with 0x{result.returncode:08X}")
            data = json.loads((folder / f"{name}_res.json").read_bytes())
            texts, scores, boxes = data["rec_texts"], data["rec_scores"], data["rec_boxes"]
            if not (len(texts) == len(scores) == len(boxes)):
                raise RuntimeError(f"PP-OCRv6 {name} returned inconsistent results")
            if "".join(texts).replace(" ", "") != expected.replace(" ", "") or any(s < 0.45 for s in scores):
                raise RuntimeError(f"PP-OCRv6 {name} recognition failed")
            print(f"[TabKeep] PP-OCRv6 {name} passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--package", type=Path, default=DEFAULT_PACKAGE)
    parser.add_argument("--check-only", action="store_true", help="只验证当前资源")
    args = parser.parse_args()
    package = args.package.resolve()
    if not args.check_only:
        prepare_models(package)
    smoke_test(package)
