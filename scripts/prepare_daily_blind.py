"""从本机资讯只读快照生成日报盲测。默认回看昨天起的七个完整自然日。"""

from __future__ import annotations

import argparse
import json
import random
import sqlite3
import sys
from contextlib import closing, nullcontext
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from unittest.mock import patch
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from services import storage
from services.news import daily, db, interest, personalization
from services.news.recommendation_evaluation import _clean_display_text

Row = dict[str, Any]


def question(row: Row, day: str, section: str) -> Row:
    """不在题面附上来源、链接、推荐理由或阅读历史。监控仅取日报显示的内容。"""
    story = daily._story({"row": row})
    title = _clean_display_text(story.title) or "未命名条目"
    snippet = story.summary if section != "focus" else (row.get("translated_content") or row.get("content") or "")
    text = _clean_display_text(str(snippet))
    if text.startswith(title):
        text = text[len(title):].strip()
    return {"day": day, "title": title, "text": text[:460] + ("…" if len(text) > 460 else "")}


def combine_identical(exam: Row, key: Row) -> None:
    """同日题面完全相同只问一次，原榜单的重复位置保留在计分表。"""
    for page in exam["pages"]:
        if page["type"] != "focus":
            continue
        seen: dict[tuple[str, str], str] = {}
        mapping = {}
        for item in page["items"]:
            qid = item["id"]
            mapping[qid] = seen.setdefault((item["title"], item["text"]), qid)
        page["items"] = [item for item in page["items"] if mapping[item["id"]] == item["id"]]
        day = next(d for d in key["days"] if d["day"] == page["name"])
        for group in ("latest", "recommended", "daily", "miss"):
            day[group] = [mapping[qid] for qid in day[group]]
        selected = set(day["latest"] + day["recommended"] + day["daily"])
        day["miss"] = list(dict.fromkeys(i for i in day["miss"] if i not in selected))


def make_batch(end: date, days: int, seed: int) -> tuple[Row, Row]:
    rng = random.Random(seed)
    batch = uuid4().hex[:12]
    exam: Row = {"id": batch, "pages": []}
    key: Row = {"id": batch, "seed": seed, "algorithm": interest.ALGORITHM_VERSION,
                "created": datetime.now().astimezone().isoformat(), "days": [], "lookup": {}}
    profile = interest.current_profile()
    ranked = interest.keyword_recommended_items(None, 1_000_000, 0)["items"]
    preferences = db.interest_preferences()
    audit: dict[str, list[Row]] = {"projects": [], "monitors": []}
    for offset in range(days):
        day = end - timedelta(days=offset)
        stamp = day.isoformat()
        rows = db.daily_candidates(stamp)
        by_id = {row["id"]: row for row in rows}
        visible = personalization.apply_preferences(
            [row for row in rows if row["source_type"] in {"rss", "tieba", "xiaoheihe"}], preferences)
        focus = {row["id"] for row in visible}
        brief = daily.build(day)
        latest = sorted(visible, key=lambda r: (r.get("published_at") or r["fetched_at"], r["fetched_at"]),
                        reverse=True)
        groups = {
            "latest": [row["id"] for row in latest[:6]],
            "recommended": [row["id"] for row in ranked if row["id"] in focus][:6],
            "daily": [s.id for s in brief.stories if s.section == "focus"],
        }
        chosen = set().union(*groups.values())
        if not chosen <= focus:
            raise ValueError("日报样本与当天候选不一致")
        remaining = sorted(focus - chosen)
        groups["miss"] = rng.sample(remaining, min(3, len(remaining)))
        selected = sorted(chosen | set(groups["miss"]))
        rng.shuffle(selected)
        page: Row = {"name": stamp, "type": "focus", "items": []}
        mapping: dict[str, str] = {}
        for section, ids in [
            ("focus", selected),
            ("projects", [r["id"] for r in rows if r["source_type"] in {"github", "civitai"}]),
            ("monitors", [r["id"] for r in rows if r["source_type"] == "web_monitor"]),
        ]:
            # 仓库累计卡在多天共用一个条目 ID，题号必须按日期重新分配。
            for item in ids:
                qid = f"Q{len(key['lookup']) + 1:04}"
                mapping[item] = qid
                key["lookup"][qid] = {"item": item, "day": stamp}
                target = page["items"] if section == "focus" else audit[section]
                target.append({"id": qid, **question(by_id[item], stamp, section)})
            if section != "focus":
                groups[section] = [s.id for s in brief.stories if s.section == section]
        if selected:
            exam["pages"].append(page)
        key["days"].append({"day": stamp, "pool": len(visible),
                            **{name: [mapping[item] for item in ids] for name, ids in groups.items()}})
    for section, title in [("projects", "项目更新"), ("monitors", "网页监控")]:
        rng.shuffle(audit[section])
        if audit[section]:
            exam["pages"].append({"name": title, "type": section, "items": audit[section]})
    key["profileAsOf"] = profile["windowEnd"]
    combine_identical(exam, key)
    return exam, key


def prepare(end: date, days: int, seed: int) -> Path:
    if not 1 <= days <= 31 or end >= date.today():
        raise ValueError("请选择过去 1 至 31 个完整自然日")
    now = datetime.now(timezone.utc)
    # 兴趣画像可能在读取时更新。所有排序都在独立内存库执行，不写回正式库。
    with closing(sqlite3.connect(":memory:")) as snapshot:
        snapshot.row_factory = sqlite3.Row
        with closing(sqlite3.connect(db.get_db_path().resolve().as_uri() + "?mode=ro", uri=True)) as source:
            source.backup(snapshot)
        with patch.object(db, "connect", return_value=nullcontext(snapshot)), patch.object(interest, "_now", return_value=now):
            exam, key = make_batch(end, days, seed)
    if not exam["pages"]:
        raise ValueError("选定日期内没有可用资讯")
    out = storage.DATA_DIR / "news_daily_evaluations" / (end.isoformat() + "-" + exam["id"])
    out.mkdir(parents=True, exist_ok=False)
    encoded = json.dumps(exam, ensure_ascii=False)
    template = Path(__file__).with_name("daily_blind.html").read_text(encoding="utf-8")
    (out / "index.html").write_text(template.replace("/*EXAM*/null", encoded.replace("<", r"\u003c")), encoding="utf-8")
    (out / "questions.json").write_text(encoded, encoding="utf-8")
    (out / "groups.js").write_text("window.groups = " + json.dumps(key, indent=2) + ";\n", encoding="utf-8")
    print(out)
    for page in exam["pages"]:
        print(page["name"], len(page["items"]))
    print("候选总计", sum(day["pool"] for day in key["days"]))
    return out


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--end", type=date.fromisoformat, default=date.today() - timedelta(days=1))
    parser.add_argument("--days", type=int, default=7)
    parser.add_argument("--seed", type=int, default=20261216)
    args = parser.parse_args()
    prepare(args.end, args.days, args.seed)
