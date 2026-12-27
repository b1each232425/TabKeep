"""资讯订阅与条目的 SQLite 持久化。"""

import hashlib
import json
import sqlite3
import time
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from threading import Event

from services import history_archive, storage
from services.news import tracking_rules
from services.news.tieba import parse_forum_name
from services.news.forums import COOLAPK_ROUTE
from urllib.parse import urlsplit
from services.news.url_utils import canonicalize_url

TRACKED_TYPES = ("github", "civitai", "huggingface", "steam")
MARK_READ_UNDO_SECONDS = 15
NEWS_AGENT_PIPELINE_VERSION = "news-enrichment-v1"


def news_agent_content_hash(
    source_type: str,
    title: str,
    content: str,
    url: str | None,
) -> str:
    """为资讯原文生成稳定指纹，内容变化时重新排队。"""
    raw = json.dumps(
        [source_type, title, content, url or ""],
        ensure_ascii=False,
        separators=(",", ":"),
    )
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def github_repository_events_fingerprint(events: list[dict[str, object]]) -> str:
    """为仓库级动态摘要计算稳定指纹。"""
    payload = [
        [
            event.get("event_key"),
            event.get("event_type"),
            event.get("title"),
            event.get("body"),
            event.get("url"),
            event.get("actor"),
            event.get("occurred_at"),
        ]
        for event in events
    ]
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _github_activity_event_fingerprint(event: dict[str, object]) -> str:
    raw = json.dumps(
        [
            event.get("event_key"),
            event.get("event_type"),
            event.get("title"),
            event.get("body"),
            event.get("url"),
            event.get("actor"),
            event.get("occurred_at"),
        ],
        ensure_ascii=False,
        separators=(",", ":"),
    )
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _visible_item_predicate(alias: str = "i") -> str:
    return tracking_rules.visible_predicate(alias)


def get_db_path() -> Path:
    """读取当前运行时的数据目录，便于源码、打包应用和测试共用。"""
    return storage.DATA_DIR / "news.sqlite3"


@contextmanager
def connect() -> Iterator[sqlite3.Connection]:
    """打开独立连接并确保事务提交或回滚。"""
    path = get_db_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(path, timeout=10)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    connection.execute("PRAGMA busy_timeout = 10000")
    try:
        yield connection
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()


# 列表状态和实际领取使用同一授权条件。只处理新内容时，重建的旧文章任务也不应上传。
_AGENT_ALLOWED_SQL = """
    EXISTS (
        SELECT 1 FROM news_agent_metadata m WHERE m.key='background_policy'
        AND (m.value='all' OR (m.value<>'off' AND julianday(t.created_at)>julianday(m.value)
            AND NOT EXISTS (SELECT 1 FROM news_items original WHERE original.id=t.target_id
                AND t.task_type='item'
                AND julianday(COALESCE(original.first_seen_at,original.fetched_at))<=julianday(m.value))))
    )
"""
_AGENT_VISIBLE_STATUS_SQL = f"""CASE WHEN t.status IN ('pending','waiting_model','retry')
        AND NOT {_AGENT_ALLOWED_SQL} THEN NULL ELSE t.status END
"""
_LATEST_AGENT_SQL = """FROM news_agent_tasks t WHERE t.target_id = i.id
     ORDER BY t.created_at DESC, t.rowid DESC LIMIT 1"""
_AGENT_STATUS_SQL = f"""
    (SELECT {_AGENT_VISIBLE_STATUS_SQL} {_LATEST_AGENT_SQL})
"""


def _add_agent_results(rows: list[sqlite3.Row]) -> list[dict[str, object]]:
    """把任务状态及当前结果加入资讯列表行。"""
    items: list[dict[str, object]] = []
    for row in rows:
        item = dict(row)
        result_json = item.pop("agent_result_json", None)
        if isinstance(result_json, str):
            try:
                result = json.loads(result_json)
            except json.JSONDecodeError:
                result = None
            if isinstance(result, dict):
                summary = result.get("summary")
                highlights = result.get("highlights")
                item["agent_summary"] = summary if isinstance(summary, str) else None
                item["agent_highlights"] = (
                    [highlight for highlight in highlights if isinstance(highlight, str)]
                    if isinstance(highlights, list)
                    else []
                )
            else:
                item["agent_summary"] = None
                item["agent_highlights"] = []
        else:
            item["agent_summary"] = None
            item["agent_highlights"] = []
        items.append(item)
    return items


