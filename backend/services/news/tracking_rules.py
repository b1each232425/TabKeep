"""按来源设置追踪规则。原始条目保留，读取前按原始字段筛选。"""

import re
import sqlite3
import time
import uuid
from collections import defaultdict
from urllib.parse import unquote

from fastapi import HTTPException
from pydantic import ValidationError

from schemas.news_tracking_rules import PriceAlert, PricePoint, TrackingDetails, TrackingOptions

TRACKED = {"github", "civitai", "steam", "huggingface"}
_PRERELEASE = re.compile(
    r"(?:^|[.\s_/(+-]|\d)(?:pre[- ]?release|alpha|beta|preview|nightly|canary|snapshot|rc|pre|dev)"
    r"(?=$|[.\s_/)+-]|\d)|预发布|测试版|预览版", re.I,
)
_README = re.compile(
    r"(?:(?:docs?|chore)(?:\([^)]*\))?!?:\s*)?"
    r"(?:(?:update|create|edit|fix|delete|upload|add|modify)\s+)?"
    r"readme(?:\.(?:md|rst|txt|markdown))?\.?", re.I,
)
_PRICE = re.compile(r"¥(\d{1,8})\.(\d\d)")


def initialize(conn: sqlite3.Connection) -> None:
    conn.execute("""CREATE TABLE IF NOT EXISTS news_tracking_rules (
        source_id TEXT PRIMARY KEY REFERENCES news_sources(id) ON DELETE CASCADE,
        github_mode TEXT NOT NULL, options TEXT NOT NULL
    )""")
    conn.execute("""CREATE TABLE IF NOT EXISTS news_price_alerts (
        item_id TEXT PRIMARY KEY REFERENCES news_items(id) ON DELETE CASCADE,
        source_id TEXT NOT NULL REFERENCES news_sources(id) ON DELETE CASCADE,
        title TEXT NOT NULL, consumed INTEGER NOT NULL DEFAULT 0, claimed_until INTEGER NOT NULL DEFAULT 0
    )""")
    if not any(row["name"] == "claimed_until" for row in conn.execute("PRAGMA table_info(news_price_alerts)")):
        conn.execute("ALTER TABLE news_price_alerts ADD COLUMN claimed_until INTEGER NOT NULL DEFAULT 0")
    conn.execute("""CREATE INDEX IF NOT EXISTS idx_news_price_pending
        ON news_price_alerts(source_id) WHERE consumed=0""")
    conn.execute("DROP TRIGGER IF EXISTS discard_inactive_price_alerts")
    conn.execute("""CREATE TRIGGER discard_inactive_price_alerts
        AFTER UPDATE OF is_active, is_deleted, refresh_paused ON news_sources
        WHEN NEW.is_active=0 OR NEW.is_deleted=1 OR NEW.refresh_paused=1 BEGIN
          UPDATE news_price_alerts SET consumed=1 WHERE source_id=NEW.id AND consumed=0;
        END""")
    if not any(row["name"] == "tracking_hidden" for row in conn.execute("PRAGMA table_info(news_items)")):
        conn.execute("ALTER TABLE news_items ADD COLUMN tracking_hidden INTEGER NOT NULL DEFAULT 0")


def visible_predicate(alias: str) -> str:
    # 仅 GitHub 动态卡片需要读取模式。普通资讯、订阅源计数与批量已读共用同一条件。
    return f"""({alias}.tracking_hidden = 0 AND CASE
        WHEN {alias}.dedupe_key NOT LIKE 'github-digest:%' THEN 1
        ELSE CASE (SELECT github_mode FROM news_tracking_rules WHERE source_id = {alias}.source_id)
            WHEN 'releases' THEN 0
            WHEN 'daily' THEN {alias}.dedupe_key <> 'github-digest:repository'
            ELSE {alias}.dedupe_key = 'github-digest:repository' OR (
                {alias}.id NOT LIKE 'tracking-day-%' AND NOT EXISTS (
                    SELECT 1 FROM news_items AS repository_digest
                    WHERE repository_digest.source_id = {alias}.source_id
                        AND repository_digest.dedupe_key = 'github-digest:repository'
                )
            )
        END END)"""


def _source(conn: sqlite3.Connection, source_id: str) -> sqlite3.Row:
    row = conn.execute("SELECT id,source_type,title,url FROM news_sources WHERE id=? AND is_deleted=0",
                       (source_id,)).fetchone()
    if not row or row["source_type"] not in TRACKED:
        raise HTTPException(404, "此来源不支持动态追踪。")
    return row


def _options(conn: sqlite3.Connection, source_id: str) -> TrackingOptions | None:
    row = conn.execute("SELECT options FROM news_tracking_rules WHERE source_id=?", (source_id,)).fetchone()
    if row:
        try:
            return TrackingOptions.model_validate_json(row["options"])
        except ValidationError:
            return None
    return None


