import type {
  TabGroupArchiveList,
  TabGroupArchive,
  TabGroupCommandResponse,
  TabGroupCommandStatus,
  TabGroupDeleteResponse,
  TabGroupRestoreTarget,
} from "../types"
import { backendRequest } from "./client"

export async function listTabGroupArchives(): Promise<TabGroupArchiveList> {
  return backendRequest<TabGroupArchiveList>("GET", "/tab-groups")
}

export async function restoreTabGroupArchive(
  archiveId: string,
  target: TabGroupRestoreTarget,
): Promise<TabGroupCommandResponse> {
  return backendRequest<TabGroupCommandResponse>(
    "POST",
    `/tab-groups/${encodeURIComponent(archiveId)}/restore`,
    { target },
  )
}

export async function stashTabGroupArchive(archiveId: string): Promise<TabGroupCommandResponse> {
  return backendRequest<TabGroupCommandResponse>(
    "POST",
    `/tab-groups/${encodeURIComponent(archiveId)}/stash`,
  )
}

export async function getTabGroupCommandStatus(commandId: string): Promise<TabGroupCommandStatus> {
  return backendRequest<TabGroupCommandStatus>(
    "GET",
    `/tab-groups/commands/${encodeURIComponent(commandId)}`,
  )
}

export async function deleteTabGroupArchive(archiveId: string): Promise<TabGroupDeleteResponse> {
  return backendRequest<TabGroupDeleteResponse>("DELETE", `/tab-groups/${encodeURIComponent(archiveId)}`)
}
