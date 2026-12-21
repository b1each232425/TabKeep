"""合成浏览记录。相同字母表示期望属于同一主题，每组按时间顺序访问。"""
import sqlite3
import unittest
from contextlib import closing
from datetime import datetime, timedelta, timezone
from itertools import combinations

from services.history_recall import sessions


CASES = {
    "小黑盒同路径不同帖子": [
        ("A", "www.xiaoheihe.cn/app/bbs/link/012abc1234", "AI 能在几个月内复刻 GTA6 吗"),
        ("B", "www.xiaoheihe.cn/app/bbs/link/def4567890", "游戏队友的差距"),
        ("A", "www.xiaoheihe.cn/app/bbs/link/deadbeef1234", "GTA6 发布日期讨论"),
    ],
    "相同平台后缀": [
        ("A", "www.bilibili.com/video/BV1alpha", "如何养猫_哔哩哔哩_bilibili"),
        ("B", "www.bilibili.com/video/BV1beta", "音乐鉴赏_哔哩哔哩_bilibili"),
        ("C", "forum.test/threads/view/1", "电动汽车 - Example Community"),
        ("D", "forum.test/threads/view/2", "烘焙入门 - Example Community"),
    ],
    "同组织的不同仓库交替": [
        ("A", "github.com/example/notes", "example/notes · GitHub"),
        ("B", "github.com/example/camera", "example/camera · GitHub"),
        ("A", "github.com/example/notes/issues/1", "Bug report · example/notes"),
        ("B", "github.com/example/camera/issues/2", "Bug report · example/camera"),
    ],
    "同站技术主题交替": [
        ("A", "docs.test/thread", "Java 线程池原理"),
        ("B", "docs.test/plan", "SQL 查询优化"),
        ("A", "docs.test/queue", "Java 阻塞队列"),
        ("B", "docs.test/index", "SQL 索引原理"),
    ],
    "跨站调研与穿插访问": [
        ("A", "www.google.com/search?q=DeepSeek+API", "Google 搜索"),
        ("A", "api-docs.deepseek.com/guide", "DeepSeek API 使用指南"),
        ("B", "video.test/watch/14", "足球集锦"),
        ("A", "platform.deepseek.com/pricing", "DeepSeek 定价"),
    ],
    "中文主题跨站": [
        ("A", "search.test/1", "浏览器翻译插件推荐"),
        ("B", "search.test/2", "城市规划"),
        ("A", "guide.test/3", "浏览器翻译的实现方案"),
    ],
    "跨站公共路径与随机编号": [
        ("A", "one.test/articles/abcdef1234", "滑雪路线"),
        ("B", "two.test/articles/abcdef1234", "晚餐食谱"),
        ("A", "one.test/articles/abcdef1234", "滑雪路线"),
    ],
    "空标题及重复访问": [
        ("A", "forum.test/app/bbs/link/101", ""),
        ("B", "forum.test/app/bbs/link/102", ""),
        ("A", "forum.test/app/bbs/link/101", ""),
    ],
}


def predict(case: list[tuple[str, str, str]]) -> list[int]:
    with closing(sqlite3.connect(":memory:")) as db:
        db.row_factory = sqlite3.Row
        pages: dict[str, int] = {}
        start = datetime(2026, 1, 1, tzinfo=timezone.utc)
        rows = []
        for i, (_, url, title) in enumerate(case, 1):
            rows.append(db.execute("SELECT ? id, ? page, ? at, ? domain, ? url, ? title", (
                i, pages.setdefault(url, i), (start + timedelta(minutes=i)).isoformat(),
                url.split("/")[0], "https://" + url, title,
            )).fetchone())
        return [topic for _, _, topic in sessions.partition(rows)]


def evaluate() -> tuple[int, int, int, int]:
    joined = missed = same = different = 0
    for case in CASES.values():
        topics = predict(case)
        for i, j in combinations(range(len(case)), 2):
            if case[i][0] == case[j][0]:
                same += 1
                missed += topics[i] != topics[j]
            else:
                different += 1
                joined += topics[i] == topics[j]
    return joined, different, missed, same


class TopicTests(unittest.TestCase):
    def test_topics(self) -> None:
        for name, case in CASES.items():
            with self.subTest(name=name):
                roots: dict[str, int] = {}
                expected = [roots.setdefault(label, i) for i, (label, _, _) in enumerate(case, 1)]
                self.assertEqual(predict(case), expected)


if __name__ == "__main__":
    joined, different, missed, same = evaluate()
    print(f"误合并 {joined}/{different}，误拆分 {missed}/{same}")
    unittest.main()