def init_db() -> None:
    """创建资讯采集所需的本地表和索引。"""
    with connect() as connection:
        connection.executescript(
            """
            CREATE TABLE IF NOT EXISTS news_sources (
                id TEXT PRIMARY KEY,
                url TEXT NOT NULL UNIQUE,
                feed_url TEXT,
                title TEXT NOT NULL,
                icon_url TEXT,
                icon_asset TEXT,
                source_type TEXT NOT NULL DEFAULT 'rss',
                is_active INTEGER NOT NULL DEFAULT 1,
                is_deleted INTEGER NOT NULL DEFAULT 0,
                initial_history_loaded INTEGER NOT NULL DEFAULT 0,
                etag TEXT,
                last_modified TEXT,
                created_at TEXT NOT NULL,
                last_checked_at TEXT,
                last_success_at TEXT,
                last_error TEXT
            );
            CREATE TABLE IF NOT EXISTS news_items (
                id TEXT PRIMARY KEY,
                source_id TEXT NOT NULL REFERENCES news_sources(id),
                dedupe_key TEXT NOT NULL,
                title TEXT NOT NULL,
                url TEXT,
                canonical_url TEXT,
                content TEXT NOT NULL DEFAULT '',
                image_url TEXT,
                image_asset TEXT,
                author TEXT,
                published_at TEXT,
                fetched_at TEXT NOT NULL,
                first_seen_at TEXT,
                is_historical INTEGER NOT NULL DEFAULT 0,
                is_read INTEGER NOT NULL DEFAULT 0,
                reading_progress REAL NOT NULL DEFAULT 0,
                last_read_at TEXT,
                UNIQUE(source_id, dedupe_key)
            );
            CREATE TABLE IF NOT EXISTS news_item_translations (
                item_id TEXT PRIMARY KEY REFERENCES news_items(id) ON DELETE CASCADE,
                translated_title TEXT NOT NULL,
                translated_content TEXT NOT NULL DEFAULT '',
                model TEXT NOT NULL,
                translated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS news_read_batches (
                token TEXT PRIMARY KEY,
                expires_at REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS news_read_batch_items (
                item_id TEXT PRIMARY KEY REFERENCES news_items(id) ON DELETE CASCADE,
                token TEXT NOT NULL REFERENCES news_read_batches(token) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_news_read_batch_items ON news_read_batch_items(token);
            CREATE TABLE IF NOT EXISTS civitai_subscriptions (
                source_id TEXT PRIMARY KEY REFERENCES news_sources(id) ON DELETE CASCADE,
                model_id INTEGER NOT NULL UNIQUE,
                subscribed_at TEXT NOT NULL,
                last_seen_published_at TEXT,
                last_seen_version_id INTEGER,
                history_loaded INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS github_activity_state (
                source_id TEXT PRIMARY KEY REFERENCES news_sources(id) ON DELETE CASCADE,
                cursor_at TEXT NOT NULL,
                default_branch TEXT NOT NULL DEFAULT '',
                history_loaded INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS github_backfill_limit (
                id INTEGER PRIMARY KEY CHECK(id = 1), retry_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS github_backfill (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                source_id TEXT NOT NULL REFERENCES news_sources(id) ON DELETE CASCADE,
                kind TEXT NOT NULL, url TEXT NOT NULL, context TEXT NOT NULL,
                since_at TEXT NOT NULL, until_at TEXT NOT NULL,
                retry_at INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
                UNIQUE(source_id, url, since_at)
            );
            CREATE INDEX IF NOT EXISTS idx_github_backfill_due ON github_backfill(retry_at, id);
            CREATE TABLE IF NOT EXISTS github_activity_events (
                id TEXT PRIMARY KEY,
                source_id TEXT NOT NULL REFERENCES news_sources(id) ON DELETE CASCADE,
                event_key TEXT NOT NULL,
                event_type TEXT NOT NULL,
                title TEXT NOT NULL,
                body TEXT NOT NULL DEFAULT '',
                url TEXT,
                actor TEXT,
                occurred_at TEXT NOT NULL,
                local_day TEXT NOT NULL,
                is_historical INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL,
                UNIQUE(source_id, event_key)
            );
            CREATE TABLE IF NOT EXISTS github_activity_digests (
                source_id TEXT NOT NULL REFERENCES news_sources(id) ON DELETE CASCADE,
                local_day TEXT NOT NULL,
                news_item_id TEXT NOT NULL REFERENCES news_items(id) ON DELETE CASCADE,
                event_fingerprint TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY(source_id, local_day),
                UNIQUE(news_item_id)
            );
            CREATE TABLE IF NOT EXISTS github_repository_digests (
                source_id TEXT PRIMARY KEY REFERENCES news_sources(id) ON DELETE CASCADE,
                news_item_id TEXT NOT NULL UNIQUE REFERENCES news_items(id) ON DELETE CASCADE,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS github_repository_digest_events (
                source_id TEXT NOT NULL REFERENCES news_sources(id) ON DELETE CASCADE,
                event_key TEXT NOT NULL,
                event_fingerprint TEXT NOT NULL,
                summarized_at TEXT NOT NULL,
                PRIMARY KEY(source_id, event_key)
            );
            CREATE TABLE IF NOT EXISTS news_agent_tasks (
                id TEXT PRIMARY KEY,
                task_key TEXT NOT NULL UNIQUE,
                task_type TEXT NOT NULL,
                target_id TEXT NOT NULL,
                source_id TEXT NOT NULL REFERENCES news_sources(id) ON DELETE CASCADE,
                content_hash TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending',
                attempt_count INTEGER NOT NULL DEFAULT 0,
                next_attempt_at TEXT,
                last_error TEXT,
                result_json TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                completed_at TEXT
            );
            CREATE TABLE IF NOT EXISTS news_agent_metadata (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS news_daily_reports (
                day TEXT PRIMARY KEY,
                saved_at TEXT NOT NULL,
                brief TEXT NOT NULL,
                monitor_ids TEXT NOT NULL,
                model_failed INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_news_items_published
                ON news_items(published_at DESC, fetched_at DESC);
            -- 单源列表的排序也要把缺失的发布时间回退到抓取时间，并按编号打破并列。
            CREATE INDEX IF NOT EXISTS idx_news_source_feed
                ON news_items(source_id, COALESCE(published_at, fetched_at) DESC, fetched_at DESC, id);
            DROP INDEX IF EXISTS idx_news_items_source;
            CREATE INDEX IF NOT EXISTS idx_news_items_url ON news_items(url) WHERE url IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_news_sources_active
                ON news_sources(is_active, last_checked_at);
            CREATE INDEX IF NOT EXISTS idx_github_activity_events_day
                ON github_activity_events(source_id, local_day, occurred_at);
            CREATE INDEX IF NOT EXISTS idx_github_repository_digest_events_source
                ON github_repository_digest_events(source_id, summarized_at);
            CREATE INDEX IF NOT EXISTS idx_news_agent_tasks_ready
                ON news_agent_tasks(status, next_attempt_at, created_at);
            -- 列表、推荐和历史按条目查最近状态，不限定任务类型。
            CREATE INDEX IF NOT EXISTS idx_news_agent_target_recent
                ON news_agent_tasks(target_id, created_at DESC);
            DROP INDEX IF EXISTS idx_news_agent_tasks_target;
            CREATE TABLE IF NOT EXISTS interest_import_batches (
                id TEXT PRIMARY KEY,
                browser TEXT NOT NULL,
                profile_id TEXT NOT NULL,
                range_start TEXT NOT NULL,
                range_end TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'running',
                visits_read INTEGER NOT NULL DEFAULT 0,
                events_added INTEGER NOT NULL DEFAULT 0,
                started_at TEXT NOT NULL,
                completed_at TEXT,
                error TEXT
            );
            CREATE TABLE IF NOT EXISTS interest_events (
                id TEXT PRIMARY KEY,
                origin TEXT NOT NULL,
                event_type TEXT NOT NULL,
                occurred_at TEXT NOT NULL,
                source_id TEXT REFERENCES news_sources(id) ON DELETE SET NULL,
                news_item_id TEXT REFERENCES news_items(id) ON DELETE SET NULL,
                canonical_url TEXT,
                title TEXT,
                topic_key TEXT,
                transition TEXT,
                duration_ms INTEGER,
                dedupe_key TEXT UNIQUE,
                import_batch_id TEXT REFERENCES interest_import_batches(id) ON DELETE CASCADE,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_interest_events_time
                ON interest_events(occurred_at DESC);
            CREATE INDEX IF NOT EXISTS idx_interest_subscription_source
                ON interest_events(source_id) WHERE event_type = 'subscription_added';
            CREATE INDEX IF NOT EXISTS idx_interest_events_item
                ON interest_events(news_item_id, occurred_at DESC);
            CREATE INDEX IF NOT EXISTS idx_interest_events_url
                ON interest_events(canonical_url, occurred_at DESC);
            CREATE INDEX IF NOT EXISTS idx_interest_events_topic
                ON interest_events(topic_key, occurred_at DESC);
            CREATE TABLE IF NOT EXISTS interest_profile_runs (
                id TEXT PRIMARY KEY,
                algorithm_version TEXT NOT NULL,
                window_start TEXT NOT NULL,
                window_end TEXT NOT NULL,
                generated_at TEXT NOT NULL,
                event_count INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS interest_topics (
                id TEXT PRIMARY KEY,
                profile_id TEXT NOT NULL REFERENCES interest_profile_runs(id) ON DELETE CASCADE,
                topic_key TEXT NOT NULL,
                label TEXT NOT NULL,
                score REAL NOT NULL,
                evidence_count INTEGER NOT NULL DEFAULT 0,
                last_seen_at TEXT,
                keywords_json TEXT NOT NULL DEFAULT '[]',
                UNIQUE(profile_id, topic_key)
            );
            CREATE INDEX IF NOT EXISTS idx_interest_topics_profile
                ON interest_topics(profile_id, score DESC);
            CREATE TABLE IF NOT EXISTS interest_preferences (
                kind TEXT NOT NULL,
                value TEXT NOT NULL,
                action TEXT NOT NULL,
                PRIMARY KEY(kind, value)
            );
            CREATE TABLE IF NOT EXISTS topic_suggestions (
                id TEXT PRIMARY KEY,
                profile_id TEXT NOT NULL REFERENCES interest_profile_runs(id) ON DELETE CASCADE,
                provider TEXT NOT NULL,
                platform_topic_id TEXT NOT NULL,
                title TEXT NOT NULL,
                topic_group TEXT NOT NULL DEFAULT '',
                score REAL NOT NULL,
                reason TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'pending',
                source_id TEXT REFERENCES news_sources(id) ON DELETE SET NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                UNIQUE(profile_id, provider, platform_topic_id)
            );
            CREATE INDEX IF NOT EXISTS idx_topic_suggestions_status
                ON topic_suggestions(status, score DESC);
            """
        )
        columns = {
            str(row["name"])
            for row in connection.execute("PRAGMA table_info(news_sources)").fetchall()
        }
        if "source_type" not in columns:
            connection.execute(
                "ALTER TABLE news_sources ADD COLUMN source_type TEXT NOT NULL DEFAULT 'rss'"
            )
        # 暂停刷新保留订阅和历史，不能使用旧版中代表已退订的 is_active。
        if "refresh_paused" not in columns:
            connection.execute("ALTER TABLE news_sources ADD COLUMN refresh_paused INTEGER NOT NULL DEFAULT 0")
        if "refresh_minutes" not in columns:
            connection.execute("ALTER TABLE news_sources ADD COLUMN refresh_minutes INTEGER NOT NULL DEFAULT 0")
        if "retry_after_minutes" not in columns:
            connection.execute("ALTER TABLE news_sources ADD COLUMN retry_after_minutes INTEGER NOT NULL DEFAULT 0")
        if "feed_url" not in columns:
            connection.execute("ALTER TABLE news_sources ADD COLUMN feed_url TEXT")
        if "icon_url" not in columns:
            connection.execute("ALTER TABLE news_sources ADD COLUMN icon_url TEXT")
        if "icon_asset" not in columns:
            connection.execute("ALTER TABLE news_sources ADD COLUMN icon_asset TEXT")
        if "is_deleted" not in columns:
            connection.execute(
                "ALTER TABLE news_sources ADD COLUMN is_deleted INTEGER NOT NULL DEFAULT 0"
            )
        if "initial_history_loaded" not in columns:
            connection.execute(
                "ALTER TABLE news_sources ADD COLUMN initial_history_loaded INTEGER NOT NULL DEFAULT 0"
            )
        # 旧版的停用订阅按新的删除语义隐藏，但继续保留来源和历史文章。
        connection.execute(
            "UPDATE news_sources SET is_deleted = 1 WHERE is_active = 0 AND is_deleted = 0"
        )
        # 老版按日任务不再处理；原始事件和已生成的卡片仍保留在数据库中。
        connection.execute(
            """
            UPDATE news_agent_tasks SET status = 'superseded', updated_at = datetime('now')
            WHERE task_type = 'github_day'
                AND status IN ('pending', 'waiting_model', 'processing', 'retry', 'failed')
            """
        )
        tracking_rules.initialize(connection)
        item_columns = {
            str(row["name"])
            for row in connection.execute("PRAGMA table_info(news_items)").fetchall()
        }
        if "image_url" not in item_columns:
            connection.execute("ALTER TABLE news_items ADD COLUMN image_url TEXT")
        if "image_asset" not in item_columns:
            connection.execute("ALTER TABLE news_items ADD COLUMN image_asset TEXT")
        connection.execute("CREATE INDEX IF NOT EXISTS idx_news_image_asset ON news_items(image_asset) WHERE image_asset IS NOT NULL")
        if "canonical_url" not in item_columns:
            connection.execute("ALTER TABLE news_items ADD COLUMN canonical_url TEXT")
        if "first_seen_at" not in item_columns:
            connection.execute("ALTER TABLE news_items ADD COLUMN first_seen_at TEXT")
        if "is_historical" not in item_columns:
            connection.execute(
                "ALTER TABLE news_items ADD COLUMN is_historical INTEGER NOT NULL DEFAULT 0"
            )
        if "is_read" not in item_columns:
            connection.execute("ALTER TABLE news_items ADD COLUMN is_read INTEGER NOT NULL DEFAULT 0")
            # 只回填已有的有效阅读，选中、喜欢和批量标记都不产生浏览记录。
            connection.execute("""
                UPDATE news_items SET is_read = 1 WHERE id IN (
                    SELECT news_item_id FROM interest_events
                    WHERE news_item_id IS NOT NULL
                        AND event_type IN ('reader_read', 'reader_deep_read', 'open_original')
                )
            """)
        if "reading_progress" not in item_columns:
            connection.execute("ALTER TABLE news_items ADD COLUMN reading_progress REAL NOT NULL DEFAULT 0")
        if "last_read_at" not in item_columns:
            connection.execute("ALTER TABLE news_items ADD COLUMN last_read_at TEXT")
        connection.execute("""
            CREATE INDEX IF NOT EXISTS idx_news_resume ON news_items(last_read_at DESC)
            WHERE last_read_at IS NOT NULL
        """)
        connection.execute("""
            CREATE INDEX IF NOT EXISTS idx_news_unread ON news_items(source_id, dedupe_key)
            WHERE is_read = 0
        """)
        # 排序表达式与列表一致，发布时间缺失时仍可直接按索引分页。
        connection.execute("""
            CREATE INDEX IF NOT EXISTS idx_news_feed ON news_items(
                COALESCE(published_at, fetched_at) DESC, fetched_at DESC, id
            ) WHERE tracking_hidden = 0
        """)
        # 来源计数和可见性判断无需读取含正文的数据页。
        connection.execute("""
            CREATE INDEX IF NOT EXISTS idx_news_counts ON news_items(
                source_id, tracking_hidden, is_read, dedupe_key, id
            )
        """)
        connection.execute("DELETE FROM news_read_batches WHERE expires_at <= ?", (time.time(),))
        # 旧版触发器只同步已读状态。有效阅读还要脱离撤销范围，保留实际的阅读进度。
        connection.execute("DROP TRIGGER IF EXISTS news_record_read")
        connection.execute("""
            CREATE TRIGGER news_record_read AFTER INSERT ON interest_events
            WHEN NEW.news_item_id IS NOT NULL
                AND NEW.event_type IN ('reader_read', 'reader_deep_read', 'open_original')
            BEGIN
                UPDATE news_items SET is_read = 1 WHERE id = NEW.news_item_id AND is_read = 0;
                DELETE FROM news_read_batch_items WHERE item_id = NEW.news_item_id;
            END
        """)
        civitai_subscription_columns = {
            str(row["name"])
            for row in connection.execute("PRAGMA table_info(civitai_subscriptions)").fetchall()
        }
        if "history_loaded" not in civitai_subscription_columns:
            connection.execute(
                "ALTER TABLE civitai_subscriptions ADD COLUMN history_loaded INTEGER NOT NULL DEFAULT 0"
            )
        activity_state_columns = {
            str(row["name"])
            for row in connection.execute("PRAGMA table_info(github_activity_state)").fetchall()
        }
        if "history_loaded" not in activity_state_columns:
            connection.execute(
                "ALTER TABLE github_activity_state ADD COLUMN history_loaded INTEGER NOT NULL DEFAULT 0"
            )
        activity_event_columns = {
            str(row["name"])
            for row in connection.execute("PRAGMA table_info(github_activity_events)").fetchall()
        }
        if "is_historical" not in activity_event_columns:
            connection.execute(
                "ALTER TABLE github_activity_events ADD COLUMN is_historical INTEGER NOT NULL DEFAULT 0"
            )
        topic_columns = {row[1] for row in connection.execute("PRAGMA table_info(interest_topics)")}
        if "recent_score" not in topic_columns:
            connection.execute("ALTER TABLE interest_topics ADD COLUMN recent_score REAL NOT NULL DEFAULT 0")
        if "established" not in topic_columns:
            connection.execute("ALTER TABLE interest_topics ADD COLUMN established INTEGER NOT NULL DEFAULT 0")
        event_columns = {
            str(row["name"])
            for row in connection.execute("PRAGMA table_info(interest_events)").fetchall()
        }
        if "transition" not in event_columns:
            connection.execute("ALTER TABLE interest_events ADD COLUMN transition TEXT")
        for item in connection.execute(
            "SELECT id, url FROM news_items WHERE canonical_url IS NULL AND url IS NOT NULL"
        ).fetchall():
            canonical_url = canonicalize_url(str(item["url"]))
            if canonical_url:
                connection.execute(
                    "UPDATE news_items SET canonical_url = ? WHERE id = ?",
                    (canonical_url, item["id"]),
                )
        legacy_sources = connection.execute(
            "SELECT id, url FROM news_sources WHERE source_type = 'rss'"
        ).fetchall()
        for source in legacy_sources:
            try:
                if COOLAPK_ROUTE.fullmatch(urlsplit(str(source["url"])).path):
                    connection.execute("UPDATE news_sources SET source_type = 'coolapk' WHERE id = ?", (source["id"],))
                    continue
                forum_name = parse_forum_name(str(source["url"]))
            except ValueError:
                continue
            if forum_name:
                connection.execute(
                    "UPDATE news_sources SET source_type = 'tieba', title = ? WHERE id = ?",
                    (forum_name, source["id"]),
                )
        # 仅补齐没有订阅记录的旧来源，包含早期没有去重键的记录。
        sources = connection.execute(
            """
            SELECT s.id, s.url, s.title, s.created_at FROM news_sources AS s
            WHERE NOT EXISTS (
                SELECT 1 FROM interest_events AS e
                WHERE e.source_id = s.id AND e.event_type = 'subscription_added'
            )
            """
        ).fetchall()
        for source in sources:
            dedupe_key = f"migration:subscription:{source['id']}"
            connection.execute(
                """
                INSERT OR IGNORE INTO interest_events (
                    id, origin, event_type, occurred_at, source_id,
                    canonical_url, title, dedupe_key, created_at
                ) VALUES (?, 'subscription', 'subscription_added', ?, ?, ?, ?, ?, ?)
                """,
                (
                    uuid.uuid4().hex,
                    source["created_at"],
                    source["id"],
                    canonicalize_url(str(source["url"])),
                    source["title"],
                    dedupe_key,
                    source["created_at"],
                ),
            )
        connection.execute(
            """
            UPDATE interest_import_batches
            SET status = 'cancelled', completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                error = 'TabKeep 重启后取消了未完成的导入'
            WHERE status = 'running'
            """
        )
        baseline = connection.execute(
            "SELECT value FROM news_agent_metadata WHERE key = 'item_baseline_v1'"
        ).fetchone()
        if baseline is None:
            existing_items = connection.execute(
                """
                SELECT i.id, i.source_id, i.title, i.content, i.url, s.source_type
                FROM news_items AS i
                JOIN news_sources AS s ON s.id = i.source_id
                WHERE s.source_type IN ('github', 'civitai', 'huggingface', 'steam')
                    AND i.dedupe_key NOT LIKE 'github-digest:%'
                """
            )
            baseline_at = "1970-01-01T00:00:00Z"
            for item in existing_items:
                content_hash = news_agent_content_hash(
                    str(item["source_type"]),
                    str(item["title"]),
                    str(item["content"] or ""),
                    str(item["url"]) if item["url"] else None,
                )
                task_key = (
                    f"item:{item['id']}:{content_hash}:{NEWS_AGENT_PIPELINE_VERSION}"
                )
                connection.execute(
                    """
                    INSERT OR IGNORE INTO news_agent_tasks (
                        id, task_key, task_type, target_id, source_id, content_hash,
                        payload_json, status, created_at, updated_at
                    ) VALUES (?, ?, 'item', ?, ?, ?, '{}', 'skipped', ?, ?)
                    """,
                    (
                        uuid.uuid4().hex,
                        task_key,
                        item["id"],
                        item["source_id"],
                        content_hash,
                        baseline_at,
                        baseline_at,
                    ),
                )
            connection.execute(
                "INSERT INTO news_agent_metadata (key, value) VALUES ('item_baseline_v1', 'done')"
            )


        history_archive.initialize(connection)


def get_source(source_id: str) -> dict[str, object] | None:
    """按 ID 查询订阅源及条目数。"""
    with connect() as connection:
        row = connection.execute(
            f"""
            SELECT s.*, COUNT(CASE WHEN {_visible_item_predicate()} THEN i.id END) AS item_count
            FROM news_sources AS s
            LEFT JOIN news_items AS i ON i.source_id = s.id
            WHERE s.id = ?
            GROUP BY s.id
            """,
            (source_id,),
        ).fetchone()
    return dict(row) if row else None


def get_source_by_url(url: str) -> dict[str, object] | None:
    """按规范化地址查询订阅源。"""
    with connect() as connection:
        row = connection.execute("SELECT * FROM news_sources WHERE url = ?", (url,)).fetchone()
    return dict(row) if row else None


def existing_news_item_dedupe_keys(source_id: str, dedupe_keys: set[str]) -> set[str]:
    """读取某来源中已经保存的指定条目键，供历史回填准确计数。"""
    if not dedupe_keys:
        return set()
    placeholders = ", ".join("?" for _ in dedupe_keys)
    with connect() as connection:
        rows = connection.execute(
            f"""
            SELECT dedupe_key FROM news_items
            WHERE source_id = ? AND dedupe_key IN ({placeholders})
            """,
            (source_id, *sorted(dedupe_keys)),
        ).fetchall()
    return {str(row["dedupe_key"]) for row in rows}


def set_source_type(source_id: str, source_type: str) -> None:
    """更新已存在来源的采集类型。"""
    with connect() as connection:
        connection.execute(
            "UPDATE news_sources SET source_type = ? WHERE id = ?",
            (source_type, source_id),
        )


def get_civitai_subscription(source_id: str) -> dict[str, object] | None:
    """读取 Civitai 模型来源的版本检查游标。"""
    with connect() as connection:
        row = connection.execute(
            "SELECT * FROM civitai_subscriptions WHERE source_id = ?",
            (source_id,),
        ).fetchone()
    return dict(row) if row else None


def get_or_create_github_activity_state(source_id: str, initial_cursor: str) -> dict[str, object]:
    """读取仓库动态游标；新游标会在首次同步时回顾近期活动。"""
    with connect() as connection:
        connection.execute(
            """
            INSERT OR IGNORE INTO github_activity_state (source_id, cursor_at, updated_at)
            VALUES (?, ?, ?)
            """,
            (source_id, initial_cursor, initial_cursor),
        )
        row = connection.execute(
            "SELECT * FROM github_activity_state WHERE source_id = ?",
            (source_id,),
        ).fetchone()
    if row is None:
        raise RuntimeError("GitHub 动态同步状态无法创建")
    return dict(row)


