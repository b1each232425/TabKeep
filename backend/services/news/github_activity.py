"""增量采集 GitHub 仓库动态并保存原始事件。"""

import asyncio
import hashlib
import json
import uuid
from datetime import datetime, timedelta, timezone
from typing import TypedDict
from urllib.parse import quote, urlsplit

import httpx

from logger import logger
from services.news import db, provider_credentials
from services.news.feed_retry import retry_read


GITHUB_API = "https://api.github.com"
GITHUB_API_VERSION = "2026-03-10"
REQUEST_TIMEOUT_SECONDS = 20
MAX_PAGES = 50
MAX_EVENT_BODY_CHARS = 1200


class ActivityEvent(TypedDict):
    id: str
    event_key: str
    event_type: str
    title: str
    body: str
    url: str | None
    actor: str | None
    occurred_at: str
    local_day: str


class GitHubActivityError(RuntimeError):
    """不包含访问令牌的 GitHub 动态采集错误。"""


class GitHubRateLimit(GitHubActivityError):
    def __init__(self, response: httpx.Response) -> None:
        super().__init__("GitHub API 暂时限流，动态将在限流解除后重试。")
        now = int(_now_utc().timestamp())
        retry = response.headers.get("Retry-After", "")
        reset = response.headers.get("X-RateLimit-Reset", "")
        self.retry_at = max(now + (int(retry) if retry.isdigit() else 60),
                            int(reset) if reset.isdigit() else 0) + 2


def _as_dict(value: object) -> dict[str, object]:
    if isinstance(value, dict):
        return value
    return {}


def _now_utc() -> datetime:
    return datetime.now(timezone.utc)


