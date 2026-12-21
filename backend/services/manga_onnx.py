"""MangaOCR with optional CUDA image encoding and CPU beam decoding."""
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import os
from threading import Lock

import numpy as np
from PIL import Image


def _reuse_recognition(infer):
    # Shared by this model's workers. Never hold the cache lock during inference.
    recent = OrderedDict()
    lock = Lock()

    def read(image, stop=None):
        gray = image.convert("L").resize((224, 224), Image.Resampling.BILINEAR)
        key = sha256(gray.tobytes()).digest()
        with lock:
            if key in recent:
                recent.move_to_end(key)
                return recent[key]
        rgb = gray.convert("RGB")
        text = infer(rgb) if stop is None else infer(rgb, stop)
        with lock:
            if text.strip():
                recent[key] = text
                if len(recent) > 128:
                    recent.popitem(last=False)
        return text

    return read


def _encoder(ort, path, opts):
    def cpu():
        return ort.InferenceSession(str(path), opts, providers=["CPUExecutionProvider"])

    if "CUDAExecutionProvider" not in ort.get_available_providers():
        return cpu().run
    try:
        session = ort.InferenceSession(str(path), opts, providers=[
            ("CUDAExecutionProvider", {"gpu_mem_limit": 512 * 1024**2}),
            "CPUExecutionProvider",
        ])
    except Exception:
        return cpu().run
    lock = Lock()
    accelerated = True

    def run(outputs, inputs):
        nonlocal session, accelerated
        current = session
        try:
            return current.run(outputs, inputs)
        except Exception:
            with lock:
                if current is session:
                    if not accelerated:
                        raise
                    session = cpu()
                    accelerated = False
            return session.run(outputs, inputs)
    return run


def onnx_reader(folder):
    import onnxruntime as ort
    import jaconv
    import re
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 1
    files = [folder / (part + ".onnx") for part in ("encoder", "project", "step")]
    encode = _encoder(ort, files[0], opts)
    project, dec = [ort.InferenceSession(str(f), opts, providers=["CPUExecutionProvider"]) for f in files[1:]]
    vocab = (folder / "vocab.txt").read_text(encoding="utf8").splitlines()

    @_reuse_recognition
    def read(img, stop=None):
        x = np.asarray(img, np.float32).transpose(2, 0, 1)[None] / 255
        memory = encode(None, {"pixels": (x - .5) * 2})[0]
        keys = project.run(None, {"memory": memory})
        cache = {k.name: np.repeat(v, 4, axis=0) for k,v in zip(project.get_outputs(), keys)}
        ids = np.full((4, 1), 2, np.int64)
        scores = np.array([0, -1e9, -1e9, -1e9], np.float32)
        done = []
        for step in range(1, 300):
            if stop is not None and stop.is_set():
                raise InterruptedError()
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
            # Log probabilities cannot increase. Even a perfect continuation
            # at the maximum length cannot beat a completed beam above this bound.
            if done and live and max(s for s, _ in done) >= live[0][0] / (299 ** 2):
                break
            ids = np.array([v for _, v in live[:4]], np.int64)
            scores = np.array([s for s, _ in live[:4]])
        result = "".join(vocab[t] for t in max(done, key=lambda pair: pair[0])[1] if t > 4)
        result = "".join(result.split()).replace("…", "...")
        return jaconv.h2z(re.sub("[・.]{2,}", lambda m: "." * len(m[0]), result), ascii=True, digit=True)
    def read_page(image, regions, crop, stop=None):
        # The exported decoder has four beams per region. Run independent
        # regions on shared single-threaded sessions, largest crops first.
        def run(i):
            if stop is not None and stop.is_set():
                raise InterruptedError()
            return i, read(crop(image, regions[i]), stop)

        order = sorted(range(len(regions)), key=lambda i: regions[i].width * regions[i].height, reverse=True)
        texts = [""] * len(order)
        workers = min(4, max(1, (os.cpu_count() or 2) // 2))
        with ThreadPoolExecutor(max_workers=workers) as pool:
            for index, text in pool.map(run, order):
                texts[index] = text.strip()
        return texts

    read.read_page = read_page
    return read
