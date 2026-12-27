"""仅从生产构建打包 Edge 上传文件，保持桌面内置版不变。"""
import hashlib
import json
import re
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "extension/build/chrome-mv3-prod"
OUTPUT = ROOT / ".release/edge"
PERMISSIONS = set("storage nativeMessaging contextMenus webRequest tabs tabGroups alarms idle scripting notifications".split())


def package() -> Path:
    manifest = json.loads((SOURCE / "manifest.json").read_text("utf-8"))
    version = (ROOT / "VERSION").read_text("utf-8").strip()
    if (manifest["name"] != "TabKeep" or manifest["version"] != version
            or manifest["manifest_version"] != 3 or manifest.get("incognito") != "not_allowed"
            or not manifest.pop("key", None) or "update_url" in manifest):
        raise ValueError("请先检查生产扩展的版本与清单")
    if (set(manifest["permissions"]) != PERMISSIONS or set(manifest["optional_permissions"]) != {"history", "bookmarks"}
            or manifest["host_permissions"] != ["<all_urls>"] or manifest.get("optional_host_permissions")):
        raise ValueError("权限与申报材料不一致")
    required = {manifest["background"]["service_worker"], manifest["action"]["default_popup"],
                "tabs/restore.html", "tabs/bookmarks.html", *manifest["icons"].values()}
    for group in manifest["content_scripts"]:
        if not all(p.startswith(("http://", "https://")) for p in group["matches"]):
            raise ValueError("内容脚本超出普通网页范围")
        required.update(group["js"] + group.get("css", []))
    for group in manifest["web_accessible_resources"]:
        required.update(group["resources"])
    # Localize only the Edge store package, keeping the desktop build unchanged.
    descriptions = {
        "zh_CN": manifest["description"],
        "en_US": "Find open tabs, organize groups and save pages for later with the TabKeep desktop app for Windows.",
    }
    manifest.update(default_locale="zh_CN", name="__MSG_extensionName__",
                    description="__MSG_extensionDescription__")
    files = {"manifest.json": json.dumps(manifest, ensure_ascii=False, indent=2).encode()}
    for locale, description in descriptions.items():
        messages = {
            "extensionName": {"message": "TabKeep"},
            "extensionDescription": {"message": description},
        }
        files[f"_locales/{locale}/messages.json"] = json.dumps(messages, ensure_ascii=False, indent=2).encode()
    for path in sorted(SOURCE.rglob("*")):
        if not path.is_file() or path.name == "manifest.json":
            continue
        name = path.relative_to(SOURCE).as_posix()
        if (not path.resolve().is_relative_to(SOURCE.resolve()) or path.suffix not in {".js", ".html", ".css", ".png"}
                or any(part.startswith(".") for part in path.relative_to(SOURCE).parts)):
            raise ValueError(f"请核对额外文件 {name}")
        data = path.read_bytes()
        if path.suffix == ".html":
            for ref in re.findall(r'(?:src|href)="([^"]+)"', data.decode()):
                required.add(ref.lstrip("/") if ref.startswith("/") else (Path(name).parent / ref).as_posix())
        if path.suffix == ".js" and (b"com.tabkeep.desktop.dev" in data or b"localhost:3000" in data):
            raise ValueError(f"请检查开发版代码 {name}")
        files[name] = data
    if required - files.keys():
        raise ValueError(f"缺少文件 {required - files.keys()}")
    OUTPUT.mkdir(parents=True, exist_ok=True)
    target = OUTPUT / f"TabKeep-Edge-{version}.zip"
    with ZipFile(target, "w") as archive:
        for name, data in files.items():
            archive.writestr(ZipInfo(name), data, compress_type=ZIP_DEFLATED)
    with ZipFile(target) as archive:
        if archive.testzip() or any(archive.read(k) != v for k, v in files.items()):
            raise ValueError("压缩包校验失败")
    digest = hashlib.sha256(target.read_bytes()).hexdigest()
    target.with_suffix(".sha256").write_text(f"{digest}  {target.name}\n", encoding="ascii")
    print(f"{target} ({len(files)} files) {digest}")
    return target


if __name__ == "__main__":
    package()
