"""访问日志应保留错误定位信息，避免写出书签、页面地址或会话标识。"""
import unittest
from unittest.mock import patch

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from main import app
from services.request_log import RequestLogMiddleware


class RequestLogTests(unittest.TestCase):
    def test_success_and_unmatched_paths_do_not_disclose_request(self) -> None:
        # 不触发实际后端的生命周期，避免启动采集或读写配置。
        client = TestClient(app)
        self.addCleanup(client.close)
        with patch("services.request_log.logger") as log:
            self.assertEqual(client.get("/?session=private-test").status_code, 200)
            log.warning.assert_not_called()
            self.assertEqual(client.get("/private-test?title=private-test").status_code, 404)
            log.warning.assert_called_once()
            message = self._message(log.warning.call_args.args)
            self.assertIn("404", message)
            self.assertNotIn("private-test", message)

    def test_only_template_and_status_are_logged(self) -> None:
        sample = FastAPI()
        sample.add_middleware(RequestLogMiddleware)

        @sample.post("/workspaces/{key}/{revision}/auto")
        def conflict(key: str, revision: int) -> None:
            raise HTTPException(409, detail=f"conflict {key} {revision}")

        with patch("services.request_log.logger") as log, TestClient(sample) as client:
            response = client.post(
                "/workspaces/private-test/39176/auto?instance=private-test",
                headers={"Authorization": "Bearer private-test"},
                json={"title": "private-test"},
            )
            self.assertEqual(response.status_code, 409)
            self.assertEqual(response.json()["detail"], "conflict private-test 39176")
            log.warning.assert_called_once()
            message = self._message(log.warning.call_args.args)
            self.assertIn("POST /workspaces/{key}/{revision}/auto", message)
            self.assertIn("409", message)
            self.assertNotIn("private-test", message)
            self.assertNotIn("39176", message)

    @staticmethod
    def _message(args: tuple[object, ...]) -> str:
        return str(args[0]).format(*args[1:])
