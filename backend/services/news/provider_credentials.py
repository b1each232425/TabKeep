"""为资讯来源保存本机 API 凭据。"""

import os

from services.news.xiaoheihe_auth import WindowsCredentialVault


_SUPPORTED_PROVIDERS = {"github", "civitai", "huggingface"}


def _vault() -> WindowsCredentialVault:
    return WindowsCredentialVault()


def get_provider_secret(provider: str) -> str | None:
    if provider not in _SUPPORTED_PROVIDERS:
        raise ValueError("不支持的资讯服务凭据")
    if os.name != "nt":
        return None
    return _vault().load_provider_secret(provider)


def save_provider_secret(provider: str, secret: str) -> None:
    if provider not in _SUPPORTED_PROVIDERS:
        raise ValueError("不支持的资讯服务凭据")
    if os.name != "nt":
        raise RuntimeError("资讯服务凭据安全保存目前仅支持 Windows")
    _vault().save_provider_secret(provider, secret)


def delete_provider_secret(provider: str) -> bool:
    if provider not in _SUPPORTED_PROVIDERS:
        raise ValueError("不支持的资讯服务凭据")
    if os.name != "nt":
        return False
    return _vault().delete_provider_secret(provider)


def provider_secret_is_saved(provider: str) -> bool:
    return get_provider_secret(provider) is not None
