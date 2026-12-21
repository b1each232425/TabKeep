"""Exercise installed OCR HTTP routes in isolation, then feed the desktop translation test."""
import base64
import json
import os
import sys
from pathlib import Path
from unittest.mock import patch
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

sys.path.insert(0,"backend")
from routers.ocr import router
from services import ocr_components


def check(page, target):
    app = FastAPI()
    app.include_router(router)
    data = base64.b64encode(page.read_bytes()).decode()
    with patch.dict(os.environ, {"TABKEEP_DISABLE_AUTH":"1"}), patch.object(
        ocr_components,"ROOT",target / "components"
    ), TestClient(app) as client:
        def post(path, body):
            res = client.post("/ocr/"+path,json=body)
            res.raise_for_status()
            payload = res.json()
            assert payload.get("ok",True), payload.get("error")
            return payload

        regions = post("comic/detect",dict(imageBase64=data,sourceLang="ja-JP"))["regions"]
        assert regions
        texts = post("manga",dict(imageBase64=data,regions=[
            dict(id=r["id"],**r["textBounds"]) for r in regions]))["regions"]
        recognized = {r["id"]:r["text"] for r in texts}
        for r in regions:
            r["sourceText"] = recognized[r["id"]]
            assert r["sourceText"]
        ids = [r["id"] for r in regions if r["id"].startswith("patch_")]
        repairs = post("comic/repairs",ids) if ids else {}
        assert set(repairs) == set(ids)
        (target/"regions.json").write_text(json.dumps(regions))
        (target/"repairs.json").write_text(json.dumps(repairs))
        print(Image.open(page).size,len(regions),len(repairs))


if __name__ == "__main__":
    check(Path(sys.argv[1]),Path(sys.argv[2]))
