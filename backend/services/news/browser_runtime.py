"""仅在平台使用浏览器或需要辨认其异常时加载自动化驱动。"""
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from playwright.async_api import PlaywrightContextManager


def async_playwright() -> "PlaywrightContextManager":
    from playwright.async_api import async_playwright as create
    return create()


def browser_timeout() -> type[Exception]:
    from playwright.async_api import TimeoutError as BrowserTimeout
    return BrowserTimeout
