"""Compare the isolated baseline and installed INT8 component on numbered crops."""
import json
from pathlib import Path
import sys
import time
import statistics
import unicodedata
from PIL import Image
from bench_manga_onnx import distance
from export_manga_onnx import source

sys.path.insert(0, "backend")


def run(folder, mode, count):
    if mode == "baseline":
        from manga_ocr import MangaOcr
        reader = MangaOcr(str(source), force_cpu=True)
    else:
        from services import ocr_components, manga_ocr
        ocr_components.ROOT = folder / "components"
        reader = manga_ocr._get_model()
    reader(Image.open(folder / "0.png"))
    rows = []
    for i in range(count):
        with Image.open(folder / f"{i}.png") as im:
            im.load()
            start = time.perf_counter()
            text = reader(im)
            rows.append([text, (time.perf_counter()-start)*1000])
        (folder / (mode+".json")).write_text(json.dumps(rows),encoding="utf8")


def clean(s, strict):
    s = unicodedata.normalize("NFKC", s)
    return "".join(c for c in s if not c.isspace() and (strict or not unicodedata.category(c).startswith("P")))


def report(folder):
    refs = (folder/"labels.txt").read_text(encoding="utf8").splitlines()
    for mode in ("baseline", "int8"):
        rows = json.loads((folder/(mode+".json")).read_text())
        assert len(rows) >= len(refs)
        for strict in (True, False):
            pairs = [(clean(r,strict),clean(rows[i][0],strict),rows[i][1]) for i,r in enumerate(refs)
                     if r != "-" and clean(r,strict)]
            errors = [distance(a,b) for a,b,_ in pairs]
            times = sorted(t for _,_,t in pairs)
            print(mode,strict,len(pairs),sum(len(a) for a,_,_ in pairs),sum(errors),errors.count(0),
                  statistics.mean(times),statistics.median(times),times[int(.95*len(times))])


if __name__ == "__main__":
    directory = Path(sys.argv[1])
    if sys.argv[2] == "report":
        report(directory)
    else:
        run(directory,sys.argv[2],int(sys.argv[3]))