def _iso_utc(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _parse_timestamp(value: str | None, fallback: datetime) -> datetime:
    if not value:
        return fallback
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return fallback
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _clean_text(value: object, limit: int = MAX_EVENT_BODY_CHARS) -> str:
    if not isinstance(value, str):
        return ""
    return " ".join(value.split())[:limit]


def _repo_from_source_url(source_url: str) -> tuple[str, str]:
    parsed = urlsplit(source_url)
    parts = [part for part in parsed.path.split("/") if part]
    if (
        parsed.scheme != "https"
        or parsed.hostname != "github.com"
        or len(parts) != 3
        or parts[2].casefold() != "releases.atom"
    ):
        raise GitHubActivityError("GitHub Release 订阅地址无效，无法同步仓库动态。")
    owner, repository = parts[0], parts[1]
    if repository.casefold().endswith(".git"):
        repository = repository[:-4]
    if not owner or not repository:
        raise GitHubActivityError("GitHub 仓库地址无效，无法同步仓库动态。")
    return owner, repository


def _api_url(path: str) -> str:
    parts = [quote(part, safe="-") for part in path.strip("/").split("/")]
    return f"{GITHUB_API}/{'/'.join(parts)}"


def _headers(token: str | None) -> dict[str, str]:
    result = {
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": GITHUB_API_VERSION,
        "User-Agent": "TabKeep/1.0",
    }
    if token:
        result["Authorization"] = f"Bearer {token}"
    return result


async def _get_json(
    client: httpx.AsyncClient,
    url: str,
    headers: dict[str, str],
    params: dict[str, str | int] | None = None,
    *,
    allow_missing: bool = False,
) -> tuple[object, httpx.Response]:
    parsed_url = urlsplit(url)
    if parsed_url.scheme != "https" or parsed_url.hostname != "api.github.com":
        raise GitHubActivityError("GitHub 分页地址无效，已停止请求。")
    try:
        response = await retry_read(lambda: client.get(url, headers=headers, params=params))
    except httpx.TimeoutException as error:
        raise GitHubActivityError("连接 GitHub 超时，动态将在下次同步时重试。") from error
    except httpx.HTTPError as error:
        raise GitHubActivityError("暂时无法连接 GitHub，动态将在下次同步时重试。") from error

    if allow_missing and response.status_code in {404, 410}:
        return [], response
    if response.status_code == 401:
        raise GitHubActivityError("GitHub Token 无效或已过期，请更新 Token 后重试。")
    if response.status_code in {403, 429}:
        if response.status_code == 429 or "Retry-After" in response.headers or response.headers.get("X-RateLimit-Remaining") == "0":
            raise GitHubRateLimit(response)
        raise GitHubActivityError("GitHub 拒绝了动态读取请求，请检查仓库访问权限或组织策略。")
    if response.status_code == 404:
        raise GitHubActivityError("GitHub 仓库无法访问或已删除，请检查订阅。")
    if response.is_error:
        raise GitHubActivityError(f"GitHub API 返回 HTTP {response.status_code}。")
    try:
        return response.json(), response
    except ValueError as error:
        raise GitHubActivityError("GitHub 返回了无法识别的动态数据。") from error


async def _get_object(
    client: httpx.AsyncClient,
    url: str,
    headers: dict[str, str],
) -> dict[str, object]:
    payload, _ = await _get_json(client, url, headers)
    result = _as_dict(payload)
    if not result:
        raise GitHubActivityError("GitHub 返回的仓库信息格式无效。")
    return result


async def _get_list(
    client: httpx.AsyncClient,
    url: str,
    headers: dict[str, str],
    params: dict[str, str | int] | None = None,
    *,
    allow_missing: bool = False,
    first_page_only: bool = False,
    continuation: tuple[list[tuple[str, str, str]], str, str] | None = None,
) -> list[dict[str, object]]:
    result: list[dict[str, object]] = []
    current_url = url
    current_params = params
    for _ in range(MAX_PAGES):
        payload, response = await _get_json(
            client,
            current_url,
            headers,
            current_params,
            allow_missing=allow_missing,
        )
        if isinstance(payload, list):
            result.extend(_as_dict(item) for item in payload if isinstance(item, dict))
        elif payload != []:
            raise GitHubActivityError("GitHub 返回的动态列表格式无效。")
        next_link = response.links.get("next")
        if not next_link or not isinstance(next_link.get("url"), str):
            return result
        if first_page_only:
            if continuation:
                jobs, kind, context = continuation
                jobs.append((kind, str(next_link["url"]), context))
            return result
        current_url = str(next_link["url"])
        current_params = None
    raise GitHubActivityError("GitHub 动态页数过多，已暂停本轮同步并保留游标。")


def _is_at_or_after(value: str, cutoff: datetime) -> bool:
    return _parse_timestamp(value, datetime.min.replace(tzinfo=timezone.utc)) >= cutoff


def _make_event(
    source_id: str,
    event_key: str,
    event_type: str,
    title: str,
    body: str,
    url: str | None,
    actor: str | None,
    occurred_at: str,
    fallback: datetime,
) -> ActivityEvent:
    timestamp = _iso_utc(_parse_timestamp(occurred_at, fallback))
    local_day = _parse_timestamp(timestamp, fallback).astimezone().date().isoformat()
    event_id = hashlib.sha256(f"{source_id}\0{event_key}".encode("utf-8")).hexdigest()
    safe_url = url if url and urlsplit(url).scheme == "https" and urlsplit(url).hostname == "github.com" else None
    return {
        "id": event_id,
        "event_key": event_key,
        "event_type": event_type,
        "title": _clean_text(title, 400) or event_type,
        "body": _clean_text(body),
        "url": safe_url,
        "actor": _clean_text(actor, 100) or None,
        "occurred_at": timestamp,
        "local_day": local_day,
    }


def _issue_title(issue: dict[str, object]) -> str:
    number = str(issue.get("number") or "?")
    title = _clean_text(issue.get("title"), 260) or "无标题"
    return f"#{number} {title}"


def _issue_url(repository_url: str, issue: dict[str, object]) -> str:
    value = issue.get("html_url")
    if isinstance(value, str) and value:
        return value
    return f"{repository_url}/issues/{issue.get('number', '')}"


def _actor(value: object) -> str | None:
    return str(_as_dict(value).get("login") or "") or None


def _page_events(
    kind: str, rows: list[dict[str, object]], source_id: str, repository_url: str,
    cutoff: datetime, now: datetime, recent_issue_numbers: dict[str, dict[str, object]],
    parent_issue: dict[str, object],
) -> list[ActivityEvent]:
    events: list[ActivityEvent] = []
    issues = rows if kind == "issues" else []
    issue_comments = rows if kind == "comments" else []
    review_comments = rows if kind == "review_comments" else []
    commits = rows if kind == "commits" else []
    for issue in issues:
        updated_at = str(issue.get("updated_at") or "")
        if not _is_at_or_after(updated_at, cutoff):
            continue
        number_value = issue.get("number")
        number = number_value if isinstance(number_value, int) else None
        is_pull_request = isinstance(issue.get("pull_request"), dict)
        event_type = "pull_request_updated" if is_pull_request else "issue_updated"
        labels = issue.get("labels")
        label_names = [
            str(_as_dict(label).get("name") or "")
            for label in labels
            if isinstance(label, dict)
        ] if isinstance(labels, list) else []
        state = str(issue.get("state") or "unknown")
        if issue.get("merged_at"):
            state = "merged"
        summary_parts = [f"状态：{state}"]
        if label_names:
            summary_parts.append("标签：" + ", ".join(name for name in label_names if name))
        if issue.get("closed_at"):
            summary_parts.append(f"关闭时间：{issue['closed_at']}")
        body = _clean_text(issue.get("body"), MAX_EVENT_BODY_CHARS)
        if body:
            summary_parts.append(f"描述：{body}")
        events.append(
            _make_event(
                source_id,
                f"{event_type}:{number}:{updated_at}",
                event_type,
                f"{'PR' if is_pull_request else 'Issue'} {_issue_title(issue)} 更新",
                "；".join(summary_parts),
                _issue_url(repository_url, issue),
                _actor(issue.get("user")),
                updated_at,
                now,
            )
        )
        if number is not None:
            recent_issue_numbers[str(number)] = issue

    for comment in issue_comments:
        updated_at = str(comment.get("updated_at") or comment.get("created_at") or "")
        if not _is_at_or_after(updated_at, cutoff):
            continue
        issue_url = str(comment.get("issue_url") or "")
        number = issue_url.rsplit("/", 1)[-1]
        parent = recent_issue_numbers.get(number)
        event_type = "pull_request_comment" if parent and isinstance(parent.get("pull_request"), dict) else "issue_comment"
        parent_title = _issue_title(parent) if parent else f"#{number}"
        comment_id = str(comment.get("id") or "")
        events.append(
            _make_event(
                source_id,
                f"issue-comment:{comment_id}:{updated_at}",
                event_type,
                f"{'PR' if event_type == 'pull_request_comment' else 'Issue'} {parent_title} 评论",
                _clean_text(comment.get("body")),
                str(comment.get("html_url") or issue_url),
                _actor(comment.get("user")),
                updated_at,
                now,
            )
        )

    for comment in review_comments:
        updated_at = str(comment.get("updated_at") or comment.get("created_at") or "")
        if not _is_at_or_after(updated_at, cutoff):
            continue
        pull_url = str(comment.get("pull_request_url") or "")
        number = pull_url.rsplit("/", 1)[-1]
        parent = recent_issue_numbers.get(number)
        parent_title = _issue_title(parent) if parent else f"#{number}"
        comment_id = str(comment.get("id") or "")
        path = _clean_text(comment.get("path"), 300)
        body = _clean_text(comment.get("body"))
        if path:
            body = f"文件：{path}；{body}"
        events.append(
            _make_event(
                source_id,
                f"review-comment:{comment_id}:{updated_at}",
                "pull_request_review_comment",
                f"PR {parent_title} 行内评审评论",
                body,
                str(comment.get("html_url") or pull_url),
                _actor(comment.get("user")),
                updated_at,
                now,
            )
        )

    if kind == "reviews":
        pull_request = parent_issue
        reviews = rows
        for review in reviews:
            submitted_at = str(review.get("submitted_at") or "")
            if not submitted_at or not _is_at_or_after(submitted_at, cutoff):
                continue
            review_id = str(review.get("id") or "")
            state = str(review.get("state") or "已提交")
            events.append(
                _make_event(
                    source_id,
                    f"review:{review_id}:{submitted_at}",
                    "pull_request_review",
                    f"PR {_issue_title(pull_request)} · {state} 评审",
                    _clean_text(review.get("body")),
                    str(review.get("html_url") or _issue_url(repository_url, pull_request)),
                    _actor(review.get("user")),
                    submitted_at,
                    now,
                )
            )

    for commit in commits:
        details = _as_dict(commit.get("commit"))
        author = _as_dict(details.get("author"))
        committer = _as_dict(details.get("committer"))
        occurred_at = str(author.get("date") or committer.get("date") or "")
        if not _is_at_or_after(occurred_at, cutoff):
            continue
        sha = str(commit.get("sha") or "")
        message = _clean_text(details.get("message"), 1000)
        title = message.split("\n", 1)[0] if message else sha[:12]
        events.append(
            _make_event(
                source_id,
                f"commit:{sha}",
                "commit",
                title,
                message,
                str(commit.get("html_url") or f"{repository_url}/commit/{sha}"),
                _actor(commit.get("author")) or str(author.get("name") or "") or None,
                occurred_at,
                now,
            )
        )
    if kind == "timeline":
        return _timeline_events(rows, parent_issue, source_id, repository_url, cutoff, now)
    return events


def _timeline_events(
    timeline: list[dict[str, object]], issue: dict[str, object], source_id: str,
    repository_url: str, cutoff: datetime, now: datetime,
) -> list[ActivityEvent]:
    number = issue["number"]
    results: list[ActivityEvent] = []
    pr = isinstance(issue.get("pull_request"), dict)
    prefix = "PR" if pr else "Issue"
    for event in timeline:
        event_name = str(event.get("event") or "activity")
        # PR 评审已从 reviews 接口采集，避免和 timeline 的 reviewed 事件重复。
        if event_name in {"commented", "reviewed"}:
            continue
        occurred_at = str(event.get("created_at") or "")
        parsed = _parse_timestamp(occurred_at, now)
        if not _is_at_or_after(occurred_at, cutoff):
            continue
        event_id = str(event.get("id") or f"{number}:{event_name}:{occurred_at}")
        actor = _actor(event.get("actor")) or _actor(event.get("user"))
        details: list[str] = []
        for field in ("label", "milestone", "assignee", "rename", "dismissed_review"):
            value = event.get(field)
            if isinstance(value, dict):
                candidate = value.get("name") or value.get("login") or value.get("to")
                if candidate:
                    details.append(f"{field}: {candidate}")
            elif isinstance(value, str) and value:
                details.append(f"{field}: {value}")
        event_url = str(event.get("html_url") or f"{repository_url}/issues/{number}")
        results.append(
            _make_event(
                source_id,
                f"timeline:{event_id}",
                f"timeline_{event_name}",
                f"{prefix} {_issue_title(issue)} · {event_name}",
                "；".join(details),
                event_url,
                actor,
                occurred_at,
                parsed,
            )
        )
    return results


def _detail_jobs(repository_path: str, issues: dict[str, dict[str, object]]):
    for number, issue in issues.items():
        parent = {"number": int(number), "title": issue.get("title")}
        is_pr = isinstance(issue.get("pull_request"), dict)
        if is_pr:
            parent["pull_request"] = {}
        context = json.dumps(parent, ensure_ascii=False)
        yield "timeline", _api_url(f"{repository_path}/issues/{number}/timeline") + "?per_page=100", context
        if is_pr:
            yield "reviews", _api_url(f"{repository_path}/pulls/{number}/reviews") + "?per_page=100", context


async def _collect_api_events(
    client: httpx.AsyncClient,
    headers: dict[str, str],
    source_id: str,
    owner: str,
    repository: str,
    cutoff: datetime,
    now: datetime,
    *,
    initial: bool = False,
    pending: list[tuple[str, str, str]],
) -> tuple[list[ActivityEvent], str]:
    repository_path = f"repos/{owner}/{repository}"
    repository_url = f"https://github.com/{owner}/{repository}"
    repository_data = await _get_object(client, _api_url(repository_path), headers)
    default_branch = str(repository_data.get("default_branch") or "").strip()
    if not default_branch:
        raise GitHubActivityError("GitHub 仓库没有可读取的默认分支。")

    cutoff_iso = _iso_utc(cutoff)
    recent: dict[str, dict[str, object]] = {}
    events: list[ActivityEvent] = []
    updated = {"since": cutoff_iso, "per_page": 100, "sort": "updated", "direction": "desc"}
    for kind, path, params in [
        ("issues", "issues", {**updated, "state": "all"}),
        ("comments", "issues/comments", updated),
        ("review_comments", "pulls/comments", updated),
        ("commits", "commits", {"sha": default_branch, "since": cutoff_iso, "per_page": 100}),
    ]:
        rows = await _get_list(
            client, _api_url(f"{repository_path}/{path}"), headers, params,
            first_page_only=initial, continuation=(pending, kind, "{}"),
        )
        events.extend(_page_events(kind, rows, source_id, repository_url, cutoff, now, recent, {}))

    for kind, url, context in _detail_jobs(repository_path, recent):
        if len(recent) > 20:
            pending.append((kind, url, context))
            continue
        rows = await _get_list(
            client, url, headers, allow_missing=True, first_page_only=True,
            continuation=(pending, kind, context),
        )
        events.extend(_page_events(kind, rows, source_id, repository_url, cutoff, now, recent, json.loads(context)))
    return events, default_branch


def _fingerprint(events: list[dict[str, object]]) -> str:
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


async def collect_github_activity(source_id: str, source_url: str) -> int:
    """增量采集公开仓库活动；保留原有整数返回约定。"""
    new_events, _ = await collect_github_activity_with_history(source_id, source_url)
    return new_events


async def collect_github_activity_with_history(source_id: str, source_url: str) -> tuple[int, int]:
    """首次同步回顾最近 7 天动态，并将历史日卡片与新动态分开计数。"""
    owner, repository = _repo_from_source_url(source_url)
    sync_started = _now_utc()
    sync_started_iso = _iso_utc(sync_started)
    initial_cursor = _iso_utc(sync_started - timedelta(days=7))
    state = await asyncio.to_thread(db.get_or_create_github_activity_state, source_id, initial_cursor)
    source = await asyncio.to_thread(db.get_source, source_id)
    source_created_at = str(source.get("created_at") or "") if source else ""
    subscribed_at = _iso_utc(_parse_timestamp(source_created_at, sync_started)) if source_created_at else ""
    cursor_at = _parse_timestamp(str(state.get("cursor_at") or ""), sync_started)
    history_loaded = bool(state.get("history_loaded"))
    query_since = (
        cursor_at - timedelta(seconds=5)
        if history_loaded
        else min(cursor_at, sync_started - timedelta(days=7))
    )
    try:
        token = await asyncio.to_thread(provider_credentials.get_provider_secret, "github")
    except (OSError, RuntimeError, ValueError) as error:
        logger.warning(f"读取 GitHub 凭据失败，改用公开 API source_id={source_id} error={type(error).__name__}")
        token = None

    pending: list[tuple[str, str, str]] = []
    headers = _headers(token)
    async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT_SECONDS, follow_redirects=True) as client:
        events, default_branch = await _collect_api_events(
            client,
            headers,
            source_id,
            owner,
            repository,
            query_since,
            sync_started,
            initial=not history_loaded,
            pending=pending,
        )

    if history_loaded:
        for release in await asyncio.to_thread(
            db.list_github_release_activity,
            source_id,
            _iso_utc(query_since),
        ):
            occurred_at = str(release.get("occurred_at") or "")
            if not _is_at_or_after(occurred_at, query_since):
                continue
            events.append(
                _make_event(
                    source_id,
                    str(release.get("event_key") or release.get("id") or "release"),
                    "release",
                    str(release.get("title") or "GitHub Release"),
                    str(release.get("body") or ""),
                    str(release.get("url") or "") or None,
                    str(release.get("actor") or "GitHub"),
                    occurred_at,
                    sync_started,
                )
            )

    inserted = await asyncio.to_thread(
        db.save_github_activity_batch,
        source_id,
        events,
        sync_started_iso,
        default_branch,
        _iso_utc(_now_utc()),
        False,
        True,
        subscribed_at or None,
        pending=pending, since_at=_iso_utc(query_since),
    )
    days = 0 if history_loaded else await _update_history(source_id, owner, repository, sync_started)
    return inserted, days


