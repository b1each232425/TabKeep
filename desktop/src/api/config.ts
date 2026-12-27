import type {
  BackendConfigResponse,
  KnowledgeConfig,
  ModelConfig,
  NoteAdapterConfig,
  TabCategory,
} from "../types"
import { BackendRequestError, backendRequest } from "./client"
import { DEFAULT_MODEL_CONFIG, DEFAULT_NOTE_ADAPTER } from "./defaults"

export async function loadModelConfig(): Promise<ModelConfig> {
  const config = await backendRequest<BackendConfigResponse>("GET", "/config")
  return { ...DEFAULT_MODEL_CONFIG, ...(config.modelConfig ?? {}) }
}

export async function loadTabCategories(): Promise<TabCategory[]> {
  const config = await backendRequest<BackendConfigResponse>("GET", "/config")
  return Array.isArray(config.tabCategories) ? config.tabCategories : []
}

export async function loadNoteSettings(): Promise<{ configured: boolean; adapter: NoteAdapterConfig }> {
  const adapter = await backendRequest<NoteAdapterConfig | null>("GET", "/notes/config")
  return { configured: Boolean(adapter), adapter: { ...DEFAULT_NOTE_ADAPTER, ...(adapter ?? {}) } }
}

export async function syncConfigToBackend(partial: {
  embedding?: KnowledgeConfig["embedding"]
  modelConfig?: ModelConfig
  tabCategories?: TabCategory[]
  noteAdapter?: NoteAdapterConfig
}): Promise<void> {
  const body: Record<string, unknown> = {}
  if (partial.embedding) body.embedding = partial.embedding
  if (partial.modelConfig !== undefined) body.modelConfig = partial.modelConfig
  if (partial.tabCategories !== undefined) body.tabCategories = partial.tabCategories
  if (partial.noteAdapter !== undefined) body.noteAdapter = partial.noteAdapter
  const res = await backendRequest<{ ok: boolean }>("POST", "/config/sync", body)
  if (!res.ok) {
    throw new BackendRequestError("配置同步失败", undefined, res)
  }
}