def _model_fields(text: str) -> tuple[str, str]:
    fields = dict(line.split("：", 1) for line in text.split("\n\n更新说明：", 1)[0].split("\n\n")
                  if line.startswith(("版本：", "底模：")))
    return fields.get("版本", ""), fields.get("底模", "")


def _amounts(content: str) -> list[int]:
    return [int(yuan) * 100 + int(fen) for yuan, fen in _PRICE.findall(content)]


def details(conn: sqlite3.Connection, source_id: str) -> TrackingDetails:
    kind = _source(conn, source_id)["source_type"]
    options = _options(conn, source_id) or TrackingOptions()
    bases: set[str] = set()
    versions: set[str] = set()
    prices = []
    if kind == "civitai":
        for row in conn.execute("SELECT content FROM news_items WHERE source_id=?", (source_id,)):
            version, base = _model_fields(row["content"])
            if base:
                bases.add(base)
            if version:
                versions.add(version)
    if kind == "steam":
        # 订阅时的首次报价和之后的每次变价均已存为原始资讯，沿用历史，避免制造插值报价。
        for row in conn.execute("""SELECT COALESCE(published_at,fetched_at) AS at, content FROM news_items
                WHERE source_id=? AND dedupe_key LIKE 'price:%' ORDER BY at,rowid""", (source_id,)):
            amounts = _amounts(row["content"])
            if amounts:
                prices.append(PricePoint(at=row["at"], cents=amounts[-1]))
    return TrackingDetails(options=options, prices=prices, baseModels=sorted(bases), versions=sorted(versions))


def _upsert_batch(conn: sqlite3.Connection, source_id: str, key: str, title: str, body: str,
                  link: str, published: str, fetched: str, historical: bool, read: bool = False) -> None:
    # 既有历史卡片保持原样；合并卡片出现新的非历史动态后重新标记为未读。
    conn.execute("""INSERT INTO news_items
        (id,source_id,dedupe_key,title,content,url,published_at,fetched_at,first_seen_at,is_historical,is_read)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(source_id,dedupe_key) DO UPDATE SET
          title=excluded.title, content=excluded.content, url=excluded.url, tracking_hidden=0,
          published_at=excluded.published_at, fetched_at=excluded.fetched_at,
          is_historical=excluded.is_historical,
          is_read=CASE WHEN excluded.published_at > news_items.published_at AND NOT excluded.is_historical
                    THEN 0 ELSE news_items.is_read END
        WHERE news_items.id LIKE 'tracking-day-%'""",
        ("tracking-day-" + uuid.uuid4().hex, source_id, key, title, body, link,
         published, fetched, fetched, historical, read))


def after_activity(conn: sqlite3.Connection, source_id: str) -> None:
    options = _options(conn, source_id)
    if not options or options.githubMode != "daily":
        return
    source = conn.execute("SELECT url FROM news_sources WHERE id=?", (source_id,)).fetchone()
    link = source["url"].removesuffix("/releases.atom") + "/activity"
    for row in conn.execute("""SELECT local_day, COUNT(*) AS n, MAX(occurred_at) AS published,
            MAX(updated_at) AS fetched, MIN(is_historical) AS historical
            FROM github_activity_events WHERE source_id=? GROUP BY local_day""", (source_id,)):
        day = row["local_day"]
        _upsert_batch(conn, source_id, "github-digest:" + day, f"{day} · {row['n']} 条项目动态",
                      "展开动态列表查看当天的提交与讨论。", link, row["published"], row["fetched"],
                      bool(row["historical"]))


def _apply_filters(conn: sqlite3.Connection, source_id: str, kind: str, rules: TrackingOptions) -> None:
    changes: list[tuple[bool, str]] = []
    grouped: dict[str, list[sqlite3.Row]] = defaultdict(list)
    for row in conn.execute("""SELECT *, date(published_at,'localtime') AS day FROM news_items
            WHERE source_id=? ORDER BY published_at DESC, id""", (source_id,)):
        key = row["dedupe_key"]
        hidden = False
        if kind == "github" and rules.hidePrereleases and not key.startswith("github-digest:"):
            tag = unquote((row["url"] or "").partition("/releases/tag/")[2])
            hidden = bool(_PRERELEASE.search(tag) or _PRERELEASE.search(row["title"]))
        elif kind == "civitai":
            version, base = _model_fields(row["content"])
            hidden = bool((rules.version.casefold() not in version.casefold())
                          or (rules.baseModel and rules.baseModel.casefold() != base.casefold()))
        elif kind == "huggingface":
            if key.startswith("hf-day:"):
                hidden = True
            elif key.startswith("commit:"):
                hidden = bool(rules.skipReadme and _README.fullmatch(row["title"].strip()))
                if not hidden and rules.mergeCommits and row["day"]:
                    grouped[row["day"]].append(row)
        if row["tracking_hidden"] != hidden:
            changes.append((hidden, row["id"]))
    conn.executemany("UPDATE news_items SET tracking_hidden=? WHERE id=?", changes)
    for day, commits in grouped.items():
        if len(commits) < 2:
            continue
        latest = commits[0]
        conn.executemany("UPDATE news_items SET tracking_hidden=1 WHERE id=?", [(row["id"],) for row in commits])
        body = "\n\n".join(f"{row['title']}\n{row['url']}" for row in commits)
        _upsert_batch(conn, source_id, "hf-day:" + day, f"{day} · {len(commits)} 次提交",
                      body, latest["url"], latest["published_at"], latest["fetched_at"],
                      all(row["is_historical"] for row in commits), all(row["is_read"] for row in commits))