def save_github_activity_batch(
    source_id: str,
    events: list[dict[str, str | None]],
    cursor_at: str,
    default_branch: str,
    updated_at: str,
    is_historical: bool = False,
    history_loaded: bool = False,
    historical_before: str | None = None,
    *,
    pending: list[tuple[str, str, str]] | None = None,
    since_at: str = "",
    completed_job: int | None = None,
) -> int:
    """幂等写入一轮动态，并在同一事务中推进同步游标。"""
    inserted = 0
    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        for event in events:
            event_is_historical = is_historical
            if historical_before is not None:
                event_is_historical = str(event["occurred_at"]) <= historical_before
            cursor = connection.execute(
                "SELECT id FROM github_activity_events WHERE source_id = ? AND event_key = ?",
                (source_id, event["event_key"]),
            ).fetchone()
            connection.execute(
                """
                INSERT INTO github_activity_events (
                    id, source_id, event_key, event_type, title, body, url, actor,
                    occurred_at, local_day, is_historical, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(source_id, event_key) DO UPDATE SET
                    event_type = excluded.event_type,
                    title = excluded.title,
                    body = excluded.body,
                    url = excluded.url,
                    actor = excluded.actor,
                    occurred_at = excluded.occurred_at,
                    local_day = excluded.local_day,
                    is_historical = MIN(github_activity_events.is_historical, excluded.is_historical),
                    updated_at = excluded.updated_at
                """,
                (
                    event["id"], source_id, event["event_key"], event["event_type"],
                    event["title"], event.get("body") or "", event.get("url"),
                    event.get("actor"), event["occurred_at"], event["local_day"],
                    int(event_is_historical), updated_at,
                ),
            )
            if cursor is None:
                if not event_is_historical:
                    inserted += 1
        if completed_job is not None:
            # Historical pages must never roll back the live sync cursor.
            connection.execute("DELETE FROM github_backfill WHERE id = ?", (completed_job,))
        else:
            connection.execute(
                """
                UPDATE github_activity_state
                SET cursor_at = ?, default_branch = ?, history_loaded = ?, updated_at = ?
                WHERE source_id = ?
                """,
                (cursor_at, default_branch, int(history_loaded), updated_at, source_id),
            )
        if pending:
            connection.executemany(
                """INSERT OR IGNORE INTO github_backfill
                   (source_id, kind, url, context, since_at, until_at)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                [(source_id, kind, url, context, since_at, cursor_at)
                 for kind, url, context in pending],
            )
        tracking_rules.after_activity(connection, source_id)
    return inserted


def next_github_backfill(now: int) -> dict[str, object] | None:
    with connect() as connection:
        row = connection.execute(
            """SELECT b.*, s.url AS source_url, s.created_at AS subscribed_at
               FROM github_backfill b JOIN news_sources s ON s.id = b.source_id
               WHERE s.is_active = 1 AND s.is_deleted = 0 AND s.refresh_paused = 0 AND b.retry_at <= ?
                 AND NOT EXISTS (SELECT 1 FROM github_backfill_limit WHERE retry_at > ?)
               ORDER BY b.kind IN ('timeline', 'reviews'), b.id LIMIT 1""", (now, now),
        ).fetchone()
    return dict(row) if row else None


def delay_github_backfill(job_id: int, retry_at: int, shared: bool) -> None:
    with connect() as connection:
        if shared:
            connection.execute(
                """INSERT INTO github_backfill_limit VALUES (1, ?)
                   ON CONFLICT(id) DO UPDATE SET retry_at = MAX(retry_at, excluded.retry_at)""",
                (retry_at,),
            )
        else:
            connection.execute(
                "UPDATE github_backfill SET retry_at = ?, attempts = attempts + 1 WHERE id = ?",
                (retry_at, job_id),
            )


def list_github_release_activity(source_id: str, since: str) -> list[dict[str, str | None]]:
    """读取尚未进入日摘要窗口的新 Release，优先使用已缓存的中文译文。"""
    with connect() as connection:
        rows = connection.execute(
            """
            SELECT i.id, i.dedupe_key, i.title, i.content, i.url, i.author,
                   COALESCE(i.published_at, i.fetched_at) AS occurred_at,
                   t.translated_title, t.translated_content
            FROM news_items AS i
            JOIN news_sources AS s ON s.id = i.source_id
            LEFT JOIN news_item_translations AS t ON t.item_id = i.id
            WHERE i.source_id = ? AND s.source_type = 'github'
                AND i.is_historical = 0
                AND COALESCE(i.published_at, i.fetched_at) >= ?
                AND i.dedupe_key NOT LIKE 'github-digest:%'
            ORDER BY COALESCE(i.published_at, i.fetched_at), i.fetched_at
            """,
            (source_id, since),
        ).fetchall()
    return [
        {
            "id": str(row["id"]),
            "event_key": f"release:{row['dedupe_key']}",
            "title": str(row["translated_title"] or row["title"]),
            "body": str(row["translated_content"] or row["content"]),
            "url": str(row["url"] or ""),
            "actor": str(row["author"] or "GitHub"),
            "occurred_at": str(row["occurred_at"]),
        }
        for row in rows
    ]


def list_github_activity_days(source_id: str, before_day: str) -> list[str]:
    """列出已有活动且已经结束的本地日期。"""
    with connect() as connection:
        rows = connection.execute(
            """
            SELECT DISTINCT local_day FROM github_activity_events
            WHERE source_id = ? AND local_day < ?
            ORDER BY local_day
            """,
            (source_id, before_day),
        ).fetchall()
    return [str(row["local_day"]) for row in rows]


def list_github_historical_activity_days(source_id: str, before_day: str) -> list[str]:
    """列出回溯到的近期历史动态日期，供生成无需 Agent 的基线卡片。"""
    with connect() as connection:
        rows = connection.execute(
            """
            SELECT DISTINCT local_day FROM github_activity_events
            WHERE source_id = ? AND is_historical = 1 AND local_day < ?
            ORDER BY local_day
            """,
            (source_id, before_day),
        ).fetchall()
    return [str(row["local_day"]) for row in rows]


def list_github_activity_day_events(source_id: str, local_day: str) -> list[dict[str, object]]:
    """读取某仓库某一天的全部原始动态，供 AI 汇总和详情链接展示。"""
    with connect() as connection:
        rows = connection.execute(
            """
            SELECT id, event_key, event_type, title, body, url, actor, occurred_at, local_day,
                   is_historical
            FROM github_activity_events
            WHERE source_id = ? AND local_day = ?
            ORDER BY occurred_at, event_key
            """,
            (source_id, local_day),
        ).fetchall()
    return [dict(row) for row in rows]


def _github_repository_unsummarized_events(
    connection: sqlite3.Connection, source_id: str
) -> list[dict[str, object]]:
    rows = connection.execute(
        """
        SELECT e.event_key, e.event_type, e.title, e.body, e.url, e.actor,
               e.occurred_at, e.local_day, e.is_historical,
               summarized.event_fingerprint AS summarized_fingerprint
        FROM github_activity_events AS e
        LEFT JOIN github_repository_digest_events AS summarized
            ON summarized.source_id = e.source_id AND summarized.event_key = e.event_key
        WHERE e.source_id = ?
          AND NOT EXISTS (SELECT 1 FROM news_agent_metadata m WHERE m.key='background_policy'
              AND m.value NOT IN ('all','off') AND (e.is_historical=1 OR julianday(e.occurred_at)<=julianday(m.value)))
        ORDER BY e.occurred_at, e.event_key
        """,
        (source_id,),
    ).fetchall()
    events: list[dict[str, object]] = []
    for row in rows:
        event = dict(row)
        summarized_fingerprint = event.pop("summarized_fingerprint", None)
        if summarized_fingerprint != _github_activity_event_fingerprint(event):
            events.append(event)
    return events


def list_github_repository_unsummarized_events(source_id: str) -> list[dict[str, object]]:
    """读取尚未纳入仓库累计摘要的动态或已变化动态。"""
    with connect() as connection:
        return _github_repository_unsummarized_events(connection, source_id)


def get_github_repository_digest_context(source_id: str) -> dict[str, object] | None:
    """读取仓库标识和最近一次完成的累计摘要。"""
    with connect() as connection:
        row = connection.execute(
            """
            SELECT s.title AS source_title, s.url AS source_url, i.id AS item_id,
                   i.content AS item_content,
                   (SELECT t.result_json FROM news_agent_tasks AS t
                    WHERE t.target_id = i.id AND t.status = 'completed'
                    ORDER BY t.completed_at DESC, t.rowid DESC LIMIT 1) AS result_json
            FROM news_sources AS s
            LEFT JOIN github_repository_digests AS d ON d.source_id = s.id
            LEFT JOIN news_items AS i ON i.id = d.news_item_id
            WHERE s.id = ? AND s.source_type = 'github'
            """,
            (source_id,),
        ).fetchone()
    if row is None:
        return None
    source_url = str(row["source_url"] or "")
    repository_url = source_url.split("?", 1)[0].split("#", 1)[0].rstrip("/")
    for suffix in ("/releases.atom", ".atom", ".git"):
        if repository_url.lower().endswith(suffix):
            repository_url = repository_url[:-len(suffix)].rstrip("/")
    path_parts = [part for part in repository_url.split("/") if part]
    github_index = next(
        (index for index, part in enumerate(path_parts) if part.lower() == "github.com"),
        -1,
    )
    if github_index >= 0 and len(path_parts) >= github_index + 3:
        repository_name = "/".join(path_parts[github_index + 1:github_index + 3])
        repository_url = f"https://github.com/{repository_name}"
    else:
        repository_name = str(row["source_title"] or "GitHub 仓库")
    summary: str | None = None
    highlights: list[str] = []
    result_json = row["result_json"]
    if isinstance(result_json, str):
        try:
            result = json.loads(result_json)
        except json.JSONDecodeError:
            result = None
        if isinstance(result, dict):
            summary_value = result.get("summary")
            summary = summary_value if isinstance(summary_value, str) else None
            highlight_values = result.get("highlights")
            if isinstance(highlight_values, list):
                highlights = [value for value in highlight_values if isinstance(value, str)]
    return {
        "source_title": str(row["source_title"] or "GitHub 仓库"),
        "source_url": source_url,
        "repository_name": repository_name,
        "repository_url": repository_url,
        "item_id": str(row["item_id"]) if row["item_id"] else None,
        "summary": summary,
        "highlights": highlights,
    }


def get_github_activity_digest_fingerprint(source_id: str, local_day: str) -> str | None:
    """读取已生成摘要对应的动态指纹。"""
    with connect() as connection:
        row = connection.execute(
            """
            SELECT event_fingerprint FROM github_activity_digests
            WHERE source_id = ? AND local_day = ?
            """,
            (source_id, local_day),
        ).fetchone()
    return str(row["event_fingerprint"]) if row else None


def save_github_activity_digest(
    source_id: str,
    local_day: str,
    fingerprint: str,
    entry: dict[str, str | None],
    generated_at: str,
    is_historical: bool = False,
) -> None:
    """新增或更新每日摘要资讯和对应的事件指纹。"""
    dedupe_key = f"github-digest:{local_day}"
    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        existing = connection.execute(
            "SELECT id, title, content FROM news_items WHERE source_id = ? AND dedupe_key = ?",
            (source_id, dedupe_key),
        ).fetchone()
        item_id = str(existing["id"]) if existing else str(entry["id"])
        title = str(entry["title"])
        content = str(entry["content"] or "")
        url = str(entry["url"] or "")
        published_at = str(entry.get("published_at") or generated_at)
        canonical_url = canonicalize_url(url)
        if existing:
            if existing["title"] != title or existing["content"] != content:
                connection.execute("DELETE FROM news_item_translations WHERE item_id = ?", (item_id,))
            connection.execute(
                """
                UPDATE news_items
                SET title = ?, url = ?, canonical_url = ?, content = ?, author = ?,
                    published_at = ?, fetched_at = ?, is_historical = ?
                WHERE id = ?
                """,
                (
                    title, url, canonical_url, content, entry.get("author"),
                    published_at, generated_at, int(is_historical), item_id,
                ),
            )
        else:
            connection.execute(
                """
                INSERT INTO news_items (
                    id, source_id, dedupe_key, title, url, canonical_url, content,
                    author, published_at, fetched_at, is_historical
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    item_id, source_id, dedupe_key, title, url, canonical_url, content,
                    entry.get("author"), published_at, generated_at, int(is_historical),
                ),
            )
        connection.execute(
            """
            INSERT INTO github_activity_digests (
                source_id, local_day, news_item_id, event_fingerprint, updated_at
            ) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(source_id, local_day) DO UPDATE SET
                news_item_id = excluded.news_item_id,
                event_fingerprint = excluded.event_fingerprint,
                updated_at = excluded.updated_at
            """,
            (source_id, local_day, item_id, fingerprint, generated_at),
        )


def list_github_activity_changed_days(
    source_ids: list[str], updated_since: str, before_day: str
) -> list[tuple[str, str]]:
    """返回本轮更新的日期，并补查昨天是否已有可生成日报的动态。"""
    if not source_ids:
        return []
    placeholders = ",".join("?" for _ in source_ids)
    with connect() as connection:
        rows = connection.execute(
            f"""
            SELECT DISTINCT changed.source_id, changed.local_day
            FROM github_activity_events AS changed
            WHERE source_id IN ({placeholders})
                AND local_day < ?
                AND (updated_at >= ? OR local_day = date(?, '-1 day'))
                AND EXISTS (
                    SELECT 1 FROM github_activity_events AS real_change
                    WHERE real_change.source_id = changed.source_id
                        AND real_change.local_day = changed.local_day
                        AND real_change.is_historical = 0
                )
            ORDER BY source_id, local_day
            """,
            (*source_ids, before_day, updated_since, before_day),
        ).fetchall()
    return [(str(row["source_id"]), str(row["local_day"])) for row in rows]


def enqueue_news_agent_item_tasks(source_ids: list[str]) -> int:
    """逐条检查已采集的动态，避免一次性把所有历史正文加载到内存。"""
    if not source_ids:
        return 0
    placeholders = ",".join("?" for _ in source_ids)
    queued = 0
    now = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        items = connection.execute(
            f"""
            SELECT i.id, i.source_id, i.title, i.content, i.url, i.published_at, s.source_type
            FROM news_items AS i
            JOIN news_sources AS s ON s.id = i.source_id
            WHERE i.source_id IN ({placeholders})
                AND s.source_type IN ('github', 'civitai', 'huggingface', 'steam')
                AND i.is_historical = 0
                AND i.dedupe_key NOT LIKE 'github-digest:%'
            """,
            tuple(source_ids),
        )
        for item in items:
            source_type = str(item["source_type"])
            title = str(item["title"])
            content = str(item["content"] or "")
            url = str(item["url"]) if item["url"] else None
            content_hash = news_agent_content_hash(source_type, title, content, url)
            task_key = f"item:{item['id']}:{content_hash}:{NEWS_AGENT_PIPELINE_VERSION}"
            existing = connection.execute(
                "SELECT 1 FROM news_agent_tasks WHERE task_key = ?", (task_key,)
            ).fetchone()
            if existing:
                continue
            connection.execute(
                """
                UPDATE news_agent_tasks
                SET status = 'superseded', updated_at = ?
                WHERE task_type = 'item' AND target_id = ?
                    AND status IN ('pending', 'waiting_model', 'processing', 'retry')
                """,
                (now, item["id"]),
            )
            payload = json.dumps(
                {
                    "source_type": source_type,
                    "title": title,
                    "content": content,
                    "url": url,
                    "published_at": item["published_at"],
                },
                ensure_ascii=False,
                separators=(",", ":"),
            )
            connection.execute(
                """
                INSERT INTO news_agent_tasks (
                    id, task_key, task_type, target_id, source_id, content_hash,
                    payload_json, status, created_at, updated_at
                ) VALUES (?, ?, 'item', ?, ?, ?, ?, 'pending', ?, ?)
                """,
                (
                    uuid.uuid4().hex,
                    task_key,
                    item["id"],
                    item["source_id"],
                    content_hash,
                    payload,
                    now,
                    now,
                ),
            )
            queued += 1
    return queued