async def _update_history(source_id, owner, repository, sync_started, changed_days=None):
    historical_days = 0
    if changed_days is None or changed_days:
        generated_at = _iso_utc(_now_utc())
        before_day = (sync_started.astimezone().date() + timedelta(days=1)).isoformat()
        days = changed_days or await asyncio.to_thread(
            db.list_github_historical_activity_days,
            source_id,
            before_day,
        )
        for local_day in days:
            day_events = await asyncio.to_thread(
                db.list_github_activity_day_events,
                source_id,
                local_day,
            )
            if (
                not day_events
                or any(not bool(event.get("is_historical")) for event in day_events)
                or _fingerprint(day_events) == await asyncio.to_thread(
                    db.get_github_activity_digest_fingerprint,
                    source_id,
                    local_day,
                )
            ):
                continue
            fingerprint = _fingerprint(day_events)
            latest_event = max(day_events, key=lambda event: str(event.get("occurred_at") or ""))
            await asyncio.to_thread(
                db.save_github_activity_digest,
                source_id,
                local_day,
                fingerprint,
                {
                    "id": uuid.uuid4().hex,
                    "title": f"{owner}/{repository} · 订阅前项目动态 · {local_day}",
                    "content": (
                        f"订阅时回顾到 {len(day_events)} 条近期项目动态。"
                        "展开下方列表可查看对应的提交、Issue、PR 和讨论。"
                    ),
                    "url": f"https://github.com/{owner}/{repository}/activity",
                    "author": "GitHub",
                    "published_at": str(latest_event.get("occurred_at") or generated_at),
                },
                generated_at,
                True,
            )
            historical_days += 1
    return historical_days

