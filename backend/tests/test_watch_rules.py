"""在模拟列表上同时验证规则规划、提取和变化判断。"""
import asyncio
import json
import sqlite3
import unittest
from unittest.mock import AsyncMock, patch

from schemas.config import ModelConfig
from services.news import monitors, watch_rules


class WatchRuleTests(unittest.TestCase):
    url = "https://example.org/"

    def test_visual_choice_requires_matching_number_and_value(self) -> None:
        # 640 × 88 的空白 PNG，仅测试请求约束和回复校验。
        image = ("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAoAAAABYAQAAAABNRHvl"
                 "AAAAHklEQVR4nO3BMQEAAADCoPVPbQ0PoAAAAAAAAIB3AxvYAAHezFqCAAAAAElFTkSuQmCC")
        req = monitors.MetricImage(field="field:浏览量", image=image, values=["12", "1,200"])
        model = AsyncMock()
        config = ModelConfig(model="test", baseURL=self.url, apiKey="test")
        with patch.object(monitors.storage, "get_model_config", return_value=config), \
             patch.object(monitors, "chat_completion", model):
            for answer, index in [
                ({"number": 2, "value": "1200"}, 1), ({"number": 2, "value": "12"}, None),
                ({"number": True, "value": "12"}, None), ({"number": 3, "value": "12"}, None),
                ({"number": None}, None), ({"selector": "body"}, None),
            ]:
                model.return_value = json.dumps(answer)
                self.assertEqual(asyncio.run(monitors.identify_metric(req)).index, index)
            self.assertEqual(model.await_args.args[1][1]["content"][1]["image_url"]["url"], image)
            pair = monitors.MetricImage(field="field:浏览量", rows=2, values=["12", "1,200", "4", "13万"],
                image="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAoAAAACwAQAAAAC3U+IKAAAAJUlEQVR4nO3B"
                      "MQEAAADCoPVPbQhfoAAAAAAAAAAAAAAAAACATgM3sAABJpjYRwAAAABJRU5ErkJggg==")
            first = {"number": 2, "value": "1200"}
            for matches, index in [
                ([first, {"number": 4, "value": "13万"}], 1),
                ([first, {"number": 3, "value": "4"}], None),
                ([first, {"number": 4, "value": "13"}], None),
                ([first, first], None), ([first], None),
            ]:
                model.return_value = json.dumps({"matches": matches})
                self.assertEqual(asyncio.run(monitors.identify_metric(pair)).index, index)
            model.reset_mock()
            for bad in ({"image": self.url}, {"image": "data:image/png;base64,AA=="},
                        {"values": ["1", "2", "3"]}, {"field": "任意内容"}):
                with self.assertRaises(monitors.HTTPException) as error:
                    asyncio.run(monitors.identify_metric(req.model_copy(update=bad)))
                self.assertEqual(error.exception.status_code, 400)
            model.assert_not_awaited()
            model.side_effect = TimeoutError()
            with self.assertRaises(monitors.HTTPException) as error:
                asyncio.run(monitors.identify_metric(req))
            self.assertEqual(error.exception.status_code, 502)

    def plan(self, markup: str, intent: str, *answers: dict) -> dict:
        model = AsyncMock(side_effect=[json.dumps({"scope_id": "list-0", "mode": "list", **answer})
                                       for answer in answers])
        config = ModelConfig(model="test", baseURL=self.url, apiKey="test")
        request = monitors.PlanRequest(url=self.url, intent=intent)
        with patch.object(monitors.storage, "get_model_config", return_value=config), \
             patch.object(monitors, "chat_completion", model):
            result = asyncio.run(monitors._plan(request, None, (markup.encode(), self.url)))
        self.assertEqual(model.await_count, len(answers))
        return result

    def changes(self, result: dict, markup: str) -> list[dict]:
        cfg = monitors.Config(url=self.url, intelligent=True, mode="list", list_rule=result["list_rule"],
                              list_fields=result["list_fields"])
        after = monitors.extract(cfg, (markup, self.url))
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.execute("CREATE TABLE watch_seen(source,key,PRIMARY KEY(source,key))")
        list(monitors.unseen(db, "test", result["rows"]))
        return monitors.intelligent_changes(db, "test", cfg, result["rows"], after)

    def test_alternating_styles_and_pinned_row(self) -> None:
        def page(start: int) -> str:
            styles = ["pinned", "odd", "even", "odd", "even"]
            return "<body><ul>" + "".join(
                f'<li class="row {style}"><a href="/{i}">Entry {i}</a></li>'
                for i, style in enumerate(styles, start)) + "</ul></body>"
        result = self.plan(page(1), "关注榜单新增", {"title_column": "c0"})
        self.assertEqual(len(result["rows"]), 5)
        self.assertEqual([e["title"] for e in self.changes(result, page(0))], ["Entry 0"])

    def test_retry_mixed_title_and_keep_article_metrics(self) -> None:
        raw = "<body>" + "".join(
            f'<article><a href="/{x}"><p>{x}</p><p>London</p></a>'
            '<footer><a title="comments" href="#comments">12</a></footer></article>'
            for x in ("Alpha", "Beta")) + "<footer>Copyright</footer></body>"
        result = self.plan(raw, "关注标题和评论数变化", {"title_column": "c0"},
                           {"title_column": "c1", "field_columns": {"comments": "c3"},
                            "list_fields": ["title", "comments"]})
        self.assertEqual(result["rows"][0]["url"], self.url + "Alpha")
        self.assertEqual(self.changes(result, raw.replace("London", "Paris")), [])
        self.assertEqual(len(self.changes(result, raw.replace(">12<", ">13<"))), 2)
        self.assertEqual(self.changes(result, raw.replace(">Alpha<", ">New<"))[0]["event_type"], "item_changed")

    def test_missing_metric_rechecked_and_reported(self) -> None:
        markup = '<body><ul><li><a href="/1">A</a></li><li><a href="/2">B</a></li></ul></body>'
        answer = {"title_column": "c0", "list_fields": ["new_item"]}
        result = self.plan(markup, "关注新增和下载次数，忽略评论数", answer, answer)
        self.assertIn("未识别到下载次数", result["reason"])
        self.assertNotIn("评论数", result["reason"])

    def test_bookmark_quantity_retries_title_only_plan(self) -> None:
        markup = '<body><ul><li><a href="/1">A</a><span>8</span></li><li><a href="/2">B</a><span>9</span></li></ul></body>'
        result = self.plan(markup, "作品 B 的收藏量超过10", {"title_column": "c0", "list_fields": ["title"]},
                           {"title_column": "c0", "field_columns": {"field:收藏量": "c1"}})
        self.assertEqual(result["list_fields"], ["bookmarks"])
        self.assertEqual(result["rows"][1]["bookmarks"], "9")
        self.assertNotIn("未识别", result["reason"])

    def test_icon_corrects_page_count_instead_of_views(self) -> None:
        markup = "<body><ul>" + "".join(
            f'<li><a href="/{n}">Work {n}</a><div><svg aria-label="pages"></svg><span>2</span></div>'
            f'<div><svg><use href="#icon-eye"></use></svg><span>{n}</span></div></li>'
            for n in (11, 14, 17)) + "</ul></body>"
        result = self.plan(markup, "Work 14 的浏览量超过10",
                           {"title_column": "c0", "field_columns": {"field:浏览量": "c1"}})
        self.assertEqual(result["rows"][1]["field:浏览量"], "14")
        self.assertEqual(result["metric_choices"], {})
        self.assertEqual(self.changes(result, markup.replace(">2<", ">3<")), [])
        self.assertIn("14 → 19", self.changes(result, markup.replace(">14<", ">19<"))[0]["content"])

    def test_anonymous_counters_require_selection_before_save(self) -> None:
        markup = "<body><ul>" + "".join(
            f'<li><a href="/{n}">Work {n}</a><span>2</span><span>{n}</span></li>'
            for n in (11, 14, 17)) + "</ul></body>"
        result = self.plan(markup, "Work 14 的浏览量超过10",
                           {"title_column": "c0", "field_columns": {"field:浏览量": "c1"}})
        choices = result["metric_choices"]["field:浏览量"]
        self.assertEqual([option["values"] for option in choices], [["2", "2"], ["11", "14"]])
        cfg = monitors.Config(url=self.url, intelligent=True, mode="list", intent="浏览量超过10",
                              list_rule=result["list_rule"], list_fields=result["list_fields"])
        with self.assertRaises(monitors.HTTPException) as exc:
            monitors.create(monitors.Setup(config=cfg, rows=result["rows"]))
        self.assertIn("核对", exc.exception.detail)
        cfg.list_rule.metrics["field:浏览量"] = watch_rules.Column(**{**choices[1]["column"], "basis":"user"})
        self.assertEqual(monitors.extract(cfg, (markup, self.url))[1]["field:浏览量"], "14")

    def test_counter_wrappers_and_icon_precedence(self) -> None:
        markup = '<body><ul>' + ''.join(
            f'<li><a href="/{n}">Entry {n}</a><a href="#count" class="comments">'
            f'<svg aria-label="eye"></svg><span class="comment-count">{n}</span></a>'
            f'<span class="likes">{n}</span></li>' for n in range(10, 14)) + '</ul></body>'
        result = self.plan(markup, "只看浏览量", {"title_column": "c0", "list_fields": ["title"],
                          "field_columns": {"field:浏览量": "c1"}})
        self.assertEqual(result["metric_choices"], {})
        self.assertEqual(result["list_fields"], ["field:浏览量"])
        self.assertEqual(result["rows"][2]["field:浏览量"], "12")
        self.assertEqual(self.changes(result, markup.replace('likes">12', 'likes">45')), [])

    def test_align_read_counts_across_state_classes(self) -> None:
        def page(offset: int) -> str:
            return '<body><ul>' + ''.join(
                f'<li><a href="/{n}">Post {n}</a><div class="stat"><span>4</span>投票</div>'
                f'<div class="stat {("muted" if (n+offset)%2 else "active")}"><span>{n}</span>回答</div>'
                f'<div class="stat muted"><span>{n+100}</span>阅读</div></li>'
                for n in range(8)) + '</ul></body>'
        result = self.plan(page(0), "浏览量变化", {"title_column": "c0", "field_columns": {"field:浏览量": "c1"}})
        self.assertFalse(result["metric_choices"])
        self.assertEqual([row["field:浏览量"] for row in result["rows"]], [str(n+100) for n in range(8)])
        self.assertEqual(self.changes(result, page(1)), [])

    def test_another_table_record_is_not_metadata(self) -> None:
        markup = '<table><tbody>' + ''.join(
            f'<tr class="topic state{n}"><td><a href="/{n}">Topic {n}</a></td>'
            f'<td class="views"><span>{n}</span></td></tr>' for n in range(10, 14)) + '</tbody></table>'
        pattern = watch_rules.browser_patterns(markup, "selected")[0]
        self.assertFalse(any(c.adjacent for c in pattern.columns.values()))
        self.assertEqual(len(watch_rules.counter_options(pattern, pattern.columns["c0"], "浏览量")), 1)

    def test_nested_cards_keep_title_and_counter_together(self) -> None:
        markup = '<main>' + ''.join(
            f'<div><article class="entry"><a href="/{n}">Item {n}</a>'
            f'<span class="comments">{n}</span></article></div>' for n in range(3)) + '</main>'
        pattern = next(p for p in watch_rules.browser_patterns(markup, "s") if p.item == "article.entry")
        self.assertTrue(pattern.nested)
        rule = watch_rules.compile_rule(pattern, {"title_column": "c0", "field_columns": {"comments": "c1"}})
        rows = watch_rules.extract(pattern.items[0].parent.parent, self.url, rule)
        self.assertEqual([row["comments"] for row in rows], ["0","1","2"])

    def test_table_sections_with_state_classes(self) -> None:
        pages = ''.join(f'<a href="?page={n}">{n}</a>' for n in (2,3,4,50))
        markup = '<table>' + ''.join(
            f'<tbody><tr><th class="{state}"><a href="/{i}">Topic {i}</a><span>{pages}</span></th>'
            f'<td><a href="#comments">{i}</a><em>{i+100}</em></td></tr></tbody>'
            for i, state in enumerate(["open","closed","new","open"])) + '</table>'
        pattern = next(p for p in watch_rules.browser_patterns(markup, "table") if p.item == "tbody")
        rule = watch_rules.compile_rule(pattern, {"title_column":"c0", "field_columns":{"field:浏览量":"c2"}})
        self.assertEqual(rule.metrics["field:浏览量"].basis, "pending")
        self.assertEqual(len(watch_rules.counter_options(pattern, rule.title, "浏览量")), 2)
        self.assertEqual([r["field:浏览量"] for r in watch_rules.extract(pattern.items[0].parent, self.url, rule)],
                         ["100","101","102","103"])

    def test_hidden_password_does_not_block_public_list(self) -> None:
        cfg = monitors.Config(url=self.url, selector="main", mode="text")
        markup = '<body><div hidden><input type="password"></div><main>Public list</main></body>'
        self.assertTrue(monitors.extract(cfg, (markup, self.url)))
        with self.assertRaises(monitors.HTTPException):
            monitors.extract(cfg, (markup.replace(" hidden", ""), self.url))

    def test_missing_browser_count_does_not_become_title_watch(self) -> None:
        request = monitors.PlanRequest(url=self.url, intent="只看浏览量", client="edge",
            candidates=[monitors.PlanCandidate(id="s", text="List", links=2)],
            structure='<ul><li><a href="/a">A</a></li><li><a href="/b">B</a></li></ul>')
        config = ModelConfig(model="test", baseURL=self.url, apiKey="test")
        answer = {"scope_id":"list-0", "mode":"list", "title_column":"c0", "list_fields":["title"]}
        model = AsyncMock(return_value=json.dumps(answer))
        with patch.object(monitors.storage, "get_model_config", return_value=config), \
             patch.object(monitors, "require_api_token"), patch.object(monitors, "chat_completion", model):
            with self.assertRaises(monitors.HTTPException) as exc:
                asyncio.run(monitors._plan(request, "test"))
        self.assertIn("数字", exc.exception.detail)

    def test_adjacent_title_uses_primary_link(self) -> None:
        raw = "<body><dl>" + "".join(
            f'<dt><a href="/{n}">ID {n}</a></dt><dd><div class="title"><span>Title:</span> Paper {n}</div></dd>'
            for n in range(3)) + "</dl></body>"
        result = self.plan(raw, "关注论文改名", {"title_column": "c1", "link_column": "c0", "title_prefix": "Title:"})
        self.assertEqual([row["text"] for row in result["rows"]], ["Paper 0", "Paper 1", "Paper 2"])
        self.assertEqual(self.changes(result, raw.replace("Paper 1", "New"))[0]["url"], self.url + "1")

    def test_table_number_uses_document_order_not_ranking(self) -> None:
        def table(size: int) -> str:
            return "<table><tr><th>Version</th><th>Release Date</th></tr>" + "".join(
                f"<tr><td>{n}</td><td>2025-01-0{n}</td></tr>" for n in range(1, size + 1)) + "</table>"
        raw = "<body>" + table(2) + table(4) + "</body>"
        result = self.plan(raw, "关注第一个版本表的发布日期", {
            "title_column": "c0", "field_columns": {"field:Release Date": "c1"}})
        self.assertEqual(len(result["rows"]), 2)
        self.assertNotIn("未识别", result["reason"])

    def test_legacy_rule_still_reads_title_link(self) -> None:
        cfg = monitors.Config(url=self.url, mode="list", intelligent=True,
                              list_rule={"parent": [], "item": "li", "title": {"path": ["a"]}})
        rows = monitors.extract(cfg, ('<body><li><a href="/old">Old</a></li></body>', self.url))
        self.assertEqual(rows[0]["url"], self.url + "old")

    def test_nested_versions_and_explicit_prefix(self) -> None:
        raw = '<main><p><a class="ver" href="/a">v1</a><a class="ver" href="/b">v2</a></p>' \
              '<section><a class="ver" href="/c">v2.1</a><a class="ver" href="/d">Index</a></section></main>'
        pattern = next(p for p in watch_rules.browser_patterns(raw, "selection") if p.nested)
        rule = watch_rules.compile_rule(pattern, {"title_column": "c0", "title_prefix": "v"}, "只看v开头的版本")
        self.assertEqual([r["text"] for r in watch_rules.extract(pattern.items[0].parent.parent, self.url, rule)],
                         ["v1", "v2", "v2.1"])
        with self.assertRaises(monitors.HTTPException):
            watch_rules.compile_rule(pattern, {"title_column": "c0", "title_prefix": "v2"}, "所有版本")
