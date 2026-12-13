import { backendRequest } from "./client"

export type SummaryLength = "short" | "standard" | "detailed"
export type SummaryLanguage = "zh-CN" | "en"
export type SummaryIntent = "overview" | "learning" | "practical"
export type SummarySection =
  | "key_excerpts"
  | "reusable_points"
  | "limitations"
  | "review_questions"
  | "images"

export interface SummaryTemplateOptions {
  intent: SummaryIntent
  length: SummaryLength
  language: SummaryLanguage
  include_sections: SummarySection[]
  preserve_technical_details: boolean
  output_template: string
}

export interface SummaryTemplateConfig {
  template: SummaryTemplateOptions
  configured: boolean
}

export const DEFAULT_SUMMARY_OUTPUT_TEMPLATE = `{% if title %}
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
{% endif %}`

export const DEFAULT_SUMMARY_TEMPLATE: SummaryTemplateOptions = {
  intent: "learning",
  length: "standard",
  language: "zh-CN",
  include_sections: ["key_excerpts", "reusable_points", "limitations"],
  preserve_technical_details: true,
  output_template: DEFAULT_SUMMARY_OUTPUT_TEMPLATE,
}

export function getSummaryTemplate(): Promise<SummaryTemplateConfig> {
  return backendRequest<SummaryTemplateConfig>("GET", "/notes/summary-template")
}

export function saveSummaryTemplate(
  template: SummaryTemplateOptions,
): Promise<SummaryTemplateConfig> {
  return backendRequest<SummaryTemplateConfig>(
    "POST",
    "/notes/summary-template",
    template,
  )
}