def enqueue_github_activity_digest_task(
    source_id: str,
    local_day: str,
    fingerprint: str,
    task_payload: dict[str, object],
) -> str | None:
    """为变更过的 GitHub 日动态建立摘要任务并准备摘要条目。"""
    now = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    task_key = f"github-day:{source_id}:{local_day}:{fingerprint}:{NEWS_AGENT_PIPELINE_VERSION}"
    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        existing_task = connection.execute(
            "SELECT id FROM news_agent_tasks WHERE task_key = ?", (task_key,)
        ).fetchone()
        if existing_task:
            return str(existing_task["id"])
        source = connection.execute(
            "SELECT title, url FROM news_sources WHERE id = ?", (source_id,)
        ).fetchone()
        if source is None:
            return None
        dedupe_key = f"github-digest:{local_day}"
        existing_item = connection.execute(
            "SELECT id FROM news_items WHERE source_id = ? AND dedupe_key = ?",
            (source_id, dedupe_key),
        ).fetchone()
        item_id = str(existing_item["id"]) if existing_item else uuid.uuid4().hex
        title = f"{source['title']} · GitHub 动态摘要 · {local_day}"
        url = f"{str(source['url']).rstrip('/')}/activity"
        if existing_item:
            connection.execute(
                "UPDATE news_items SET title = ?, url = ?, canonical_url = ?, fetched_at = ?, is_historical = 0 WHERE id = ?",
                (title, url, canonicalize_url(url), now, item_id),
            )
        else:
            connection.execute(
                """
                INSERT INTO news_items (
                    id, source_id, dedupe_key, title, url, canonical_url, content,
                    author, published_at, fetched_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 'GitHub', ?, ?)
                """,
                (
                    item_id,
                    source_id,
                    dedupe_key,
                    title,
                    url,
                    canonicalize_url(url),
                    "Agent 正在整理这一天的项目动态。",
                    now,
                    now,
                ),
            )
        connection.execute(
            """
            INSERT INTO github_activity_digests (
                source_id, local_day, news_item_id, event_fingerprint, updated_at
            ) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(source_id, local_day) DO UPDATE SET
                news_item_id = excluded.news_item_id,
                event_fingerprint = excluded.event_fingerprint,
                updated_at = excluded.updated_at
            """,
            (source_id, local_day, item_id, fingerprint, now),
        )
        connection.execute(
            """
            UPDATE news_agent_tasks
            SET status = 'superseded', updated_at = ?
            WHERE task_type = 'github_day' AND target_id = ?
                AND status IN ('pending', 'waiting_model', 'processing', 'retry')
            """,
            (now, item_id),
        )
        connection.execute(
            """
            INSERT INTO news_agent_tasks (
                id, task_key, task_type, target_id, source_id, content_hash,
                payload_json, status, created_at, updated_at
            ) VALUES (?, ?, 'github_day', ?, ?, ?, ?, 'pending', ?, ?)
            """,
            (
                uuid.uuid4().hex,
                task_key,
                item_id,
                source_id,
                fingerprint,
                json.dumps(task_payload, ensure_ascii=False, separators=(",", ":")),
                now,
                now,
            ),
        )
    return item_id


def enqueue_github_repository_digest_task(
    source_id: str,
    fingerprint: str,
    task_payload: dict[str, object],
) -> str | None:
    """为新增或变更的仓库动态建立唯一的累计摘要卡片与任务。"""
    now = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    task_key = f"github-repository:{source_id}:{fingerprint}:{NEWS_AGENT_PIPELINE_VERSION}"
    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        events = _github_repository_unsummarized_events(connection, source_id)
        if not events or github_repository_events_fingerprint(events) != fingerprint:
            return None
        source = connection.execute(
            "SELECT title, url FROM news_sources WHERE id = ? AND source_type = 'github'",
            (source_id,),
        ).fetchone()
        if source is None:
            return None
        existing_task = connection.execute(
            "SELECT id, status FROM news_agent_tasks WHERE task_key = ?", (task_key,)
        ).fetchone()
        digest = connection.execute(
            """
            SELECT d.news_item_id FROM github_repository_digests AS d
            WHERE d.source_id = ?
            """,
            (source_id,),
        ).fetchone()
        item_id = str(digest["news_item_id"]) if digest else uuid.uuid4().hex
        repository_name = str(task_payload.get("repository_name") or source["title"])
        repository_url = str(task_payload.get("repository_url") or source["url"] or "")
        latest_event = connection.execute(
            """
            SELECT occurred_at FROM github_activity_events
            WHERE source_id = ? ORDER BY occurred_at DESC, event_key DESC LIMIT 1
            """,
            (source_id,),
        ).fetchone()
        latest_event_at = str(latest_event["occurred_at"]) if latest_event else now
        has_nonhistorical_event = connection.execute(
            """
            SELECT 1 FROM github_activity_events
            WHERE source_id = ? AND is_historical = 0 LIMIT 1
            """,
            (source_id,),
        ).fetchone() is not None
        title = f"{repository_name} · 仓库动态"
        url = repository_url.rstrip("/") + "/activity"
        if digest:
            # 同一仓库复用一张卡片。只有出现更新的动态时才重置，重试或补历史不打断续读。
            connection.execute(
                """
                UPDATE news_items SET is_read = 0, reading_progress = 0, last_read_at = NULL
                WHERE id = ? AND julianday(published_at) < julianday(?)
                """,
                (item_id, latest_event_at),
            )
            connection.execute(
                """
                UPDATE news_items
                SET title = ?, url = ?, canonical_url = ?, published_at = ?, fetched_at = ?,
                    is_historical = ?
                WHERE id = ?
                """,
                (
                    title, url, canonicalize_url(url), latest_event_at,
                    now, int(not has_nonhistorical_event), item_id,
                ),
            )
            connection.execute(
                "UPDATE github_repository_digests SET updated_at = ? WHERE source_id = ?",
                (now, source_id),
            )
        else:
            connection.execute(
                """
                INSERT INTO news_items (
                    id, source_id, dedupe_key, title, url, canonical_url, content,
                    author, published_at, fetched_at, is_historical
                ) VALUES (?, ?, 'github-digest:repository', ?, ?, ?, ?, 'GitHub', ?, ?, ?)
                """,
                (
                    item_id, source_id, title, url, canonicalize_url(url),
                    "仓库动态已收录，可查看原始记录。", latest_event_at, now,
                    int(not has_nonhistorical_event),
                ),
            )
            connection.execute(
                """
                INSERT INTO github_repository_digests (source_id, news_item_id, updated_at)
                VALUES (?, ?, ?)
                """,
                (source_id, item_id, now),
            )

        if existing_task:
            status = str(existing_task["status"])
            if status == "failed":
                return None
            elif status in {"pending", "waiting_model", "processing", "retry"}:
                return item_id
            elif status in {"completed", "superseded"}:
                # 正常完成会原子记录事件快照；若旧任务键已终结但事件仍未摘要，用新键恢复。
                task_key = f"{task_key}:recovery:{uuid.uuid4().hex}"

        connection.execute(
            """
            UPDATE news_agent_tasks
            SET status = 'superseded', updated_at = ?
            WHERE task_type = 'github_repository' AND target_id = ?
                AND status IN ('pending', 'waiting_model', 'processing', 'retry')
            """,
            (now, item_id),
        )
        connection.execute(
            """
            INSERT INTO news_agent_tasks (
                id, task_key, task_type, target_id, source_id, content_hash,
                payload_json, status, created_at, updated_at
            ) VALUES (?, ?, 'github_repository', ?, ?, ?, ?, 'pending', ?, ?)
            """,
            (
                uuid.uuid4().hex,
                task_key,
                item_id,
                source_id,
                fingerprint,
                json.dumps(task_payload, ensure_ascii=False, separators=(",", ":")),
                now,
                now,
            ),
        )
    return item_id


def recover_news_agent_tasks(now: str) -> None:
    """将进程退出时遗留的处理中任务恢复为可重试状态。"""
    with connect() as connection:
        connection.execute(
            """
            UPDATE news_agent_tasks
            SET status = 'retry', next_attempt_at = ?, updated_at = ?,
                last_error = 'Agent 重启后恢复未完成任务'
            WHERE status = 'processing'
            """,
            (now, now),
        )


def mark_news_agent_tasks_waiting_model(now: str, task_type: str | None = None) -> int:
    """模型尚未配置时，将可执行任务标为等待模型。"""
    task_type_filter = "AND task_type = ?" if task_type else ""
    params: tuple[object, ...] = (now, task_type) if task_type else (now,)
    with connect() as connection:
        cursor = connection.execute(
            f"""
            UPDATE news_agent_tasks
            SET status = 'waiting_model', updated_at = ?
            WHERE status IN ('pending', 'retry')
                {task_type_filter}
            """,
            params,
        )
    return int(cursor.rowcount)


def requeue_failed_news_agent_task(task_key: str, now: str) -> bool:
    """用户或定时采集再次检查来源时，允许重新尝试已耗尽重试次数的同一内容。"""
    with connect() as connection:
        cursor = connection.execute(
            """
            UPDATE news_agent_tasks
            SET status = 'pending', attempt_count = 0, next_attempt_at = NULL,
                last_error = NULL, result_json = NULL, created_at = ?, updated_at = ?
            WHERE task_key = ? AND status = 'failed'
            """,
            (now, now, task_key),
        )
    return cursor.rowcount > 0


def requeue_failed_news_agent_tasks(source_ids: list[str], now: str) -> int:
    """再次采集来源时重置其耗尽重试的任务。"""
    if not source_ids:
        return 0
    placeholders = ",".join("?" for _ in source_ids)
    with connect() as connection:
        cursor = connection.execute(
            f"""
            UPDATE news_agent_tasks
            SET status = 'pending', attempt_count = 0, next_attempt_at = NULL,
                last_error = NULL, result_json = NULL, created_at = ?, updated_at = ?
            WHERE source_id IN ({placeholders}) AND status = 'failed'
                AND task_type <> 'github_day'
            """,
            (now, now, *source_ids),
        )
    return int(cursor.rowcount)


def background_policy() -> str:
    with connect() as conn:
        row = conn.execute("SELECT value FROM news_agent_metadata WHERE key='background_policy'").fetchone()
        return row[0] if row else "off"


def sync_model_policy(ready: bool) -> None:
    """只在模型就绪状态变化时切换，保留暂停、积压授权和已有起算时间。"""
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        values = dict(conn.execute(
            "SELECT key,value FROM news_agent_metadata WHERE key IN ('background_policy','models_ready')"
        ))
        current = values.get("background_policy")
        previous = values.get("models_ready")
        flag = "1" if ready else "0"
        if previous == flag:
            return
        if ready and (current is None or (previous == "0" and current == "off")):
            conn.execute("INSERT OR REPLACE INTO news_agent_metadata VALUES ('background_policy',?)",
                         (datetime.now(timezone.utc).isoformat(timespec="milliseconds"),))
        elif not ready and previous == "1":
            conn.execute("INSERT OR REPLACE INTO news_agent_metadata VALUES ('background_policy','off')")
        conn.execute("INSERT OR REPLACE INTO news_agent_metadata VALUES ('models_ready',?)", (flag,))


def set_background_policy(mode: str) -> None:
    if mode == "new" and background_policy() not in {"off", "all"}:
        return  # 重复保存时保留原有起算时间。
    value = datetime.now(timezone.utc).isoformat(timespec="milliseconds") if mode == "new" else mode
    with connect() as conn:
        conn.execute("INSERT OR REPLACE INTO news_agent_metadata VALUES ('background_policy',?)", (value,))


def background_status() -> dict:
    value = background_policy()
    with connect() as conn:
        count = conn.execute("""SELECT count(*) FROM news_agent_tasks
            WHERE status IN ('pending','retry','waiting_model')""").fetchone()[0]
    return {"mode": value if value in {"off", "all"} else "new", "queued": count}


def claim_news_agent_task(
    now: str, task_types: list[str] | None = None
) -> dict[str, object] | None:
    """以单事务领取一个到期任务，避免并发 worker 重复处理。"""
    task_type_filter = ""
    params: tuple[object, ...] = (now,)
    if task_types:
        placeholders = ",".join("?" for _ in task_types)
        task_type_filter = f"AND task_type IN ({placeholders})"
        params = (now, *task_types)
    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        row = connection.execute(
            f"""
            SELECT * FROM news_agent_tasks AS t
            WHERE status IN ('pending', 'waiting_model', 'retry')
                AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
                {task_type_filter}
                AND {_AGENT_ALLOWED_SQL}
            ORDER BY created_at, id LIMIT 1
            """,
            params,
        ).fetchone()
        if row is None:
            return None
        connection.execute(
            """
            UPDATE news_agent_tasks
            SET status = 'processing', attempt_count = attempt_count + 1,
                updated_at = ?, last_error = NULL
            WHERE id = ?
            """,
            (now, row["id"]),
        )
        task = dict(row)
        task["status"] = "processing"
        task["attempt_count"] = int(row["attempt_count"]) + 1
    return task


def update_news_agent_task_payload(task_id: str, payload: dict[str, object], now: str) -> None:
    """保存一次已读取的公开详情片段，重试时复用并遵守每轮读取上限。"""
    serialized = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    with connect() as connection:
        connection.execute(
            """UPDATE news_agent_tasks SET payload_json=?,updated_at=?
               WHERE id=? AND status='processing'""",
            (serialized, now, task_id),
        )