def _alerts(conn: sqlite3.Connection, source_id: str, timestamp: str, rules: TrackingOptions) -> None:
    for row in conn.execute("""SELECT id, content, title FROM news_items WHERE source_id=? AND fetched_at=?
            AND dedupe_key LIKE 'price:%' AND is_historical=0""", (source_id, timestamp)):
        amounts = _amounts(row["content"])
        if len(amounts) != 2 or amounts[1] >= amounts[0]:
            continue
        if rules.targetCents is not None and amounts[1] <= rules.targetCents < amounts[0]:
            label = "到价提醒"
        elif rules.alertOnDrop:
            label = "降价提醒"
        else:
            continue
        if not row["title"].startswith(("到价提醒 · ", "降价提醒 · ")):
            title = f"{label} · {row['title']}"
            conn.execute("UPDATE news_items SET title=? WHERE id=?", (title, row["id"]))
            conn.execute("INSERT OR IGNORE INTO news_price_alerts(item_id,source_id,title) VALUES(?,?,?)",
                         (row["id"], source_id, title))


def claim_price_alerts(conn: sqlite3.Connection) -> list[PriceAlert]:
    """在写事务内领取，扩展未确认的提醒两分钟后重新可用。"""
    now = int(time.time())
    rows = conn.execute("""SELECT a.item_id, a.source_id, a.title FROM news_price_alerts a
            JOIN news_sources s ON a.source_id=s.id
            WHERE a.consumed=0 AND a.claimed_until<=? AND s.is_active=1 AND s.is_deleted=0 AND s.refresh_paused=0
            ORDER BY a.rowid LIMIT 20""", (now,)).fetchall()
    conn.executemany("UPDATE news_price_alerts SET claimed_until=? WHERE item_id=?",
                     [(now + 120, row["item_id"]) for row in rows])
    return [PriceAlert(sourceId=row["source_id"], itemId=row["item_id"], title=row["title"]) for row in rows]


def ack_price_alerts(conn: sqlite3.Connection, item_ids: list[str]) -> None:
    conn.executemany("UPDATE news_price_alerts SET consumed=1 WHERE item_id=? AND claimed_until>0",
                     [(item_id,) for item_id in item_ids])


def after_fetch(conn: sqlite3.Connection, source_id: str, timestamp: str) -> None:
    options = _options(conn, source_id)
    if not options:
        return
    source = conn.execute("SELECT source_type,refresh_paused,is_active,is_deleted FROM news_sources WHERE id=?",
                          (source_id,)).fetchone()
    kind = source["source_type"]
    if kind == "steam":
        if source["is_active"] and not source["is_deleted"] and not source["refresh_paused"]:
            _alerts(conn, source_id, timestamp, options)
    elif kind in TRACKED:
        _apply_filters(conn, source_id, kind, options)


def save(conn: sqlite3.Connection, source_id: str, options: TrackingOptions) -> None:
    source = _source(conn, source_id)
    kind = source["source_type"]
    fields = {
        "github": {"githubMode", "hidePrereleases"},
        "civitai": {"baseModel", "version"},
        "huggingface": {"skipReadme", "mergeCommits"},
        "steam": {"targetCents", "alertOnDrop"},
    }
    options = TrackingOptions(**options.model_dump(include=fields[kind]))
    options.baseModel = options.baseModel.strip()
    options.version = options.version.strip()
    if options.githubMode == "releases":
        options.hidePrereleases = True
    if kind == "steam" and options != _options(conn, source_id):
        conn.execute("UPDATE news_price_alerts SET consumed=1 WHERE source_id=? AND consumed=0", (source_id,))
    if options == TrackingOptions():
        conn.execute("DELETE FROM news_tracking_rules WHERE source_id=?", (source_id,))
    else:
        conn.execute("""INSERT OR REPLACE INTO news_tracking_rules(source_id,github_mode,options)
            VALUES(?,?,?)""", (source_id, options.githubMode, options.model_dump_json()))
    if kind != "steam":
        _apply_filters(conn, source_id, kind, options)
    if kind == "github":
        after_activity(conn, source_id)
