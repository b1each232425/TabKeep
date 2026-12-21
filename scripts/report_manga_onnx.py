"""Score crops from kha-white/manga-ocr assets/examples and measure component payloads."""
import json
import statistics
import unicodedata
import zipfile
from bench_manga_onnx import out, source, distance

# Manually checked vertical punctuation. Normalize ellipses like MangaOCR.
corrections = {"01.jpg": ("：", "．．．"), "04.jpg": ("よ！", "よ！！")}


def clean(s):
    return "".join(c for c in s if not unicodedata.category(c).startswith("P"))


def score(kind):
    rows = json.loads((out / (kind+".json")).read_text(encoding="utf8"))
    rows = [r for r in rows if r["name"] != "07.jpg"]
    assert len(rows) == 33
    times = sorted(r["ms"] for r in rows)
    print(kind, "mean,median,p95", statistics.mean(times), statistics.median(times), times[31])
    for r in rows:
        if r["name"] in corrections:
            a,b = corrections[r["name"]]
            r["ref"] = r["ref"].replace(a,b).replace("！！！","！！")
    for norm in (str,clean):
        errors = [distance(norm(r["ref"]), norm(r["text"])) for r in rows]
        print("errors,chars,exact",sum(errors)/3, sum(len(norm(r["ref"])) for r in rows)/3,errors.count(0)/3)
    print("mismatch", sorted(set((r["name"],r["text"]) for r in rows if r["ref"] != r["text"])))
    if kind == "torch":
        archive = next(out.parent.glob("manga-build/TabKeep-manga-*.zip"))
    else:
        archive = out / (kind + "-payload.zip")
        with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED, compresslevel=3) as z:
            for name in ("encoder", "project", "step"):
                quant = kind == "int8" or (kind == "mixed" and name == "encoder")
                z.write(out / (name + (".int8" if quant else "") + ".onnx"), name+".onnx")
            z.write(source / "vocab.txt", "vocab.txt")
            z.write(source.parent / "detector.onnx", "detector.onnx")
    with zipfile.ZipFile(archive) as z:
        print("zip,installed MiB",archive.stat().st_size/2**20,sum(f.file_size for f in z.infolist())/2**20)


if __name__ == "__main__":
    for version in ("torch","fp32","int8","mixed"):
        score(version)
