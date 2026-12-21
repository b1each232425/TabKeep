import type { NewsSource } from "../../src/types"

export const trackedTypes: NewsSource["sourceType"][] = ["github", "civitai", "huggingface", "steam"]

export function isTracked(type: string): boolean {
  return trackedTypes.some(value => value === type)
}
