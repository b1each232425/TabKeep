export type SummaryLength = "short" | "standard" | "detailed"
export type SummaryLanguage = "zh-CN" | "en"
export type SummarySection =
  | "key_excerpts"
  | "reusable_points"
  | "limitations"
  | "review_questions"
  | "images"

export interface ClipSummaryTemplate {
  version: 1
  name: string
  length: SummaryLength
  language: SummaryLanguage
  preserveTechnicalDetails: boolean
  sections: Record<SummarySection, boolean>
}

export interface SummaryTemplateOptions {
  intent: "overview" | "learning" | "practical"
  length: SummaryLength
  language: SummaryLanguage
  include_sections: SummarySection[]
  preserve_technical_details: boolean
  output_template?: string
}

const STORAGE_KEY = "clipSummaryTemplate"

export const DEFAULT_CLIP_SUMMARY_TEMPLATE: ClipSummaryTemplate = {
  version: 1,
  name: "我的摘要模板",
  length: "standard",
  language: "zh-CN",
  preserveTechnicalDetails: true,
  sections: {
    key_excerpts: true,
    reusable_points: true,
    limitations: true,
    review_questions: false,
    images: false,
  },
}

export async function loadClipSummaryTemplate(): Promise<ClipSummaryTemplate> {
  try {
    const stored = await chrome.storage.local.get(STORAGE_KEY)
    return normalizeClipSummaryTemplate(stored[STORAGE_KEY])
  } catch {
    return { ...DEFAULT_CLIP_SUMMARY_TEMPLATE, sections: { ...DEFAULT_CLIP_SUMMARY_TEMPLATE.sections } }
  }
}

export async function saveClipSummaryTemplate(template: ClipSummaryTemplate): Promise<void> {
  try {
    await chrome.storage.local.set({ [STORAGE_KEY]: template })
  } catch (error) {
    console.warn("[TabKeep] 摘要模板保存失败", error)
  }
}

export function toSummaryTemplateOptions(template: ClipSummaryTemplate): SummaryTemplateOptions {
  return {
    intent: "learning",
    length: template.length,
    language: template.language,
    include_sections: (Object.keys(template.sections) as SummarySection[]).filter(
      (section) => template.sections[section],
    ),
    preserve_technical_details: template.preserveTechnicalDetails,
  }
}

function normalizeClipSummaryTemplate(value: unknown): ClipSummaryTemplate {
  if (!value || typeof value !== "object") {
    return { ...DEFAULT_CLIP_SUMMARY_TEMPLATE, sections: { ...DEFAULT_CLIP_SUMMARY_TEMPLATE.sections } }
  }

  const candidate = value as Partial<ClipSummaryTemplate>
  const candidateSections = (candidate.sections ?? {}) as Partial<Record<SummarySection, boolean>>
  const sections = Object.fromEntries(
    Object.entries(DEFAULT_CLIP_SUMMARY_TEMPLATE.sections).map(([key, defaultValue]) => [
      key,
      typeof candidateSections[key as SummarySection] === "boolean"
        ? candidateSections[key as SummarySection]
        : defaultValue,
    ]),
  ) as Record<SummarySection, boolean>

  return {
    version: 1,
    name: typeof candidate.name === "string" ? candidate.name : DEFAULT_CLIP_SUMMARY_TEMPLATE.name,
    length: candidate.length === "short" || candidate.length === "detailed"
      ? candidate.length
      : "standard",
    language: candidate.language === "en" ? "en" : "zh-CN",
    preserveTechnicalDetails: typeof candidate.preserveTechnicalDetails === "boolean"
      ? candidate.preserveTechnicalDetails
      : DEFAULT_CLIP_SUMMARY_TEMPLATE.preserveTechnicalDetails,
    sections,
  }
}