def fail_news_agent_task(
    task_id: str, error: str, now: str, next_attempt_at: str | None, max_attempts: int = 3
) -> str:
    """记录失败并按重试上限安排退避，返回最终任务状态。"""
    with connect() as connection:
        row = connection.execute(
            "SELECT attempt_count FROM news_agent_tasks WHERE id = ?", (task_id,)
        ).fetchone()
        if row is None:
            return "missing"
        status = "failed" if int(row["attempt_count"]) >= max_attempts else "retry"
        connection.execute(
            """
            UPDATE news_agent_tasks
            SET status = ?, next_attempt_at = ?, last_error = ?, updated_at = ?
            WHERE id = ? AND status = 'processing'
            """,
            (status, next_attempt_at if status == "retry" else None, error[:1000], now, task_id),
        )
    return status


def mark_news_agent_task_superseded(task_id: str, now: str) -> None:
    """将已不再对应当前内容的任务移出队列。"""
    with connect() as connection:
        connection.execute(
            """
            UPDATE news_agent_tasks SET status = 'superseded', updated_at = ?
            WHERE id = ? AND status = 'processing'
            """,
            (now, task_id),
        )


def complete_news_agent_task(task_id: str, result: dict[str, object], model: str, now: str) -> bool:
    """原子保存 Agent 结果；内容已变化的旧任务会被标记为过期。"""
    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        task = connection.execute(
            "SELECT * FROM news_agent_tasks WHERE id = ?", (task_id,)
        ).fetchone()
        if task is None or str(task["status"]) != "processing":
            return False
        if str(task["task_type"]) == "item":
            item = connection.execute(
                """
                SELECT i.id, i.title, i.content, i.url, s.source_type
                FROM news_items AS i JOIN news_sources AS s ON s.id = i.source_id
                WHERE i.id = ?
                """,
                (task["target_id"],),
            ).fetchone()
            current_hash = news_agent_content_hash(
                str(item["source_type"]),
                str(item["title"]),
                str(item["content"] or ""),
                str(item["url"]) if item["url"] else None,
            ) if item else None
            if current_hash != str(task["content_hash"]):
                connection.execute(
                    "UPDATE news_agent_tasks SET status = 'superseded', updated_at = ? WHERE id = ?",
                    (now, task_id),
                )
                return False
            translated_title = str(result["translated_title"])
            translated_content = str(result["translated_content"])
            connection.execute(
                """
                INSERT INTO news_item_translations (
                    item_id, translated_title, translated_content, model, translated_at
                ) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(item_id) DO UPDATE SET
                    translated_title = excluded.translated_title,
                    translated_content = excluded.translated_content,
                    model = excluded.model,
                    translated_at = excluded.translated_at
                """,
                (task["target_id"], translated_title, translated_content, model, now),
            )
        elif str(task["task_type"]) == "github_repository":
            events = _github_repository_unsummarized_events(connection, str(task["source_id"]))
            current_fingerprint = github_repository_events_fingerprint(events)
            if not events or current_fingerprint != str(task["content_hash"]):
                connection.execute(
                    "UPDATE news_agent_tasks SET status = 'superseded', updated_at = ? WHERE id = ?",
                    (now, task_id),
                )
                return False
            summary = str(result["summary"])
            connection.execute(
                "UPDATE news_items SET content = ?, fetched_at = ? WHERE id = ?",
                (summary, now, task["target_id"]),
            )
            connection.execute(
                "UPDATE github_repository_digests SET updated_at = ? WHERE source_id = ?",
                (now, task["source_id"]),
            )
            connection.executemany(
                """
                INSERT INTO github_repository_digest_events (
                    source_id, event_key, event_fingerprint, summarized_at
                ) VALUES (?, ?, ?, ?)
                ON CONFLICT(source_id, event_key) DO UPDATE SET
                    event_fingerprint = excluded.event_fingerprint,
                    summarized_at = excluded.summarized_at
                """,
                [
                    (
                        task["source_id"],
                        event["event_key"],
                        _github_activity_event_fingerprint(event),
                        now,
                    )
                    for event in events
                ],
            )
        elif str(task["task_type"]) == "monitor_evaluate":
            from services.news import monitors

            monitors.resolve_agent_result(connection, task, result, model, now)
        else:
            digest = connection.execute(
                """
                SELECT event_fingerprint FROM github_activity_digests
                WHERE news_item_id = ?
                """,
                (task["target_id"],),
            ).fetchone()
            if digest is None or str(digest["event_fingerprint"]) != str(task["content_hash"]):
                connection.execute(
                    "UPDATE news_agent_tasks SET status = 'superseded', updated_at = ? WHERE id = ?",
                    (now, task_id),
                )
                return False
            summary = str(result["summary"])
            connection.execute(
                "UPDATE news_items SET content = ?, fetched_at = ? WHERE id = ?",
                (summary, now, task["target_id"]),
            )
        connection.execute(
            """
            UPDATE news_agent_tasks
            SET status = 'completed', result_json = ?, updated_at = ?, completed_at = ?
            WHERE id = ? AND status = 'processing'
            """,
            (json.dumps(result, ensure_ascii=False, separators=(",", ":")), now, now, task_id),
        )
    return True


def list_github_activity_events(
    source_id: str,
    local_day: str,
    limit: int,
    offset: int,
) -> tuple[list[dict[str, object]], int]:
    """分页列出摘要所覆盖的 GitHub 原始动态。"""
    with connect() as connection:
        total = int(
            connection.execute(
                "SELECT COUNT(*) FROM github_activity_events WHERE source_id = ? AND local_day = ?",
                (source_id, local_day),
            ).fetchone()[0]
        )
        rows = connection.execute(
            """
            SELECT event_key, event_type, title, body, url, actor, occurred_at
            FROM github_activity_events
            WHERE source_id = ? AND local_day = ?
            ORDER BY occurred_at DESC, event_key DESC
            LIMIT ? OFFSET ?
            """,
            (source_id, local_day, limit, offset),
        ).fetchall()
    return [dict(row) for row in rows], total


def list_github_repository_activity_events(
    source_id: str,
    limit: int,
    offset: int,
) -> tuple[list[dict[str, object]], int]:
    """按时间倒序分页列出仓库累计卡片对应的全部原始动态。"""
    with connect() as connection:
        total = int(
            connection.execute(
                "SELECT COUNT(*) FROM github_activity_events WHERE source_id = ?",
                (source_id,),
            ).fetchone()[0]
        )
        rows = connection.execute(
            """
            SELECT event_key, event_type, title, body, url, actor, occurred_at
            FROM github_activity_events
            WHERE source_id = ?
            ORDER BY occurred_at DESC, event_key DESC
            LIMIT ? OFFSET ?
            """,
            (source_id, limit, offset),
        ).fetchall()
    return [dict(row) for row in rows], total


def save_civitai_subscription(
    source_id: str,
    model_id: int,
    subscribed_at: str,
    last_seen_published_at: str | None,
    last_seen_version_id: int | None,
) -> None:
    """保存订阅起点和最新已处理版本，避免首次订阅回灌旧版本。"""
    with connect() as connection:
        connection.execute(
            """
            INSERT INTO civitai_subscriptions (
                source_id, model_id, subscribed_at, last_seen_published_at, last_seen_version_id
            ) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(source_id) DO UPDATE SET
                model_id = excluded.model_id,
                subscribed_at = excluded.subscribed_at,
                last_seen_published_at = excluded.last_seen_published_at,
                last_seen_version_id = excluded.last_seen_version_id
            """,
            (source_id, model_id, subscribed_at, last_seen_published_at, last_seen_version_id),
        )


def create_source(
    source_id: str,
    url: str,
    title: str,
    created_at: str,
    source_type: str = "rss",
) -> None:
    """保存一个新订阅源。"""
    with connect() as connection:
        connection.execute(
            "INSERT INTO news_sources (id, url, title, created_at, source_type) VALUES (?, ?, ?, ?, ?)",
            (source_id, url, title, created_at, source_type),
        )


def delete_source_subscription(source_id: str) -> None:
    """从订阅列表移除来源并停止采集，保留来源记录和历史文章。"""
    with connect() as connection:
        connection.execute(
            "UPDATE news_sources SET is_active = 0, is_deleted = 1, retry_after_minutes = 0 WHERE id = ?",
            (source_id,),
        )


def restore_source_subscription(source_id: str) -> None:
    """重新订阅已移除的来源，并沿用原有历史记录。"""
    with connect() as connection:
        connection.execute(
            "UPDATE news_sources SET is_active = 1, is_deleted = 0 WHERE id = ?",
            (source_id,),
        )


def set_source_feed_url(source_id: str, feed_url: str) -> None:
    """缓存自动发现或重定向后的 RSS/Atom 地址。"""
    with connect() as connection:
        connection.execute(
            "UPDATE news_sources SET feed_url = ? WHERE id = ?",
            (feed_url, source_id),
        )


def set_source_icon(source_id: str, icon_url: str, icon_asset: str) -> None:
    """保存来源图标地址及其本地缓存文件名。"""
    with connect() as connection:
        connection.execute(
            "UPDATE news_sources SET icon_url = ?, icon_asset = ? WHERE id = ?",
            (icon_url, icon_asset, source_id),
        )


def list_sources() -> list[dict[str, object]]:
    """列出当前订阅源；已移除来源仍留在本地供历史资讯引用。"""
    with connect() as connection:
        rows = connection.execute(
            f"""
            SELECT s.*, COUNT(CASE WHEN {_visible_item_predicate()} THEN i.id END) AS item_count
            FROM news_sources AS s
            LEFT JOIN news_items AS i ON i.source_id = s.id
            WHERE s.is_deleted = 0
            GROUP BY s.id
            ORDER BY s.is_active DESC, s.created_at DESC
            """
        ).fetchall()
    return [dict(row) for row in rows]


def count_items() -> int:
    """统计全部来源的历史资讯，保留已移除订阅的文章，排除当前和已停止的网页监控。"""
    with connect() as connection:
        row = connection.execute(
            f"""SELECT COUNT(*) FROM news_items AS i
                JOIN news_sources AS s ON s.id = i.source_id
                WHERE s.source_type <> 'web_monitor' AND {_visible_item_predicate()}"""
        ).fetchone()
    return int(row[0]) if row else 0


def update_source_schedule(ids: list[str], paused: bool | None, minutes: int | None) -> int:
    """整批校验再保存。零分钟表示恢复平台默认频率。"""
    unique = list(dict.fromkeys(ids))
    placeholders = ",".join("?" for _ in unique)
    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        count = connection.execute(f"""
            UPDATE news_sources
            SET refresh_paused = COALESCE(?, refresh_paused), refresh_minutes = COALESCE(?, refresh_minutes),
                retry_after_minutes = CASE WHEN ? THEN 0 ELSE retry_after_minutes END
            WHERE id IN ({placeholders}) AND is_deleted = 0 AND is_active = 1 AND source_type <> 'web_monitor'
        """, (paused, minutes, paused, *unique)).rowcount
        if count != len(unique):
            raise ValueError("选择中有不可用的订阅源，请刷新列表后重试。")
    return count


def list_due_source_ids(cutoff: str, daily_cutoff: str | None = None, now: str | None = None) -> list[str]:
    """重试和正常刷新从最近一次检查起算，取较早者。关闭期间错过的检查只执行一次。"""
    with connect() as connection:
        rows = connection.execute("""
            SELECT id FROM news_sources
            WHERE is_active = 1 AND is_deleted = 0 AND source_type <> 'web_monitor' AND refresh_paused = 0
              AND (last_checked_at IS NULL OR (
                    retry_after_minutes > 0 AND
                    CAST(strftime('%s', last_checked_at) AS INTEGER) + retry_after_minutes * 60
                      <= CAST(strftime('%s', :now) AS INTEGER)
                ) OR CASE
                WHEN refresh_minutes > 0 THEN
                    CAST(strftime('%s', last_checked_at) AS INTEGER) + refresh_minutes * 60
                      <= CAST(strftime('%s', :now) AS INTEGER)
                WHEN source_type IN ('github', 'civitai', 'huggingface', 'steam') THEN last_checked_at <= :daily
                ELSE last_checked_at <= :regular
              END)
            ORDER BY created_at
        """, {"now": now or "now", "daily": daily_cutoff or cutoff, "regular": cutoff}).fetchall()
    return [str(row["id"]) for row in rows]


