"""资讯自动处理共用桌面端的模型设置。"""

from services import storage
from services.knowledge.embeddings import embedding_config_ready
from services.news import agent, db


def models_ready() -> bool:
    return agent._is_model_configured(storage.get_model_config()) and embedding_config_ready(
        storage.get_knowledge_config().embedding
    )


def sync() -> None:
    if db.get_db_path().is_file():
        db.sync_model_policy(models_ready())
