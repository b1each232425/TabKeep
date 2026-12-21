"""Compare the three CPU models on identically cropped and labelled Japanese text."""
import json
import sys
import time
import statistics
from pathlib import Path

import numpy as np
from PIL import Image
from export_manga_onnx import out, source


def onnx_reader(kind):
    import onnxruntime as ort
    import jaconv
    import re
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 1
    files = [out / (p + (".int8" if kind == "int8" or (kind == "mixed" and p == "encoder") else "") + ".onnx")
             for p in ("encoder", "project", "step")]
    enc, project, dec = [ort.InferenceSession(str(f), opts, providers=["CPUExecutionProvider"]) for f in files]
    vocab = (source / "vocab.txt").read_text(encoding="utf8").splitlines()

    def read(image):
        img = image.convert("L").convert("RGB").resize((224, 224), Image.Resampling.BILINEAR)
        x = np.asarray(img, np.float32).transpose(2, 0, 1)[None] / 255
        memory = enc.run(None, {"pixels": (x - .5) * 2})[0]
        keys = project.run(None, {"memory": memory})
        cache = {k.name: np.repeat(v, 4, axis=0) for k,v in zip(project.get_outputs(), keys)}
        ids = np.full((4, 1), 2, np.int64)
        scores = np.array([0, -1e9, -1e9, -1e9], np.float32)
        done = []
        for step in range(1, 300):
            logits = dec.run(None, {"ids": ids, **cache})[0]
            logits -= logits.max(axis=1, keepdims=True)
            logits -= np.log(np.exp(logits).sum(axis=1, keepdims=True))
            for i, row in enumerate(ids.tolist()):
                for k in range(len(row) - 2):
                    if row[k:k+2] == row[-2:]:
                        logits[i, row[k+2]] = -np.inf
            flat = (logits + scores[:, None]).ravel()
            top = np.argpartition(-flat, 7)[:8]
            live = []
            for rank, index in enumerate(top[np.argsort(-flat[top])]):
                beam, token = divmod(int(index), logits.shape[1])
                seq = [*ids[beam], token]
                if token == 3 or step == 299:
                    if rank < 4:
                        done.append((flat[index] / step**2, seq))
                else:
                    live.append((flat[index], seq))
            if len(done) >= 4:
                break
            ids = np.array([v for _, v in live[:4]], np.int64)
            scores = np.array([s for s, _ in live[:4]])
        result = "".join(vocab[t] for t in max(done, key=lambda pair: pair[0])[1] if t > 4)
        result = "".join(result.split()).replace("…", "...")
        return jaconv.h2z(re.sub("[・.]{2,}", lambda m: "." * len(m[0]), result), ascii=True, digit=True)
    return read


def distance(a, b):
    prev = list(range(len(b)+1))
    for i, char in enumerate(a):
        row = [i+1]
        for j, other in enumerate(b):
            row.append(min(prev[j]+(char != other), row[-1]+1, prev[j+1]+1))
        prev = row
    return prev[-1]


if __name__ == "__main__":
    kind, folder = sys.argv[1:3]
    images = [(f.name, Image.open(f).convert("RGB"), Path(str(f)+".txt").read_text(encoding="utf8").strip())
              for f in sorted(Path(folder).glob("*.jpg")) if f.name != "07.jpg"]
    if kind == "torch":
        from manga_ocr import MangaOcr
        read = MangaOcr(str(source), force_cpu=True)
    else:
        read = onnx_reader(kind)
    read(images[0][1])
    rows = []
    for run in range(3):
        for name, img, ref in images:
            start = time.perf_counter()
            text = read(img)
            ms = (time.perf_counter()-start)*1000
            rows.append(dict(name=name, ref=ref, text=text, ms=ms, errors=distance(ref, text)))
        (out / (kind+".json")).write_text(json.dumps(rows, ensure_ascii=False), encoding="utf8")
        print(kind, run, len(images), statistics.mean(r["ms"] for r in rows),
              sum(r["errors"] for r in rows)/sum(len(r["ref"]) for r in rows),
              sum(r["errors"] == 0 for r in rows)/len(rows), flush=True)
