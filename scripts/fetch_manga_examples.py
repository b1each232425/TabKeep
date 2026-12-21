"""Download only the public MangaOCR sample crops and reference text for local evaluation."""
import re
from pathlib import Path
from urllib.request import urlopen

root = Path(".tmp/manga-eval")
base = "https://raw.githubusercontent.com/kha-white/manga-ocr/master/"
if __name__ == "__main__":
    root.mkdir(exist_ok=True, parents=True)
    with urlopen(base + "README.md", timeout=45) as response:
        readme = response.read().decode()
    for filename, ref in re.findall(r"assets/examples/(\d+.jpg)\) \| (.*?) \|", readme):
        if filename not in {f"{n:02}.jpg" for n in range(12)} or filename == "07.jpg":
            continue
        with urlopen(base + "assets/examples/" + filename, timeout=45) as response:
            data = response.read()
        if not data.startswith(b"\xff\xd8"):
            raise ValueError(filename)
        (root / filename).write_bytes(data)
        (root / (filename + ".txt")).write_text(ref, encoding="utf8")
