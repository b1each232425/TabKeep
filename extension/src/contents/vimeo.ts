import type { PlasmoCSConfig } from "plasmo"
import VimeoPlayer from "@vimeo/player"

export const config: PlasmoCSConfig = {
  matches: ["https://vimeo.com/*", "https://*.vimeo.com/*"]
}

type VimeoPlayerConstructor = new (iframe: HTMLIFrameElement) => unknown

type VimeoPlayerRegistry = typeof globalThis & {
  __tabKeepVimeoPlayerConstructor?: VimeoPlayerConstructor
}

const registry = globalThis as VimeoPlayerRegistry
registry.__tabKeepVimeoPlayerConstructor =
  VimeoPlayer as unknown as VimeoPlayerConstructor