def complete_fetch(
    source_id: str,
    title: str | None,
    etag: str | None,
    last_modified: str | None,
    timestamp: str,
    entries: list[dict[str, str | None]],
    civitai_watermark: tuple[str | None, int | None] | None = None,
    historical_dedupe_keys: set[str] | None = None,
    civitai_history_loaded: bool = False,
    github_history_loaded: bool = False,
    awaiting_activity: bool = False,
) -> int:
    """写入成功抓取的条目和 HTTP 缓存信息，返回新增条目数。"""
    inserted = 0
    historical_keys = historical_dedupe_keys or set()
    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        connection.execute(
            """
            UPDATE news_sources
            SET title = COALESCE(NULLIF(?, ''), title),
                etag = ?, last_modified = ?, last_checked_at = ?,
                retry_after_minutes = CASE WHEN ? THEN retry_after_minutes ELSE 0 END,
                last_success_at = CASE WHEN ? THEN last_success_at ELSE ? END,
                last_error = CASE WHEN ? THEN last_error ELSE NULL END
            WHERE id = ?
            """,
            (title, etag, last_modified, timestamp, awaiting_activity, awaiting_activity, timestamp,
             awaiting_activity, source_id),
        )
        for entry in entries:
            existing = connection.execute(
                "SELECT id, title, content FROM news_items WHERE source_id = ? AND dedupe_key = ?",
                (source_id, entry["dedupe_key"]),
            ).fetchone()
            values = (
                entry["title"],
                entry["url"],
                canonicalize_url(entry["url"]),
                entry["content"] or "",
                entry.get("image_url"),
                entry.get("image_asset"),
                entry["author"],
                entry["published_at"],
                timestamp,
            )
            if existing:
                if existing["title"] != values[0] or existing["content"] != values[3]:
                    connection.execute(
                        "DELETE FROM news_item_translations WHERE item_id = ?",
                        (existing["id"],),
                    )
                connection.execute(
                    """
                    UPDATE news_items
                    SET title = ?, url = ?, canonical_url = ?, content = ?, author = ?,
                        first_seen_at = COALESCE(first_seen_at, NULLIF(published_at, ''), fetched_at),
                        published_at = ?, fetched_at = ?,
                        image_url = COALESCE(?, image_url),
                        image_asset = CASE
                            WHEN ? IS NULL THEN image_asset
                            WHEN ? = image_url THEN COALESCE(?, image_asset)
                            ELSE ?
                        END
                    WHERE source_id = ? AND dedupe_key = ?
                    """,
                    (
                        values[0], values[1], values[2], values[3], values[6], values[7], values[8],
                        values[4], values[4], values[5], values[5], values[5],
                        source_id, entry["dedupe_key"],
                    ),
                )
            else:
                connection.execute(
                    """
                    INSERT INTO news_items (
                        id, source_id, dedupe_key, title, url, canonical_url, content, author,
                        published_at, fetched_at, first_seen_at, image_url, image_asset, is_historical
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        entry["id"],
                        source_id,
                        entry["dedupe_key"],
                        values[0], values[1], values[2], values[3], values[6], values[7], values[8],
                        timestamp, values[4], values[5], int(entry["dedupe_key"] in historical_keys),
                    ),
                )
                if entry["dedupe_key"] not in historical_keys:
                    inserted += 1
        if civitai_watermark is not None:
            connection.execute(
                """
                UPDATE civitai_subscriptions
                SET last_seen_published_at = ?, last_seen_version_id = ?
                WHERE source_id = ?
                """,
                (civitai_watermark[0], civitai_watermark[1], source_id),
            )
        if civitai_history_loaded:
            connection.execute(
                "UPDATE civitai_subscriptions SET history_loaded = 1 WHERE source_id = ?",
                (source_id,),
            )
        if github_history_loaded:
            connection.execute(
                "UPDATE news_sources SET initial_history_loaded = 1 WHERE id = ?",
                (source_id,),
            )
        tracking_rules.after_fetch(connection, source_id, timestamp)
    return inserted


def list_pending_github_translations(source_id: str, limit: int = 10) -> list[dict[str, str]]:
    """读取新发布的 Release，以及订阅时最新的一条历史 Release。"""
    with connect() as connection:
        rows = connection.execute(
            """
            SELECT i.id, i.title, i.content
            FROM news_items AS i
            JOIN news_sources AS s ON s.id = i.source_id
            LEFT JOIN news_item_translations AS t ON t.item_id = i.id
            WHERE i.source_id = ? AND s.source_type = 'github' AND t.item_id IS NULL
                AND i.dedupe_key NOT LIKE 'github-digest:%'
                AND (
                    COALESCE(i.published_at, i.fetched_at) >= s.created_at
                    OR i.id = (
                        SELECT latest.id FROM news_items AS latest
                        WHERE latest.source_id = s.id
                        ORDER BY COALESCE(latest.published_at, latest.fetched_at) DESC,
                            latest.fetched_at DESC
                        LIMIT 1
                    )
                )
            ORDER BY COALESCE(i.published_at, i.fetched_at) DESC, i.fetched_at DESC, i.id
            LIMIT ?
            """,
            (source_id, limit),
        ).fetchall()
    return [
        {"id": str(row["id"]), "title": str(row["title"]), "content": str(row["content"])}
        for row in rows
    ]


def save_item_translation(
    item_id: str,
    translated_title: str,
    translated_content: str,
    model: str,
    translated_at: str,
) -> None:
    """缓存条目的模型译文，保留资讯表中的原文。"""
    with connect() as connection:
        connection.execute(
            """
            INSERT INTO news_item_translations (
                item_id, translated_title, translated_content, model, translated_at
            ) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(item_id) DO UPDATE SET
                translated_title = excluded.translated_title,
                translated_content = excluded.translated_content,
                model = excluded.model,
                translated_at = excluded.translated_at
            """,
            (item_id, translated_title, translated_content, model, translated_at),
        )


def complete_unchanged(
    source_id: str,
    etag: str | None,
    last_modified: str | None,
    timestamp: str,
    awaiting_activity: bool = False,
) -> None:
    """记录检查结果，仓库动态未完成时先保留上次成功时间和错误。"""
    with connect() as connection:
        connection.execute(
            """
            UPDATE news_sources
            SET etag = COALESCE(?, etag),
                last_modified = COALESCE(?, last_modified),
                last_checked_at = ?,
                retry_after_minutes = CASE WHEN ? THEN retry_after_minutes ELSE 0 END,
                last_success_at = CASE WHEN ? THEN last_success_at ELSE ? END,
                last_error = CASE WHEN ? THEN last_error ELSE NULL END
            WHERE id = ?
            """,
            (etag, last_modified, timestamp, awaiting_activity, awaiting_activity, timestamp,
             awaiting_activity, source_id),
        )


def set_steam_forum_title(source_id: str, title: str) -> None:
    with connect() as connection:
        connection.execute("UPDATE news_sources SET title = ? WHERE id = ? AND source_type = 'steam_forum'",
                           (title[:180], source_id))


def record_failure(source_id: str, timestamp: str, message: str, *, transient: bool = False) -> None:
    """动态追踪遇到临时断连时逐次延长等待，第三次重试仍失败就恢复正常周期。"""
    with connect() as connection:
        connection.execute(
            """
            UPDATE news_sources SET last_checked_at = ?, last_error = ?,
                retry_after_minutes = CASE
                    WHEN ? AND is_active = 1 AND is_deleted = 0 AND refresh_paused = 0
                         AND source_type IN ('github', 'civitai', 'huggingface', 'steam')
                    THEN CASE retry_after_minutes WHEN 0 THEN 5 WHEN 5 THEN 30 WHEN 30 THEN 120 ELSE 0 END
                    ELSE 0 END
            WHERE id = ?
            """,
            (timestamp, message[:1000], transient, source_id),
        )


# 只取最后一次明确操作。撤销保留事件历史，列表中返回空反馈。
_ITEM_FEEDBACK_SQL = """(
    SELECT NULLIF(f.event_type, 'clear_feedback') FROM interest_events AS f
    WHERE f.news_item_id = i.id AND f.event_type IN ('like', 'not_interested', 'clear_feedback')
    ORDER BY f.occurred_at DESC, f.created_at DESC, f.rowid DESC LIMIT 1
)"""


def daily_report_items(ids: list[str]) -> dict[str, dict[str, object]]:
    """仅回读入选条目的反馈和监控内容，删除监控资讯时不留下副本。"""
    if not ids:
        return {}
    with connect() as conn:
        rows = conn.execute(f"""
            SELECT i.id, i.title, i.url, s.title AS source_title, s.source_type,
                   CASE WHEN s.source_type='web_monitor' THEN i.content END AS content,
                   {_ITEM_FEEDBACK_SQL} AS user_feedback
            FROM news_items i JOIN news_sources s ON i.source_id=s.id
            WHERE i.id IN ({','.join('?' for _ in ids)})
        """, ids)
        return {row["id"]: dict(row) for row in rows}


def daily_candidates(day: str) -> list[dict[str, object]]:
    """按本地收录日取新资讯。仓库累计卡仅使用所选日期内的真实事件。"""
    # 普通刷新会覆盖 fetched_at。旧版没有首次收录时间，优先采用发布时间。
    seen = "COALESCE(i.first_seen_at, NULLIF(i.published_at, ''), i.fetched_at)"
    with connect() as connection:
        rows = connection.execute(
            f"""
            SELECT i.id, i.source_id, i.title, i.dedupe_key, i.url, i.content, i.author,
                   i.published_at, {seen} AS fetched_at, s.source_type, s.title AS source_title,
                   t.translated_title, t.translated_content, {_ITEM_FEEDBACK_SQL} AS user_feedback,
                   (SELECT a.result_json FROM news_agent_tasks a
                    WHERE a.task_type='item' AND a.target_id=i.id AND a.status='completed'
                    ORDER BY a.completed_at DESC, a.rowid DESC LIMIT 1) AS agent_result_json
            FROM news_items i JOIN news_sources s ON s.id=i.source_id
            LEFT JOIN news_item_translations t ON t.item_id=i.id
            WHERE s.is_active=1 AND s.is_deleted=0 AND i.is_historical=0
              AND i.dedupe_key NOT LIKE 'github-digest:%'
              AND date({seen}, 'localtime')=?
            ORDER BY fetched_at DESC, i.id
            """, (day,),
        ).fetchall()
        events = connection.execute(
            f"""
            SELECT i.id, i.source_id, i.title, i.dedupe_key, i.url, s.source_type,
                   s.title AS source_title, {_ITEM_FEEDBACK_SQL} AS user_feedback,
                   e.title AS event_title, e.occurred_at AS fetched_at
            FROM github_activity_events e JOIN news_sources s ON s.id=e.source_id
            JOIN news_items i ON i.source_id=s.id AND i.dedupe_key='github-digest:repository'
            WHERE e.local_day=? AND e.is_historical=0 AND s.is_active=1 AND s.is_deleted=0
            ORDER BY e.occurred_at DESC, e.id
            """, (day,),
        ).fetchall()
    items = _add_agent_results(rows)
    projects: dict[str, dict[str, object]] = {}
    titles: dict[str, list[str]] = {}
    for event in events:
        key = event["id"]
        projects.setdefault(key, dict(event))
        lines = titles.setdefault(key, [])
        if len(lines) < 4 and event["event_title"] not in lines:
            lines.append(event["event_title"])
    for key, project in projects.items():
        items.append({**project, "content": " · ".join(titles[key])})
    from .personalization import apply_preferences
    items = apply_preferences(items, [p for p in interest_preferences() if p["action"] == "block"])
    return sorted((item for item in items if item["user_feedback"] != "not_interested"),
                  key=lambda item: str(item["fetched_at"]), reverse=True)


@dataclass(frozen=True)
class ItemFilter:
    """阅读器搜索只查本地条目和已有译文，日期采用阅读器显示的本地日期。"""

    query: str = ""
    date_from: date | None = None
    date_to: date | None = None

    def sql(self) -> tuple[str, list[object]]:
        clauses: list[str] = []
        params: list[object] = []
        day = "date(COALESCE(NULLIF(i.published_at, ''), i.fetched_at), 'localtime')"
        if self.date_from:
            clauses.append(f"{day} >= ?")
            params.append(self.date_from.isoformat())
        if self.date_to:
            clauses.append(f"{day} <= ?")
            params.append(self.date_to.isoformat())
        for term in dict.fromkeys(self.query.split()):
            # 允许不同词命中不同字段，保留用户输入的百分号和下划线。
            escaped = term.replace("^", "^^").replace("%", "^%").replace("_", "^_")
            clauses.append("""(
                i.title LIKE ? ESCAPE '^' OR s.title LIKE ? ESCAPE '^' OR i.author LIKE ? ESCAPE '^'
                OR i.content LIKE ? ESCAPE '^' OR EXISTS (
                    SELECT 1 FROM news_item_translations tx WHERE tx.item_id = i.id
                    AND (tx.translated_title LIKE ? ESCAPE '^' OR tx.translated_content LIKE ? ESCAPE '^')
                )
            )""")
            params.extend([f"%{escaped}%"] * 6)
        return "".join(f" AND {clause}" for clause in clauses), params


@dataclass
class _ItemScope:
    where: str
    params: list[object]
    needs_text: bool


def _item_scope(
    connection: sqlite3.Connection,
    source_id: str | None,
    source_types: list[str] | None,
    monitor_scope: str | None,
    *,
    recommendation_fallback: bool = False,
    include_monitors: bool = False,
    filters: ItemFilter = ItemFilter(),
) -> _ItemScope:
    """列表、未读计数和批量标记共用可见范围。普通资讯默认不含网页监控。"""
    conditions: list[str] = [_visible_item_predicate()]
    if recommendation_fallback:
        conditions.append(f"{_ITEM_FEEDBACK_SQL} IS NOT 'not_interested'")
    params: list[object] = []
    if monitor_scope in ("current", "stopped"):
        conditions.append("s.source_type = 'web_monitor' AND s.is_deleted = ?")
        params.append(int(monitor_scope == "stopped"))
    elif not include_monitors and not source_id and not source_types:
        conditions.append("s.source_type <> 'web_monitor'")
    if source_id:
        conditions.append("i.source_id = ?")
        params.append(source_id)
    if source_types:
        placeholders = ", ".join("?" for _ in source_types)
        conditions.append(f"s.source_type IN ({placeholders})")
        params.extend(source_types)
    blocks = connection.execute("SELECT kind,value,action FROM interest_preferences WHERE action='block'").fetchall()
    # 只屏蔽来源时可在索引内判断，避免逐条从数据库读取正文。
    if any(row["kind"] == "source" for row in blocks):
        conditions.append("""i.source_id NOT IN (
            SELECT value FROM interest_preferences WHERE kind='source' AND action='block'
        )""")
    content_blocks = [dict(row) for row in blocks if row["kind"] in ("author", "topic")]
    if content_blocks:
        from .personalization import block_filter
        connection.create_function("news_allowed", 4, block_filter(content_blocks), deterministic=True)
        if any(row["kind"] == "topic" for row in content_blocks):
            conditions.append("news_allowed(i.source_id,i.author,i.title,i.content)")
        else:
            conditions.append("(i.author IS NULL OR news_allowed(i.source_id,i.author,NULL,NULL))")
    filter_sql, filter_params = filters.sql()
    return _ItemScope(
        "WHERE " + " AND ".join(conditions) + filter_sql, params + filter_params,
        bool(content_blocks or filters.query.strip()),
    )


def source_overview() -> tuple[list[dict[str, object]], int, int]:
    """一次统计侧栏的可见条目和未读数，已移除来源仅保留在历史总数中。"""
    with connect() as connection:
        connection.execute("BEGIN")
        scope = _item_scope(connection, None, None, None, include_monitors=True)
        # 统计所有来源且需要读作者或正文时，按来源索引逐条回表会反复读取同一数据页。
        scan = "NOT INDEXED" if scope.needs_text else ""
        rows = connection.execute(f"""
            WITH counts AS (
                SELECT i.source_id, COUNT(*) AS item_count,
                       COUNT(*) FILTER (WHERE i.is_read = 0) AS unread_count
                FROM news_items AS i {scan}
                {scope.where}
                GROUP BY i.source_id
            )
            SELECT s.*, COALESCE(c.item_count, 0) AS item_count, COALESCE(c.unread_count, 0) AS unread_count
            FROM news_sources AS s LEFT JOIN counts AS c ON c.source_id = s.id
            ORDER BY s.is_active DESC, s.created_at DESC, s.id
        """, scope.params).fetchall()
    sources = []
    total = unread = 0
    for row in rows:
        if not row["is_deleted"]:
            sources.append(dict(row))
        if row["source_type"] != "web_monitor":
            total += row["item_count"]
            unread += row["unread_count"]
    return sources, total, unread


def unread_counts() -> tuple[dict[str, int], int]:
    """按来源统计可见未读条目。总数保留已移除来源，但排除网页监控。"""
    with connect() as connection:
        scope = _item_scope(connection, None, None, None, include_monitors=True)
        rows = connection.execute(f"""
            SELECT i.source_id, s.source_type, COUNT(*) AS unread
            FROM news_items AS i JOIN news_sources AS s ON s.id = i.source_id
            {scope.where} AND i.is_read = 0 GROUP BY i.source_id
        """, scope.params).fetchall()
    return (
        {row["source_id"]: row["unread"] for row in rows},
        sum(row["unread"] for row in rows if row["source_type"] != "web_monitor"),
    )


def mark_items_read(
    source_id: str | None, source_types: list[str] | None, monitor_scope: str | None,
    filters: ItemFilter = ItemFilter(),
) -> tuple[int, str | None]:
    """只标记当前范围的未读项，不伪造阅读行为或覆盖滚动位置。"""
    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        connection.execute("DELETE FROM news_read_batches WHERE expires_at <= ?", (time.time(),))
        scope = _item_scope(connection, source_id, source_types, monitor_scope, filters=filters)
        token = uuid.uuid4().hex
        connection.execute("INSERT INTO news_read_batches(token, expires_at) VALUES (?, 0)", (token,))
        count = connection.execute(f"""
            INSERT OR REPLACE INTO news_read_batch_items (item_id, token)
            SELECT i.id, ? FROM news_items AS i JOIN news_sources AS s ON s.id = i.source_id
            {scope.where} AND i.is_read = 0
        """, (token, *scope.params)).rowcount
        if not count:
            connection.execute("DELETE FROM news_read_batches WHERE token = ?", (token,))
            return 0, None
        connection.execute("""
            UPDATE news_items SET is_read = 1 WHERE id IN (
                SELECT item_id FROM news_read_batch_items WHERE token = ?
            )
        """, (token,))
        connection.execute(
            "UPDATE news_read_batches SET expires_at = ? WHERE token = ?",
            (time.time() + MARK_READ_UNDO_SECONDS, token),
        )
        return count, token


def undo_mark_read(token: str) -> int | None:
    """一次性撤销本次批量操作，期间真实阅读、已删除或收到新动态的条目不回滚。"""
    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        connection.execute("DELETE FROM news_read_batches WHERE expires_at <= ?", (time.time(),))
        if not connection.execute("SELECT 1 FROM news_read_batches WHERE token = ?", (token,)).fetchone():
            return None
        count = connection.execute("""
            UPDATE news_items SET is_read = 0 WHERE is_read = 1 AND id IN (
                SELECT item_id FROM news_read_batch_items WHERE token = ?
            )
        """, (token,)).rowcount
        connection.execute("DELETE FROM news_read_batches WHERE token = ?", (token,))
        return count


def save_reading_progress(item_id: str, progress: float, mark_read: bool) -> bool | None:
    """滚动位置可以回退，延迟到达的进度更新不能把已读改回未读。"""
    with connect() as connection:
        row = connection.execute("""
            UPDATE news_items
            SET reading_progress = ?, last_read_at = ?, is_read = MAX(is_read, ?)
            WHERE id = ? RETURNING is_read
        """, (progress, datetime.now(timezone.utc).isoformat(), int(mark_read), item_id)).fetchone()
        connection.execute("DELETE FROM news_read_batch_items WHERE item_id = ?", (item_id,))
        return bool(row["is_read"]) if row else None


def list_items(
    source_id: str | None,
    limit: int,
    offset: int,
    source_types: list[str] | None = None,
    *,
    recommendation_fallback: bool = False,
    monitor_scope: str | None = None,
) -> tuple[list[dict[str, object]], int]:
    """内部调用保留未指定来源时可读取所有类型的行为。"""
    rows, total, _ = list_item_page(
        source_id, limit, offset, source_types, recommendation_fallback=recommendation_fallback,
        monitor_scope=monitor_scope, include_monitors=True,
    )
    return rows, total


_SHELF_CONTENT = "trim(i.content, ' ' || char(9) || char(10) || char(13) || char(12288)) <> ''"


def shelf_content_urls(urls: list[str]) -> set[str]:
    """分批匹配清单中的原始链接，只检查当前可阅读的非监控正文。"""
    matches: set[str] = set()
    with connect() as connection:
        scope = _item_scope(connection, None, None, None)
        for start in range(0, len(urls), 500):
            chunk = urls[start:start + 500]
            marks = ", ".join("?" for _ in chunk)
            rows = connection.execute(f"""
                SELECT DISTINCT i.url FROM news_items i JOIN news_sources s ON s.id = i.source_id
                {scope.where} AND i.url IN ({marks}) AND {_SHELF_CONTENT}
            """, (*scope.params, *chunk))
            matches.update(row["url"] for row in rows)
    return matches


def item_processing_updates(ids: list[str]) -> list[dict[str, object]]:
    """只查当前可见且指定的条目。普通文章不回传原文，仓库摘要完成时正文也会更新。"""
    if not ids:
        return []
    with connect() as connection:
        connection.execute("BEGIN")
        scope = _item_scope(connection, None, None, None, include_monitors=True)
        placeholders = ", ".join("?" for _ in ids)
        rows = connection.execute(f"""
            SELECT i.id, {_AGENT_VISIBLE_STATUS_SQL} AS agent_status,
                   CASE WHEN t.status = 'completed' THEN t.result_json END AS agent_result_json,
                   tx.translated_title, tx.translated_content,
                   CASE WHEN t.status = 'completed' AND i.dedupe_key LIKE 'github-digest:%'
                        THEN i.content END AS content,
                   CASE WHEN t.status = 'completed' AND i.dedupe_key LIKE 'github-digest:%'
                        THEN i.fetched_at END AS fetched_at
            FROM news_items AS i
            LEFT JOIN news_agent_tasks AS t ON t.rowid = (SELECT t.rowid {_LATEST_AGENT_SQL})
            LEFT JOIN news_item_translations AS tx ON t.status = 'completed' AND tx.item_id = i.id
            {scope.where} AND i.id IN ({placeholders})
        """, (*scope.params, *ids)).fetchall()
    return _add_agent_results(rows)


def list_item_page(
    source_id: str | None,
    limit: int,
    offset: int,
    source_types: list[str] | None = None,
    *,
    recommendation_fallback: bool = False,
    monitor_scope: str | None = None,
    include_monitors: bool = False,
    unread_only: bool = False,
    read_only: bool = False,
    resume: bool = False,
    filters: ItemFilter = ItemFilter(),
    shelf_url: str | None = None,
    item_id: str | None = None,
) -> tuple[list[dict[str, object]], int, int]:
    """先筛选再分页，返回条目、筛选后总数和未读数。"""
    with connect() as connection:
        connection.execute("BEGIN")
        scope = _item_scope(
            connection, source_id, source_types, monitor_scope,
            recommendation_fallback=recommendation_fallback, include_monitors=include_monitors,
            filters=filters,
        )
        where_sql, params = scope.where, scope.params
        order_sql = "COALESCE(i.published_at, i.fetched_at) DESC, i.fetched_at DESC, i.id"
        if resume:
            where_sql += " AND i.last_read_at IS NOT NULL"
            order_sql = "i.last_read_at DESC"
        if unread_only:
            where_sql += " AND i.is_read = 0"
        if read_only:
            where_sql += " AND i.is_read = 1"
        if item_id is not None:
            where_sql += " AND i.id = ?"
            params.append(item_id)
        if shelf_url is not None:
            where_sql += f" AND i.url = ? AND {_SHELF_CONTENT}"
            params.append(shelf_url)
        # 普通列表从少量来源逐个计数，可直接使用覆盖索引。精确查找仍让 SQLite 先定位目标文章。
        count_from = "news_items AS i JOIN news_sources AS s ON s.id = i.source_id"
        plain_count = not (resume or item_id is not None or shelf_url is not None
                           or filters.date_from or filters.date_to or recommendation_fallback)
        if plain_count and not scope.needs_text:
            count_from = "news_sources AS s CROSS JOIN news_items AS i ON i.source_id = s.id"
        elif plain_count and not (source_id or source_types or monitor_scope or unread_only or read_only):
            count_from = "news_items AS i NOT INDEXED JOIN news_sources AS s ON s.id = i.source_id"
        total, unread = connection.execute(f"""
            SELECT COUNT(*), COUNT(*) FILTER (WHERE i.is_read = 0)
            FROM {count_from}
            {where_sql}
        """, params).fetchone()
        rows = connection.execute(
            f"""
            SELECT i.*, s.source_type, s.title AS source_title, s.icon_asset AS source_icon_asset,
                   t.translated_title, t.translated_content,
                   CASE WHEN i.dedupe_key = 'github-digest:repository' THEN 1 ELSE 0 END
                       AS github_activity_repository_digest,
                   CASE WHEN i.dedupe_key LIKE 'github-digest:%'
                            AND i.dedupe_key <> 'github-digest:repository'
                        THEN substr(i.dedupe_key, 15) ELSE NULL END AS github_activity_day,
                   CASE WHEN i.dedupe_key = 'github-digest:repository' THEN (
                       SELECT COUNT(*) FROM github_activity_events AS ge
                       WHERE ge.source_id = i.source_id
                   ) WHEN i.dedupe_key LIKE 'github-digest:%' THEN (
                       SELECT COUNT(*) FROM github_activity_events AS ge
                       WHERE ge.source_id = i.source_id
                           AND ge.local_day = substr(i.dedupe_key, 15)
                   ) ELSE 0 END AS github_activity_event_count,
                   {_ITEM_FEEDBACK_SQL} AS user_feedback,
                   {_AGENT_STATUS_SQL} AS agent_status,
                   (SELECT t.result_json FROM news_agent_tasks AS t
                    WHERE t.target_id = i.id AND t.status = 'completed'
                    ORDER BY t.completed_at DESC, t.rowid DESC LIMIT 1) AS agent_result_json
            FROM news_items AS i
            JOIN news_sources AS s ON s.id = i.source_id
            LEFT JOIN news_item_translations AS t ON t.item_id = i.id
            {where_sql}
            ORDER BY {order_sql}
            LIMIT ? OFFSET ?
            """,
            (*params, limit, offset),
        ).fetchall()
    return _add_agent_results(rows), total, unread


def search_items(
    query: str,
    published_after: str | None,
    limit: int,
    offset: int,
) -> tuple[list[dict[str, object]], int]:
    """在本机已采集资讯标题、正文和来源名中按关键词检索。"""
    terms = [part.strip() for part in query.split() if part.strip()]
    conditions: list[str] = [_visible_item_predicate()]
    conditions.append("s.source_type <> 'web_monitor'")
    params: list[object] = []
    for term in terms:
        escaped = term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        conditions.append("(i.title LIKE ? ESCAPE '\\' OR i.content LIKE ? ESCAPE '\\' OR s.title LIKE ? ESCAPE '\\')")
        pattern = f"%{escaped}%"
        params.extend((pattern, pattern, pattern))
    if published_after:
        conditions.append("COALESCE(i.published_at, i.fetched_at) >= ?")
        params.append(published_after)
    where_sql = "WHERE " + " AND ".join(conditions) if conditions else ""
    with connect() as connection:
        total = int(
            connection.execute(
                f"SELECT COUNT(*) FROM news_items AS i JOIN news_sources AS s ON s.id = i.source_id {where_sql}",
                tuple(params),
            ).fetchone()[0]
        )
        rows = connection.execute(
            f"""
            SELECT i.*, s.source_type, s.title AS source_title, s.icon_asset AS source_icon_asset,
                   t.translated_title, t.translated_content
            FROM news_items AS i
            JOIN news_sources AS s ON s.id = i.source_id
            LEFT JOIN news_item_translations AS t ON t.item_id = i.id
            {where_sql}
            ORDER BY COALESCE(i.published_at, i.fetched_at) DESC, i.fetched_at DESC, i.id
            LIMIT ? OFFSET ?
            """,
            (*params, limit, offset),
        ).fetchall()
    return [dict(row) for row in rows], total


def list_recommendation_candidates(
    source_id: str | None = None,
    source_types: list[str] | None = None,
    filters: ItemFilter = ItemFilter(),
) -> list[dict[str, object]]:
    """读取启用订阅源的资讯，供本地推荐排序使用。"""
    params: list[object] = ["web_monitor", *TRACKED_TYPES]
    excluded = ", ".join("?" for _ in params)
    where_sql = f"WHERE s.is_active = 1 AND s.source_type NOT IN ({excluded}) AND {_visible_item_predicate()}"
    if source_id:
        where_sql += " AND i.source_id = ?"
        params.append(source_id)
    if source_types:
        placeholders = ", ".join("?" for _ in source_types)
        where_sql += f" AND s.source_type IN ({placeholders})"
        params.extend(source_types)
    filter_sql, filter_params = filters.sql()
    where_sql += filter_sql
    params.extend(filter_params)
    with connect() as connection:
        rows = connection.execute(
            f"""
            SELECT i.*, s.source_type, s.title AS source_title, s.icon_asset AS source_icon_asset,
                   t.translated_title, t.translated_content,
                   CASE WHEN i.dedupe_key = 'github-digest:repository' THEN 1 ELSE 0 END
                       AS github_activity_repository_digest,
                   CASE WHEN i.dedupe_key LIKE 'github-digest:%'
                            AND i.dedupe_key <> 'github-digest:repository'
                        THEN substr(i.dedupe_key, 15) ELSE NULL END AS github_activity_day,
                   CASE WHEN i.dedupe_key = 'github-digest:repository' THEN (
                       SELECT COUNT(*) FROM github_activity_events AS ge
                       WHERE ge.source_id = i.source_id
                   ) WHEN i.dedupe_key LIKE 'github-digest:%' THEN (
                       SELECT COUNT(*) FROM github_activity_events AS ge
                       WHERE ge.source_id = i.source_id
                           AND ge.local_day = substr(i.dedupe_key, 15)
                   ) ELSE 0 END AS github_activity_event_count,
                   {_ITEM_FEEDBACK_SQL} AS user_feedback,
                   {_AGENT_STATUS_SQL} AS agent_status,
                   (SELECT t.result_json FROM news_agent_tasks AS t
                    WHERE t.target_id = i.id AND t.status = 'completed'
                    ORDER BY t.completed_at DESC, t.rowid DESC LIMIT 1) AS agent_result_json
            FROM news_items AS i
            JOIN news_sources AS s ON s.id = i.source_id
            LEFT JOIN news_item_translations AS t ON t.item_id = i.id
            {where_sql}
            ORDER BY COALESCE(i.published_at, i.fetched_at) DESC, i.fetched_at DESC, i.id
            """,
            tuple(params),
        ).fetchall()
    return _add_agent_results(rows)


def get_item(item_id: str) -> dict[str, object] | None:
    """读取单条资讯及其来源信息，供行为事件使用。"""
    with connect() as connection:
        row = connection.execute(
            """
            SELECT i.*, s.title AS source_title, s.source_type
            FROM news_items AS i
            JOIN news_sources AS s ON s.id = i.source_id
            WHERE i.id = ?
            """,
            (item_id,),
        ).fetchone()
    return dict(row) if row else None


def find_item_by_canonical_url(canonical_url: str) -> dict[str, object] | None:
    """按规范化地址关联最近采集到的资讯条目。"""
    with connect() as connection:
        row = connection.execute(
            """
            SELECT id, source_id, title
            FROM news_items
            WHERE canonical_url = ?
            ORDER BY fetched_at DESC
            LIMIT 1
            """,
            (canonical_url,),
        ).fetchone()
    return dict(row) if row else None


def find_items_by_canonical_urls(canonical_urls: list[str]) -> dict[str, dict[str, object]]:
    """批量匹配已采集资讯，供浏览历史导入减少 SQLite 连接次数。"""
    result: dict[str, dict[str, object]] = {}
    unique_urls = list(dict.fromkeys(url for url in canonical_urls if url))
    with connect() as connection:
        for offset in range(0, len(unique_urls), 500):
            chunk = unique_urls[offset:offset + 500]
            placeholders = ",".join("?" for _ in chunk)
            rows = connection.execute(
                f"""
                SELECT id, source_id, canonical_url, title
                FROM news_items
                WHERE canonical_url IN ({placeholders})
                ORDER BY fetched_at DESC
                """,
                chunk,
            ).fetchall()
            for row in rows:
                result.setdefault(str(row["canonical_url"]), dict(row))
    return result


def count_interest_events(window_start: str | None = None, window_end: str | None = None) -> int:
    """统计全部或指定时间范围内的本地行为事件数量。"""
    conditions: list[str] = ["origin != 'recommendation'"]
    params: list[object] = []
    if window_start is not None:
        conditions.append("occurred_at >= ?")
        params.append(window_start)
    if window_end is not None:
        conditions.append("occurred_at <= ?")
        params.append(window_end)
    where_sql = f"WHERE {' AND '.join(conditions)}" if conditions else ""
    with connect() as connection:
        row = connection.execute(
            f"SELECT COUNT(*) FROM interest_events {where_sql}", params
        ).fetchone()
    return int(row[0]) if row else 0


def insert_interest_event(event: dict[str, object]) -> bool:
    """追加一条兴趣事件；重复去重键返回 False。"""
    with connect() as connection:
        cursor = connection.execute(
            """
            INSERT OR IGNORE INTO interest_events (
                id, origin, event_type, occurred_at, source_id, news_item_id,
                canonical_url, title, topic_key, transition, duration_ms, dedupe_key,
                import_batch_id, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                event["id"], event["origin"], event["event_type"], event["occurred_at"],
                event.get("source_id"), event.get("news_item_id"),
                event.get("canonical_url"), event.get("title"), event.get("topic_key"),
                event.get("transition"), event.get("duration_ms"), event.get("dedupe_key"),
                event.get("import_batch_id"), event["created_at"],
            ),
        )
    return cursor.rowcount > 0


