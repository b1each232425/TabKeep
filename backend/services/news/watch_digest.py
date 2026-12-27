"""同一轮的所有模型分批完成后，合并一次资讯和通知。"""
import json
import sqlite3

from services.news import watch_metrics, watch_notifications


def publish(connection: sqlite3.Connection, source: str, stamp: str, name: str, url: str,
            notify: bool, batch: str, event_id: str, *, replay: list[str] | None = None) -> None:
    # 旧队列没有批次标识，沿用单条发布，避免重复已发布的历史消息。
    if replay:
        marks = ",".join("?" for _ in replay)
        events = connection.execute(
            f"SELECT * FROM watch_events WHERE source=? AND id IN ({marks}) ORDER BY created_at,rowid",
            (source, *replay),
        ).fetchall()
    elif batch:
        if connection.execute(
            "SELECT 1 FROM watch_events WHERE source=? AND created_at=? AND status IN ('pending','superseded') LIMIT 1",
            (source, batch),
        ).fetchone():
            return
        events = connection.execute(
            "SELECT * FROM watch_events WHERE source=? AND created_at=? ORDER BY rowid",
            (source, batch),
        ).fetchall()
    else:
        events = connection.execute("SELECT * FROM watch_events WHERE id=?", (event_id,)).fetchall()
    visible = [e for e in events if e["status"] == "accepted"]
    if not visible:
        return
    first = visible[0]
    if len(visible) == 1:
        title, url = first["title"], first["url"]
        parts = [first["summary"] or first["content"]]
        if first["reason"]:
            parts.append("判断依据：" + first["reason"])
        if first["evidence"]:
            parts.append("变化证据：" + first["evidence"])
        parts.append("原始变化：\n" + first["content"][:8000])
        content = "\n\n".join(parts)
    else:
        added = sum(e["event_type"] == "new_item" for e in visible)
        changed = len(visible) - added
        counts = "，".join(label for label, count in ((f"新增 {added} 项", added), (f"更新 {changed} 项", changed)) if count)
        title = f"{name} · {counts}"
        lines, details = [], []
        for event in visible[:50]:
            kind = "新增" if event["event_type"] == "new_item" else "更新"
            if event["decision"] == "uncertain":
                kind += " · 待确认"
            label = f"【{kind}】{event['title']}"
            summary = (event["summary"] or event["content"]).strip()
            lines.append(label + (f"  {summary[:240]}" if summary != event["title"] else ""))
            details.append(label + "\n" + event["content"][:800])
        if len(visible) > 50:
            lines.append("其余变化可在监控的「变化记录」中查看。")
        content = "\n".join(lines) + "\n\n原始变化：\n" + "\n\n".join(details)
    if replay:
        title = "补发 · " + title
    warning = ""
    counter = False
    if any(e["model"] == "local-metric" for e in visible):
        config = connection.execute("SELECT config FROM watches WHERE id=?", (source,)).fetchone()
        settings = json.loads(config[0])
        counter = settings.get("mode") == "counter"
        warning = watch_metrics.binding_warning(connection, source, settings)
        if warning:
            title = "数值待核对 · " + title
            content = warning + "\n" + content
    inserted = connection.execute(
        """INSERT OR IGNORE INTO news_items
           (id,source_id,dedupe_key,title,url,canonical_url,content,published_at,fetched_at)
           VALUES (?,?,?,?,?,?,?,?,?)""",
        (first["id"], source, first["id"], title, url, url, content, stamp, stamp),
    )
    if inserted.rowcount:
        connection.executemany("UPDATE watch_events SET status='notified' WHERE id=?", [(e["id"],) for e in visible])
        if not replay:
            connection.execute("UPDATE watches SET changed=? WHERE id=?", (stamp, source))
        if notify:
            message = f"补发 {len(visible)} 条历史变化" if replay else f"发现 {len(visible)} 条值得关注的变化"
            if counter and not replay:
                message = first["summary"]
            if warning:
                message += "，数值待核对"
            watch_notifications.enqueue(connection, source, message, first["id"])
    elif replay:
        raise RuntimeError("历史变化已经发布，请刷新监控记录")
