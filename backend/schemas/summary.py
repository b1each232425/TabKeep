"""网页摘要模板选项。"""

from typing import Literal

from pydantic import BaseModel, Field


SummarySection = Literal[
    "key_excerpts",
    "reusable_points",
    "limitations",
    "review_questions",
    "images",
]
SummaryIntent = Literal["overview", "learning", "practical"]

DEFAULT_SUMMARY_OUTPUT_TEMPLATE = """{% if title %}
# {{title}}
{% endif %}

{% if url %}
> 来源：[{{domain}}]({{url}}) · {{date}}
{% endif %}

## {{topic_heading}}

{{problem}}

## {{summary_heading}}

{{summary}}

{% if key_excerpts %}
## {{key_excerpts_heading}}

{{key_excerpts_markdown}}
{% endif %}

{% if reusable_points %}
## {{reusable_points_heading}}

{{reusable_points_markdown}}
{% endif %}

{% if limitations %}
## {{limitations_heading}}

{{limitations_markdown}}
{% endif %}

{% if review_questions %}
## {{review_questions_heading}}

{{review_questions_markdown}}
{% endif %}

{% if images %}
## {{images_heading}}

{{images_markdown}}
{% endif %}"""


class SummaryTemplateOptions(BaseModel):
    intent: SummaryIntent = "learning"
    length: Literal["short", "standard", "detailed"] = "standard"
    language: Literal["zh-CN", "en"] = "zh-CN"
    # 未指定模板的旧调用方继续使用完整章节,兼容既有摘要格式。
    include_sections: list[SummarySection] = Field(
        default_factory=lambda: [
            "key_excerpts",
            "reusable_points",
            "limitations",
            "review_questions",
            "images",
        ]
    )
    preserve_technical_details: bool = True
    output_template: str = Field(
        default=DEFAULT_SUMMARY_OUTPUT_TEMPLATE,
        min_length=1,
        max_length=8000,
    )


class SummarizeRequest(BaseModel):
    title: str
    url: str
    content: str
    template: SummaryTemplateOptions | None = None


class SummaryTemplateConfigResponse(BaseModel):
    template: SummaryTemplateOptions
    configured: bool


class SummarizeResponse(BaseModel):
    ok: bool
    summary_markdown: str | None = None
    error: str | None = None