async def backfill_one(client: httpx.AsyncClient, headers: dict[str, str]) -> bool:
    """Consume one persisted page. Return False when idle or throttled."""
    now = _now_utc()
    job = await asyncio.to_thread(db.next_github_backfill, int(now.timestamp()))
    if not job:
        return False
    job_id = int(job["id"])
    source_id = str(job["source_id"])
    kind, url, context = (str(job[k]) for k in ("kind", "url", "context"))
    try:
        owner, repository = _repo_from_source_url(str(job["source_url"]))
        cutoff = _parse_timestamp(str(job["since_at"]), now)
        until = _parse_timestamp(str(job["until_at"]), now)
        rows, response = await _get_json(client, url, headers, allow_missing=kind in {"timeline", "reviews"})
        if not isinstance(rows, list):
            raise GitHubActivityError("GitHub 返回的动态列表格式无效。")
        recent = {}
        events = _page_events(
            kind, [r for r in rows if isinstance(r, dict)], source_id,
            f"https://github.com/{owner}/{repository}", cutoff, until, recent, json.loads(context),
        )
        events = [e for e in events if _parse_timestamp(e["occurred_at"], now) <= until]
        pending = []
        link = response.links.get("next", {}).get("url")
        if link:
            if link == url:
                raise GitHubActivityError("GitHub 返回重复的分页地址。")
            pending.append((kind, link, context))
        pending.extend(_detail_jobs(f"repos/{owner}/{repository}", recent))
        await asyncio.to_thread(
            db.save_github_activity_batch, source_id, events, str(job["until_at"]), "", _iso_utc(now),
            historical_before=str(job["subscribed_at"]), completed_job=job_id,
            pending=pending, since_at=str(job["since_at"]),
        )
        await _update_history(source_id, owner, repository, until, {e["local_day"] for e in events})
        remaining = response.headers.get("X-RateLimit-Remaining", "")
        if remaining.isdigit() and int(remaining) <= 10:
            await asyncio.to_thread(db.delay_github_backfill, job_id, GitHubRateLimit(response).retry_at, True)
            return False
        return True
    except GitHubRateLimit as error:
        await asyncio.to_thread(db.delay_github_backfill, job_id, error.retry_at, True)
        return False
    except Exception as error:
        delay = min(3600, 60 * 2 ** min(6, int(job["attempts"])))
        await asyncio.to_thread(db.delay_github_backfill, job_id, int(now.timestamp()) + delay, False)
        logger.warning(f"GitHub 历史同步稍后重试 job={job_id} error={type(error).__name__}")
        return False


async def run_backfill() -> None:
    while True:
        await asyncio.sleep(30)
        try:
            if not await asyncio.to_thread(db.next_github_backfill, int(_now_utc().timestamp())):
                continue
            token = await asyncio.to_thread(provider_credentials.get_provider_secret, "github")
            async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT_SECONDS, follow_redirects=True) as client:
                for _ in range(3):
                    if not await backfill_one(client, _headers(token)):
                        break
                    await asyncio.sleep(1)
        except Exception as error:
            logger.warning(f"GitHub 历史任务等待重试 error={type(error).__name__}")
