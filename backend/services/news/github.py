"""GitHub Star 列表读取服务。"""

from typing import TypedDict

import httpx


GRAPHQL_URL = "https://api.github.com/graphql"
MAX_REPOSITORIES = 2000
REQUEST_TIMEOUT_SECONDS = 20.0

_STARRED_QUERY = """
query TabKeepStarred($cursor: String) {
  viewer {
    login
    starredRepositories(first: 100, after: $cursor, orderBy: {field: STARRED_AT, direction: DESC}) {
      nodes {
        nameWithOwner
        description
        url
        isPrivate
        isArchived
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
}
"""


class StarredRepository(TypedDict):
    fullName: str
    description: str | None
    url: str
    isPrivate: bool
    isArchived: bool


class GitHubStarError(RuntimeError):
    """不包含凭据的 GitHub Star 列表错误。"""

    def __init__(self, message: str, status_code: int = 502) -> None:
        super().__init__(message)
        self.status_code = status_code


def _as_dict(value: object) -> dict[str, object]:
    if isinstance(value, dict):
        return value
    return {}


async def list_starred_repositories(
    token: str,
) -> tuple[str, list[StarredRepository], bool]:
    """用临时令牌分页读取当前账号的 Star 列表。"""
    clean_token = token.strip()
    if not clean_token:
        raise GitHubStarError("请输入 GitHub Token。", 422)
    if len(clean_token) > 500 or any(character.isspace() for character in clean_token):
        raise GitHubStarError("GitHub Token 格式无效。", 422)

    headers = {
        "Authorization": f"Bearer {clean_token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2026-03-10",
        "User-Agent": "TabKeep/1.0",
    }
    repositories: list[StarredRepository] = []
    cursor: str | None = None
    viewer_login = ""
    truncated = False

    async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT_SECONDS) as client:
        while True:
            try:
                response = await client.post(
                    GRAPHQL_URL,
                    headers=headers,
                    json={"query": _STARRED_QUERY, "variables": {"cursor": cursor}},
                )
            except httpx.TimeoutException as error:
                raise GitHubStarError("连接 GitHub 超时，请稍后重试。", 504) from error
            except httpx.HTTPError as error:
                raise GitHubStarError("暂时无法连接 GitHub，请检查网络后重试。", 502) from error

            if response.status_code == 401:
                raise GitHubStarError("GitHub Token 无效或已过期，请检查后重试。", 401)
            if response.status_code == 403:
                if response.headers.get("X-RateLimit-Remaining") == "0":
                    raise GitHubStarError("GitHub API 暂时限流，请稍后重试。", 429)
                raise GitHubStarError("GitHub 拒绝了请求，请检查 Token 的账号读取权限或组织策略。", 403)
            if response.status_code == 429:
                raise GitHubStarError("GitHub API 暂时限流，请稍后重试。", 429)
            if response.is_error:
                raise GitHubStarError(f"GitHub API 返回 HTTP {response.status_code}。", 502)

            try:
                payload = _as_dict(response.json())
            except ValueError as error:
                raise GitHubStarError("GitHub 返回了无法识别的响应。", 502) from error

            errors = payload.get("errors")
            if isinstance(errors, list) and errors:
                first_error = _as_dict(errors[0])
                message = str(first_error.get("message") or "").lower()
                if "rate limit" in message or "secondary rate" in message:
                    raise GitHubStarError("GitHub API 暂时限流，请稍后重试。", 429)
                if "resource not accessible" in message or "insufficient" in message or "forbidden" in message:
                    raise GitHubStarError(
                        "此 Token 无法读取 Star 列表，请为账号权限 Starring 开启只读权限后重试。",
                        403,
                    )
                raise GitHubStarError("读取 GitHub Star 列表失败，请确认 Token 后重试。", 502)

            data = _as_dict(payload.get("data"))
            viewer = _as_dict(data.get("viewer"))
            connection = _as_dict(viewer.get("starredRepositories"))
            if not viewer or not connection:
                raise GitHubStarError("GitHub 没有返回当前账号的 Star 列表。", 502)

            viewer_login = str(viewer.get("login") or viewer_login)
            nodes = connection.get("nodes")
            if isinstance(nodes, list):
                for value in nodes:
                    node = _as_dict(value)
                    full_name = str(node.get("nameWithOwner") or "").strip()
                    repository_url = str(node.get("url") or "").strip()
                    if not full_name or not repository_url:
                        continue
                    description_value = node.get("description")
                    repositories.append(
                        {
                            "fullName": full_name,
                            "description": str(description_value) if description_value is not None else None,
                            "url": repository_url,
                            "isPrivate": bool(node.get("isPrivate")),
                            "isArchived": bool(node.get("isArchived")),
                        }
                    )
                    if len(repositories) >= MAX_REPOSITORIES:
                        break

            page_info = _as_dict(connection.get("pageInfo"))
            has_next_page = bool(page_info.get("hasNextPage"))
            if len(repositories) >= MAX_REPOSITORIES and has_next_page:
                truncated = True
                break
            if not has_next_page:
                break

            next_cursor = page_info.get("endCursor")
            if not isinstance(next_cursor, str) or not next_cursor:
                raise GitHubStarError("GitHub Star 列表分页信息不完整，请稍后重试。", 502)
            cursor = next_cursor

    return viewer_login, repositories, truncated