def insert_interest_events(events: list[dict[str, object]], cancel_event: Event | None = None, *, extension: bool = False) -> int:
    """在一个事务中追加多条事件，返回实际新增数量。"""
    inserted = 0
    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        rules = history_archive.policy(connection)
        # 在同一写事务检查，避免暂停同步时仍有在途批次写入历史或兴趣。
        since = 0
        if extension:
            mode, since = connection.execute("SELECT mode,since FROM history_consent").fetchone()
            if mode == "off":
                return 0
        history_archive.expire(connection, rules[0])
        for event in events:
            if extension and datetime.fromisoformat(str(event["raw_time"]).replace("Z", "+00:00")).timestamp()*1000 < since:
                continue
            if cancel_event is not None and cancel_event.is_set():
                raise InterruptedError("浏览器历史导入已取消")
            if event["event_type"] == "history_visit" and not history_archive.record(connection, event, rules):
                continue
            cursor = connection.execute(
                """
                INSERT OR IGNORE INTO interest_events (
                    id, origin, event_type, occurred_at, source_id, news_item_id,
                    canonical_url, title, topic_key, transition, duration_ms, dedupe_key,
                    import_batch_id, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    event["id"], event["origin"], event["event_type"], event["occurred_at"],
                    event.get("source_id"), event.get("news_item_id"),
                    event.get("canonical_url"), event.get("title"), event.get("topic_key"),
                    event.get("transition"), event.get("duration_ms"), event.get("dedupe_key"),
                    event.get("import_batch_id"), event["created_at"],
                ),
            )
            inserted += max(cursor.rowcount, 0)
    return inserted


def list_interest_events(window_start: str, window_end: str, *, reader_only: bool = False) -> list[dict[str, object]]:
    """读取画像时间范围内的兴趣事件。"""
    with connect() as connection:
        rows = connection.execute(
            """
            SELECT e.*, COALESCE(e.title, i.title, s.title, '') AS display_title,
                   i.title AS linked_item_title, i.content AS linked_item_content, s.source_type AS source_type
            FROM interest_events AS e
            LEFT JOIN news_items AS i ON i.id = e.news_item_id
            LEFT JOIN news_sources AS s ON s.id = e.source_id
            WHERE e.origin != 'recommendation' AND e.occurred_at >= ? AND e.occurred_at <= ?
              AND (? = 0 OR e.origin = 'reader')
            ORDER BY e.occurred_at DESC, e.created_at DESC, e.rowid DESC
            """,
            (window_start, window_end, reader_only),
        ).fetchall()
    return [dict(row) for row in rows]


def list_reading_history(limit: int, offset: int) -> tuple[list[dict[str, object]], int]:
    """按最近打开时间分页读取点击过“阅读原文”的资讯。"""
    with connect() as connection:
        total = int(
            connection.execute(
                f"""
                SELECT COUNT(DISTINCT i.id)
                FROM interest_events AS opened
                JOIN news_items AS i ON i.id = opened.news_item_id
                WHERE opened.event_type = 'open_original' AND opened.news_item_id IS NOT NULL
                    AND {_visible_item_predicate()}
                """
            ).fetchone()[0]
        )
        rows = connection.execute(
            f"""
            SELECT i.*, s.source_type, s.title AS source_title, s.icon_asset AS source_icon_asset,
                   t.translated_title, t.translated_content,
                   CASE WHEN i.dedupe_key = 'github-digest:repository' THEN 1 ELSE 0 END
                       AS github_activity_repository_digest,
                   CASE WHEN i.dedupe_key LIKE 'github-digest:%'
                            AND i.dedupe_key <> 'github-digest:repository'
                        THEN substr(i.dedupe_key, 15) ELSE NULL END AS github_activity_day,
                   CASE WHEN i.dedupe_key = 'github-digest:repository' THEN (
                       SELECT COUNT(*) FROM github_activity_events AS ge
                       WHERE ge.source_id = i.source_id
                   ) WHEN i.dedupe_key LIKE 'github-digest:%' THEN (
                       SELECT COUNT(*) FROM github_activity_events AS ge
                       WHERE ge.source_id = i.source_id
                           AND ge.local_day = substr(i.dedupe_key, 15)
                   ) ELSE 0 END AS github_activity_event_count,
                   MAX(e.occurred_at) AS last_opened_at, COUNT(e.id) AS open_count,
                   {_ITEM_FEEDBACK_SQL} AS user_feedback,
                   {_AGENT_STATUS_SQL} AS agent_status,
                   (SELECT t.result_json FROM news_agent_tasks AS t
                    WHERE t.target_id = i.id AND t.status = 'completed'
                    ORDER BY t.completed_at DESC, t.rowid DESC LIMIT 1) AS agent_result_json
            FROM interest_events AS e
            JOIN news_items AS i ON i.id = e.news_item_id
            JOIN news_sources AS s ON s.id = i.source_id
            LEFT JOIN news_item_translations AS t ON t.item_id = i.id
            WHERE e.event_type = 'open_original' AND e.news_item_id IS NOT NULL
                AND {_visible_item_predicate()}
            GROUP BY i.id
            ORDER BY last_opened_at DESC, i.id
            LIMIT ? OFFSET ?
            """,
            (limit, offset),
        ).fetchall()
    return _add_agent_results(rows), total


def create_interest_import_batch(
    batch_id: str,
    browser: str,
    profile_id: str,
    range_start: str,
    range_end: str,
    started_at: str,
) -> None:
    """记录一次本机浏览器历史导入。"""
    with connect() as connection:
        connection.execute(
            """
            INSERT INTO interest_import_batches (
                id, browser, profile_id, range_start, range_end, started_at
            ) VALUES (?, ?, ?, ?, ?, ?)
            """,
            (batch_id, browser, profile_id, range_start, range_end, started_at),
        )


def finish_interest_import_batch(
    batch_id: str,
    status: str,
    visits_read: int,
    events_added: int,
    completed_at: str,
    error: str | None = None,
) -> None:
    """保存导入批次结果，错误文本限制长度且不包含历史内容。"""
    with connect() as connection:
        connection.execute(
            """
            UPDATE interest_import_batches
            SET status = ?, visits_read = ?, events_added = ?, completed_at = ?, error = ?
            WHERE id = ?
            """,
            (status, visits_read, events_added, completed_at, error[:500] if error else None, batch_id),
        )


def get_interest_import_batch(batch_id: str) -> dict[str, object] | None:
    """读取浏览器历史导入批次状态。"""
    with connect() as connection:
        row = connection.execute(
            "SELECT * FROM interest_import_batches WHERE id = ?",
            (batch_id,),
        ).fetchone()
    return dict(row) if row else None


def save_interest_profile(
    profile_id: str,
    algorithm_version: str,
    window_start: str,
    window_end: str,
    generated_at: str,
    event_count: int,
    topics: list[dict[str, object]],
) -> None:
    """保存一个可追溯的兴趣画像快照及其主题。"""
    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        connection.execute(
            """
            INSERT INTO interest_profile_runs (
                id, algorithm_version, window_start, window_end, generated_at, event_count
            ) VALUES (?, ?, ?, ?, ?, ?)
            """,
            (profile_id, algorithm_version, window_start, window_end, generated_at, event_count),
        )
        connection.executemany(
            """
            INSERT INTO interest_topics (
                id, profile_id, topic_key, label, score, evidence_count,
                last_seen_at, keywords_json, recent_score, established
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            [
                (
                    topic["id"], profile_id, topic["topic_key"], topic["label"],
                    topic["score"], topic["evidence_count"], topic.get("last_seen_at"),
                    topic["keywords_json"], topic.get("recent_score", 0), topic.get("established", False),
                )
                for topic in topics
            ],
        )


def get_latest_interest_profile() -> dict[str, object] | None:
    """读取最近一次兴趣画像及主题列表。"""
    with connect() as connection:
        profile = connection.execute(
            "SELECT * FROM interest_profile_runs ORDER BY generated_at DESC, rowid DESC LIMIT 1"
        ).fetchone()
        if profile is None:
            return None
        topics = connection.execute(
            "SELECT * FROM interest_topics WHERE profile_id = ? ORDER BY score DESC",
            (profile["id"],),
        ).fetchall()
    result = dict(profile)
    result["topics"] = [dict(row) for row in topics]
    return result


def save_topic_suggestions(
    profile_id: str,
    provider: str,
    suggestions: list[dict[str, object]],
    timestamp: str,
) -> None:
    """保存一次画像对应的话题候选；不覆盖用户已作出的决定。"""
    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        for suggestion in suggestions:
            connection.execute(
                """
                INSERT INTO topic_suggestions (
                    id, profile_id, provider, platform_topic_id, title, topic_group,
                    score, reason, status, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
                ON CONFLICT(profile_id, provider, platform_topic_id) DO UPDATE SET
                    title = excluded.title,
                    topic_group = excluded.topic_group,
                    score = excluded.score,
                    reason = excluded.reason,
                    updated_at = excluded.updated_at
                WHERE topic_suggestions.status = 'pending'
                """,
                (
                    suggestion["id"], profile_id, provider, suggestion["platform_topic_id"],
                    suggestion["title"], suggestion.get("topic_group", ""),
                    suggestion["score"], suggestion.get("reason", ""), timestamp, timestamp,
                ),
            )


def list_topic_suggestions(profile_id: str) -> list[dict[str, object]]:
    """列出指定画像的话题候选。"""
    with connect() as connection:
        rows = connection.execute(
            """
            SELECT * FROM topic_suggestions
            WHERE profile_id = ?
            ORDER BY score DESC, title
            """,
            (profile_id,),
        ).fetchall()
    return [dict(row) for row in rows]


def get_topic_suggestion(suggestion_id: str) -> dict[str, object] | None:
    """按 ID 查询一个话题候选。"""
    with connect() as connection:
        row = connection.execute(
            "SELECT * FROM topic_suggestions WHERE id = ?",
            (suggestion_id,),
        ).fetchone()
    return dict(row) if row else None


def decide_topic_suggestion(
    suggestion_id: str,
    status: str,
    timestamp: str,
    source_id: str | None = None,
) -> bool:
    """更新话题候选状态；已处理的候选不会被重复改变。"""
    with connect() as connection:
        cursor = connection.execute(
            """
            UPDATE topic_suggestions
            SET status = ?, updated_at = ?, source_id = COALESCE(?, source_id)
            WHERE id = ? AND status = 'pending'
            """,
            (status, timestamp, source_id, suggestion_id),
        )
    return cursor.rowcount > 0


def has_interest_profile(profile_id: str) -> bool:
    with connect() as connection:
        return connection.execute(
            "SELECT 1 FROM interest_profile_runs WHERE id=?", (profile_id,)
        ).fetchone() is not None


def interest_preferences() -> list[dict[str, str]]:
    with connect() as connection:
        return [dict(row) for row in connection.execute(
            "SELECT kind, value, action FROM interest_preferences ORDER BY rowid DESC"
        )]


def set_interest_preference(kind: str, value: str, action: str) -> None:
    """只更新当前一条偏好，避免多个阅读窗口互相覆盖。"""
    with connect() as connection:
        if action == "reset":
            connection.execute("DELETE FROM interest_preferences WHERE kind=? AND value=?", (kind, value))
        else:
            connection.execute(
                "INSERT OR REPLACE INTO interest_preferences(kind, value, action) VALUES (?, ?, ?)",
                (kind, value, action),
            )


def clear_interest_data() -> dict[str, int]:
    """清除行为、导入批次和派生兴趣结果，不触碰订阅与资讯内容。"""
    with connect() as connection:
        counts = {
            "events": int(connection.execute("SELECT COUNT(*) FROM interest_events").fetchone()[0]),
            "batches": int(connection.execute("SELECT COUNT(*) FROM interest_import_batches").fetchone()[0]),
            "profiles": int(connection.execute("SELECT COUNT(*) FROM interest_profile_runs").fetchone()[0]),
            "suggestions": int(connection.execute("SELECT COUNT(*) FROM topic_suggestions").fetchone()[0]),
        }
        connection.execute("BEGIN IMMEDIATE")
        connection.execute("DELETE FROM topic_suggestions")
        connection.execute("DELETE FROM news_agent_metadata WHERE key IN ('interest_clusters_auto','interest_clusters_manual')")
        connection.execute("DELETE FROM interest_preferences")
        connection.execute("DELETE FROM interest_profile_runs")
        connection.execute("DELETE FROM interest_import_batches")
        connection.execute("DELETE FROM interest_events")
    return counts
