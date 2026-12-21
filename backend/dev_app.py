"""Development entry point. Release builds start main:app directly."""
from main import app
from services import llm
import dev_model_debug

app.include_router(dev_model_debug.router)
llm.observer = dev_model_debug.observe
