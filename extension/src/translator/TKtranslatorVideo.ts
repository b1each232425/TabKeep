export type TKtranslatorVideoStatus =
  | "detecting"
  | "translating"
  | "active"
  | "stopped"
  | "unsupported"
  | "error"

export interface TKtranslatorVideoTrack {
  id: string
  label: string
  language: string
  kind: string
  source: "html5" | "youtube" | "vimeo" | "dom"
}

export interface TKtranslatorVideoResponse {
  ok: boolean
  name: "TKtranslatorVideo"
  status: TKtranslatorVideoStatus
  tabId?: number
  videoTitle?: string
  tracks?: TKtranslatorVideoTrack[]
  selectedTrackId?: string
  totalCount?: number
  translatedCount?: number
  failedCount?: number
  liveCaptionMode?: boolean
  notice?: string
  error?: string
}

type BridgeTrack = TKtranslatorVideoTrack & {
  baseUrl?: string
  vssId?: string
  isServable?: boolean
}

type VideoCue = {
  key: string
  start: number
  end: number
  text: string
  firstObservedAt?: number
  lastObservedAt?: number
}

type YoutubeBridgeMessage = {
  source?: string
  nonce?: string
  type?: string
  requestId?: string
  action?: string
  trackId?: string
  result?: {
    ok: boolean
    videoTitle?: string
    tracks?: BridgeTrack[]
    selectedTrackId?: string
    cues?: VideoCue[]
    liveCaptionMode?: boolean
    notice?: string
    error?: string
  }
}

type VideoManager = {
  start: () => TKtranslatorVideoResponse
  stop: () => TKtranslatorVideoResponse
  getStatus: () => TKtranslatorVideoResponse
}

/** 在 YouTube 页面环境读取播放器字幕轨，避免把站点私有接口散落到通用管理器。 */
export function installTKtranslatorYoutubeBridge(nonce: string): boolean {
  type BridgeWindow = Window & {
    __tabKeepTKtranslatorYoutubeBridge?: {
      nonce: string
      listener: (event: MessageEvent) => void
      dispose: () => void
    }
    ytInitialPlayerResponse?: {
      videoDetails?: { videoId?: string }
      captions?: {
        playerCaptionsTracklistRenderer?: {
          captionTracks?: Array<Record<string, unknown>>
        }
      }
    }
  }
  const page = window as BridgeWindow
  type YoutubePlayer = HTMLElement & {
    getPlayerResponse?: () => BridgeWindow["ytInitialPlayerResponse"]
    getVideoData?: () => { video_id?: string }
    getOption?: (category: string, option: string) => unknown
    getOptions?: (category?: string) => string[]
    setOption?: (category: string, option: string, value: unknown) => void
  }
  const getYoutubePlayer = (): YoutubePlayer | null =>
    document.querySelector<HTMLElement>("#movie_player") as YoutubePlayer | null
  const pendingCaptionFetches = new Map<string, AbortController>()
  if (page.__tabKeepTKtranslatorYoutubeBridge?.nonce === nonce) return true
  if (page.__tabKeepTKtranslatorYoutubeBridge) {
    page.__tabKeepTKtranslatorYoutubeBridge.dispose()
  }

  type CaptionCapture = {
    url: string
    videoId: string
    body: string
    status: number
    transport: "fetch" | "xhr"
    capturedAt: number
  }
  const MAX_CAPTURE_COUNT = 4
  const MAX_CAPTURE_BODY_CHARS = 1_000_000
  const CAPTURE_WAIT_MS = 1_800
  const FETCH_TIMEOUT_MS = 1_500
  const captionCaptures: CaptionCapture[] = []
  const captionCaptureWaiters = new Set<
    (capture: CaptionCapture | undefined) => void
  >()
  const originalFetch = window.fetch
  const originalXhrOpen = XMLHttpRequest.prototype.open

  const readCurrentVideoId = (): string => {
    const player = getYoutubePlayer()
    return (
      player?.getVideoData?.().video_id ??
      player?.getPlayerResponse?.()?.videoDetails?.videoId ??
      page.ytInitialPlayerResponse?.videoDetails?.videoId ??
      new URL(location.href).searchParams.get("v") ??
      ""
    )
  }
  const parseCaptionRequestUrl = (value: string): URL | undefined => {
    try {
      const url = new URL(value, location.href)
      const isYoutubeHost =
        url.hostname === "youtube.com" || url.hostname.endsWith(".youtube.com")
      return isYoutubeHost && url.pathname.endsWith("/api/timedtext")
        ? url
        : undefined
    } catch {
      return undefined
    }
  }
  const captureCaptionResponse = (
    requestUrl: string,
    responseUrl: string,
    body: string,
    status: number,
    transport: CaptionCapture["transport"]
  ) => {
    // Preserve the original request URL: YouTube redirects can remove the
    // proof token from the final response URL, making a retry unusable.
    const url =
      parseCaptionRequestUrl(requestUrl) ??
      parseCaptionRequestUrl(responseUrl)
    if (!url || body.length > MAX_CAPTURE_BODY_CHARS) return
    const videoId = url.searchParams.get("v") || readCurrentVideoId()
    if (!videoId) return
    const capture: CaptionCapture = {
      url: url.href,
      videoId,
      body,
      status,
      transport,
      capturedAt: Date.now()
    }
    captionCaptures.push(capture)
    if (captionCaptures.length > MAX_CAPTURE_COUNT) captionCaptures.shift()
    for (const waiter of captionCaptureWaiters) waiter(capture)
  }
  const originalFetchWithCapture: typeof window.fetch = (...args) => {
    let requestUrl: string | undefined
    try {
      requestUrl = new URL(
        args[0] instanceof Request ? args[0].url : String(args[0]),
        location.href
      ).href
    } catch {
      // Preserve fetch's native rejection behavior for malformed URLs.
    }
    const shouldCapture = Boolean(
      requestUrl && parseCaptionRequestUrl(requestUrl)
    )
    return originalFetch.apply(window, args).then((response) => {
      if (shouldCapture && requestUrl) {
        try {
          void response
            .clone()
            .text()
            .then((body) =>
              captureCaptionResponse(
                requestUrl,
                response.url || requestUrl,
                body,
                response.status,
                "fetch"
              )
            )
            .catch(() => {})
        } catch {
          // Reading the clone must never interfere with YouTube's own response.
        }
      }
      return response
    })
  }
  const originalXhrOpenWithCapture = function (
    this: XMLHttpRequest,
    ...args: Parameters<XMLHttpRequest["open"]>
  ) {
    const requestUrl = String(args[1] ?? "")
    if (parseCaptionRequestUrl(requestUrl)) {
      this.addEventListener(
        "load",
        function (this: XMLHttpRequest) {
          let body: string | undefined
          try {
            const response = this.response
            body =
              typeof response === "string"
                ? response
                : typeof this.responseText === "string"
                  ? this.responseText
                  : response == null
                    ? undefined
                    : JSON.stringify(response)
          } catch {
            try {
              body = this.responseText
            } catch {
              body = undefined
            }
          }
          if (body !== undefined) {
            captureCaptionResponse(
              requestUrl,
              this.responseURL || requestUrl,
              body,
              this.status,
              "xhr"
            )
          }
        },
        { once: true }
      )
    }
    return originalXhrOpen.apply(this, args)
  } as typeof XMLHttpRequest.prototype.open
  window.fetch = originalFetchWithCapture
  XMLHttpRequest.prototype.open = originalXhrOpenWithCapture

  const captionCaptureMismatchReasons = (
    capture: CaptionCapture,
    track: BridgeTrack,
    videoId: string,
    allowOmittedTrackParams = false
  ): string[] => {
    const url = parseCaptionRequestUrl(capture.url)
    const baseUrl = track.baseUrl
      ? parseCaptionRequestUrl(track.baseUrl)
      : undefined
    if (!url) return ["invalid_request_url"]
    if (!baseUrl) return ["missing_track_url"]
    const reasons: string[] = []
    if (url.searchParams.has("tlang")) reasons.push("translated_request")
    if (videoId && capture.videoId !== videoId) reasons.push("video_mismatch")
    const expectedLanguage = baseUrl.searchParams.get("lang") || track.language
    const actualLanguage = url.searchParams.get("lang")
    if (
      actualLanguage !== expectedLanguage &&
      (actualLanguage || !allowOmittedTrackParams)
    ) {
      reasons.push("language_mismatch")
    }
    const expectedKind =
      baseUrl.searchParams.get("kind") || (track.kind === "asr" ? "asr" : "")
    const actualKind = url.searchParams.get("kind") || ""
    if (
      expectedKind &&
      actualKind !== expectedKind &&
      (actualKind || !allowOmittedTrackParams)
    ) {
      reasons.push("kind_mismatch")
    }
    const expectedName = baseUrl.searchParams.get("name")
    const actualName = url.searchParams.get("name")
    if (
      expectedName &&
      actualName !== expectedName &&
      (actualName || !allowOmittedTrackParams)
    ) {
      reasons.push("name_mismatch")
    }
    return reasons
  }
  const matchesCaptionTrack = (
    capture: CaptionCapture,
    track: BridgeTrack,
    videoId: string,
    allowOmittedTrackParams = false
  ): boolean =>
    captionCaptureMismatchReasons(
      capture,
      track,
      videoId,
      allowOmittedTrackParams
    ).length === 0
  const findCaptionCapture = (
    track: BridgeTrack,
    videoId: string,
    allowOmittedTrackParams = false
  ): CaptionCapture | undefined =>
    [...captionCaptures]
      .reverse()
      .find((capture) =>
        matchesCaptionTrack(capture, track, videoId, allowOmittedTrackParams)
      )
  const listVideoCaptionCaptures = (
    videoId: string,
    track: BridgeTrack,
    allowOmittedTrackParams: boolean
  ) =>
    captionCaptures
      .filter((capture) => capture.videoId === videoId)
      .slice(-MAX_CAPTURE_COUNT)
      .map((capture) => {
        const url = parseCaptionRequestUrl(capture.url)
        const mismatchReasons = captionCaptureMismatchReasons(
          capture,
          track,
          videoId,
          allowOmittedTrackParams
        )
        return {
          language: url?.searchParams.get("lang") ?? undefined,
          kind: url?.searchParams.get("kind") ?? undefined,
          translated: Boolean(url?.searchParams.has("tlang")),
          namePresent: Boolean(url?.searchParams.has("name")),
          proofTokenPresent: Boolean(
            url?.searchParams.has("pot") || url?.searchParams.has("potc")
          ),
          transport: capture.transport,
          status: capture.status,
          bodyChars: capture.body.length,
          ageMs: Math.max(0, Date.now() - capture.capturedAt),
          matchesSelectedTrack: mismatchReasons.length === 0,
          mismatchReasons
        }
      })
  const listVideoCaptionResourceRequests = (
    videoId: string,
    track: BridgeTrack,
    allowOmittedTrackParams: boolean
  ) =>
    performance
      .getEntriesByType("resource")
      .flatMap((entry) => {
        const url = parseCaptionRequestUrl(entry.name)
        if (!url) return []
        const requestVideoId = url.searchParams.get("v") || readCurrentVideoId()
        if (videoId && requestVideoId !== videoId) return []
        const capture: CaptionCapture = {
          url: url.href,
          videoId: requestVideoId,
          body: "",
          status: 0,
          transport: "fetch",
          capturedAt: Date.now()
        }
        const mismatchReasons = captionCaptureMismatchReasons(
          capture,
          track,
          videoId,
          allowOmittedTrackParams
        )
        return [
          {
            requestUrl: url.href,
            language: url.searchParams.get("lang") ?? undefined,
            kind: url.searchParams.get("kind") ?? undefined,
            format: url.searchParams.get("fmt") ?? undefined,
            client: url.searchParams.get("c") ?? undefined,
            translated: Boolean(url.searchParams.has("tlang")),
            namePresent: Boolean(url.searchParams.has("name")),
            proofTokenPresent: Boolean(
              url.searchParams.has("pot") || url.searchParams.has("potc")
            ),
            signaturePresent: ["sig", "signature", "lsig", "spc"].some(
              (key) => url.searchParams.has(key)
            ),
            ageMs: Math.max(0, Math.round(performance.now() - entry.startTime)),
            matchesSelectedTrack: mismatchReasons.length === 0,
            mismatchReasons
          }
        ]
      })
      .slice(-MAX_CAPTURE_COUNT)
      .reverse()
  const findCaptionResourceRequest = (
    track: BridgeTrack,
    videoId: string,
    allowOmittedTrackParams = false
  ) =>
    listVideoCaptionResourceRequests(
      videoId,
      track,
      allowOmittedTrackParams
    ).find((request) => request.matchesSelectedTrack)
  const summarizeCaptionResourceRequest = (
    request: NonNullable<ReturnType<typeof findCaptionResourceRequest>>
  ) => {
    const { requestUrl, ...summary } = request
    void requestUrl
    return summary
  }
  const waitForCaptionCapture = (
    track: BridgeTrack,
    videoId: string,
    signal: AbortSignal,
    timeoutMs = CAPTURE_WAIT_MS,
    allowOmittedTrackParams = false
  ): Promise<CaptionCapture | undefined> =>
    new Promise((resolve) => {
      if (signal.aborted) {
        resolve(undefined)
        return
      }
      const existing = findCaptionCapture(
        track,
        videoId,
        allowOmittedTrackParams
      )
      if (existing) {
        resolve(existing)
        return
      }
      let finished = false
      const finish = (capture?: CaptionCapture) => {
        if (finished) return
        finished = true
        window.clearTimeout(timer)
        signal.removeEventListener("abort", onAbort)
        captionCaptureWaiters.delete(onCapture)
        resolve(capture)
      }
      const onCapture = (capture: CaptionCapture | undefined) => {
        if (
          capture &&
          matchesCaptionTrack(capture, track, videoId, allowOmittedTrackParams)
        )
          finish(capture)
      }
      const onAbort = () => finish()
      const timer = window.setTimeout(() => finish(), timeoutMs)
      captionCaptureWaiters.add(onCapture)
      signal.addEventListener("abort", onAbort, { once: true })
    })
  const parseTimedTextCues = (body: string): VideoCue[] => {
    const fromEvents = (
      events: Array<{
        tStartMs?: number
        dDurationMs?: number
        segs?: Array<{ utf8?: string }>
      }>
    ) =>
      events
        .flatMap((item, index) => {
          const text = (item.segs ?? [])
            .map((segment) => segment.utf8 ?? "")
            .join("")
            .replace(/\s+/g, " ")
            .trim()
          const start = Number(item.tStartMs ?? 0) / 1000
          const duration = Number(item.dDurationMs ?? 0) / 1000
          const nextStart = Number(events[index + 1]?.tStartMs ?? 0) / 1000
          const end =
            start +
            (duration > 0
              ? duration
              : nextStart > start
                ? nextStart - start
                : 3)
          return text &&
            Number.isFinite(start) &&
            Number.isFinite(end) &&
            end > start
            ? [{ key: "yt-" + index + "-" + start, start, end, text }]
            : []
        })
        .slice(0, 20_000)
    try {
      const data = JSON.parse(body) as {
        events?: Array<{
          tStartMs?: number
          dDurationMs?: number
          segs?: Array<{ utf8?: string }>
        }>
      }
      if (Array.isArray(data.events)) {
        const cues = fromEvents(data.events)
        if (cues.length) return cues
      }
    } catch {
      // YouTube 的播放器响应也可能是 XML 或 WebVTT，继续尝试对应格式。
    }
    // Avoid DOMParser here: YouTube enforces Trusted Types, and parsing a plain
    // string through its DOM sink can be blocked before the live-caption fallback.
    const decodeXmlEntities = (value: string): string =>
      value.replace(
        /&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi,
        (entity, code: string) => {
          if (code[0] === "#") {
            const codePoint = code[1]?.toLowerCase() === "x"
              ? Number.parseInt(code.slice(2), 16)
              : Number.parseInt(code.slice(1), 10)
            return Number.isInteger(codePoint) &&
              codePoint >= 0 &&
              codePoint <= 0x10ffff &&
              !(codePoint >= 0xd800 && codePoint <= 0xdfff)
              ? String.fromCodePoint(codePoint)
              : entity
          }
          const named: Record<string, string> = {
            amp: "&",
            lt: "<",
            gt: ">",
            quot: '"',
            apos: "'",
            nbsp: "\u00a0"
          }
          return named[code.toLowerCase()] ?? entity
        }
      )
    const readXmlAttribute = (
      attributes: string,
      name: "t" | "start" | "d" | "dur"
    ): string | undefined => {
      const match = new RegExp(
        `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`,
        "i"
      ).exec(attributes)
      return match?.[1] ?? match?.[2]
    }
    const xmlItems = Array.from(
      body.matchAll(/<(text|p)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi)
    ).map((match) => {
      const attributes = match[2] ?? ""
      const rawStartMs = readXmlAttribute(attributes, "t")
      const rawStartSeconds = readXmlAttribute(attributes, "start")
      const rawDurationMs = readXmlAttribute(attributes, "d")
      const rawDurationSeconds = readXmlAttribute(attributes, "dur")
      return {
        text: decodeXmlEntities((match[3] ?? "").replace(/<[^>]*>/g, " "))
          .replace(/\s+/g, " ")
          .trim(),
        start:
          rawStartMs !== undefined
            ? Number(rawStartMs) / 1000
            : Number(rawStartSeconds ?? Number.NaN),
        duration:
          rawDurationMs !== undefined
            ? Number(rawDurationMs) / 1000
            : Number(rawDurationSeconds ?? 0)
      }
    })
    const xmlCues = xmlItems
      .flatMap((item, index) => {
        const nextStart = xmlItems[index + 1]?.start
        const end =
          item.start +
          (item.duration > 0
            ? item.duration
            : nextStart !== undefined && nextStart > item.start
              ? nextStart - item.start
              : 3)
        return item.text &&
          Number.isFinite(item.start) &&
          Number.isFinite(end) &&
          end > item.start
          ? [{
              key: "yt-" + index + "-" + item.start,
              start: item.start,
              end,
              text: item.text
            }]
          : []
      })
      .slice(0, 20_000)
    if (xmlCues.length) return xmlCues
    const parseVttTime = (value: string): number => {
      const parts = value.trim().split(":").map(Number)
      return parts.reduce((seconds, part) => seconds * 60 + part, 0)
    }
    return body
      .replace(/\r/g, "")
      .split(/\n{2,}/)
      .flatMap((block, index) => {
        const lines = block.split("\n")
        const timingIndex = lines.findIndex((line) => line.includes("-->"))
        if (timingIndex < 0) return []
        const [startText, endText] = lines[timingIndex].split("-->")
        const start = parseVttTime(startText)
        const end = parseVttTime(endText.split(/\s+/)[0] ?? "")
        const text = lines
          .slice(timingIndex + 1)
          .join(" ")
          .replace(/<[^>]*>/g, " ")
          .replace(/\s+/g, " ")
          .trim()
        return text && Number.isFinite(start) && end > start
          ? [{ key: "yt-" + index + "-" + start, start, end, text }]
          : []
      })
      .slice(0, 20_000)
  }
  const fetchCaptionBody = async (
    value: string,
    parentSignal: AbortSignal,
    preserveFormat = false
  ): Promise<{ status?: number; body: string; timedOut: boolean }> => {
    const controller = new AbortController()
    const abortFromParent = () => controller.abort()
    parentSignal.addEventListener("abort", abortFromParent, { once: true })
    let timedOut = false
    const timeout = window.setTimeout(() => {
      timedOut = true
      controller.abort()
    }, FETCH_TIMEOUT_MS)
    try {
      const url = parseCaptionRequestUrl(value)
      if (!url) return { body: "", timedOut: false }
      if (!preserveFormat || !url.searchParams.has("fmt")) {
        url.searchParams.set("fmt", "json3")
      }
      const response = await originalFetch.call(window, url.href, {
        credentials: "include",
        cache: "no-store",
        signal: controller.signal
      })
      return {
        status: response.status,
        body: await response.text(),
        timedOut: false
      }
    } catch (error) {
      if (parentSignal.aborted) throw error
      return { body: "", timedOut }
    } finally {
      window.clearTimeout(timeout)
      parentSignal.removeEventListener("abort", abortFromParent)
    }
  }

  const parsePlayer = () => {
    const player = getYoutubePlayer()
    const response =
      player?.getPlayerResponse?.() ?? page.ytInitialPlayerResponse
    const captions = response?.captions?.playerCaptionsTracklistRenderer
    const rawTracks = captions?.captionTracks ?? []
    const tracks = rawTracks.flatMap((track, index) => {
      const baseUrl =
        typeof track.baseUrl === "string" ? track.baseUrl : undefined
      const language =
        typeof track.languageCode === "string" ? track.languageCode : ""
      if (!baseUrl || !language) return []
      const vssId =
        typeof track.vssId === "string" ? track.vssId : String(index)
      const kind = typeof track.kind === "string" ? track.kind : "subtitles"
      const isServable =
        typeof track.is_servable === "boolean" ? track.is_servable : undefined
      return [
        {
          id: `${language}:${vssId}:${kind}`,
          label:
            typeof track.name === "string"
              ? track.name
              : (track.name as { simpleText?: string } | undefined)
                  ?.simpleText ?? language,
          language,
          kind,
          vssId,
          isServable,
          source: "youtube" as const,
          baseUrl
        }
      ]
    })
    const selected = player?.getOption?.("captions", "track") as
      | { vssId?: string; languageCode?: string; kind?: string }
      | undefined
    const selectedTrackId = selected
      ? tracks.find(
          (track) =>
            track.language === selected.languageCode &&
            track.id.includes(selected.vssId ?? "") &&
            track.kind === (selected.kind ?? "subtitles")
        )?.id
      : undefined
    return {
      tracks,
      selectedTrackId,
      videoId:
        player?.getVideoData?.().video_id ??
        response?.videoDetails?.videoId ??
        new URL(location.href).searchParams.get("v") ??
        "",
      playerResponseAvailable: Boolean(response),
      rawTrackCount: rawTracks.length
    }
  }

  const listener = (event: MessageEvent<YoutubeBridgeMessage>) => {
    if (event.source !== window || event.origin !== window.location.origin)
      return
    const message = event.data
    if (message?.source !== "tabkeep-tktranslator" || message.nonce !== nonce)
      return
    if (message.action === "dispose") {
      disposeBridge()
      return
    }
    if (message.action === "cancel" && typeof message.requestId === "string") {
      pendingCaptionFetches.get(message.requestId)?.abort()
      pendingCaptionFetches.delete(message.requestId)
      return
    }
    if (message.type !== "request" || typeof message.requestId !== "string")
      return

    void (async () => {
      const {
        tracks,
        selectedTrackId,
        playerResponseAvailable,
        rawTrackCount
      } = parsePlayer()
      const videoTitle = document.title.replace(/\s*-\s*YouTube$/, "").trim()
      if (message.action === "list") {
        console.info("[TabKeep字幕诊断] YouTube 字幕轨列表", {
          playerResponseAvailable,
          rawTrackCount,
          usableTrackCount: tracks.length,
          trackLanguages: tracks.map((track) => track.language),
          trackKinds: tracks.map((track) => track.kind),
          trackServableStates: tracks.map((track) => track.isServable),
          playerSelectedTrackFound: Boolean(selectedTrackId)
        })
        window.postMessage(
          {
            source: "tabkeep-tktranslator-youtube",
            nonce,
            type: "response",
            requestId: message.requestId,
            result: {
              ok: tracks.length > 0,
              tracks,
              selectedTrackId,
              videoTitle,
              error:
                tracks.length > 0
                  ? undefined
                  : "YouTube 当前没有提供可读取的字幕轨"
            }
          },
          window.location.origin
        )
        return
      }

      const track = tracks.find((item) => item.id === message.trackId)
      if (!track?.baseUrl) {
        console.warn("[TabKeep字幕诊断] 找不到所选字幕轨", {
          usableTrackCount: tracks.length,
          selectedTrackFound: false
        })
        window.postMessage(
          {
            source: "tabkeep-tktranslator-youtube",
            nonce,
            type: "response",
            requestId: message.requestId,
            result: {
              ok: false,
              tracks,
              selectedTrackId,
              videoTitle,
              error: "找不到所选的 YouTube 字幕轨"
            }
          },
          window.location.origin
        )
        return
      }

      const controller = new AbortController()
      const captureWaitController = new AbortController()
      const abortCaptureWait = () => captureWaitController.abort()
      controller.signal.addEventListener("abort", abortCaptureWait, { once: true })
      pendingCaptionFetches.set(message.requestId, controller)
      let responseStatus: number | undefined
      let bodyChars = 0
      let eventCount = 0
      try {
        const videoId = readCurrentVideoId()
        const allowOmittedTrackParams = track.id === selectedTrackId
        const resourceTimingRequests = listVideoCaptionResourceRequests(
          videoId,
          track,
          allowOmittedTrackParams
        )
        const matchingResourceRequest = findCaptionResourceRequest(
          track,
          videoId,
          allowOmittedTrackParams
        )
        const existingCapture = findCaptionCapture(
          track,
          videoId,
          allowOmittedTrackParams
        )
        let capture = existingCapture
        let playerCaptionReloadSupported = false
        let playerCaptionReloadRequested = false
        let playerCaptionReloadErrorName: string | undefined
        let playerCaptionReloadReason = existingCapture
          ? "matching_request_already_captured"
          : track.id !== selectedTrackId
            ? selectedTrackId
              ? "requested_track_is_not_current"
              : "current_track_unknown"
            : "player_unavailable"
        let playerCaptionOptions: string[] = []
        if (!existingCapture && track.id === selectedTrackId) {
          const player = getYoutubePlayer()
          if (player) {
            try {
              const captionOptions = player.getOptions?.("captions")
              playerCaptionOptions = captionOptions ?? []
              playerCaptionReloadSupported = Boolean(
                player.setOption &&
                  (captionOptions === undefined || captionOptions.includes("reload"))
              )
              if (playerCaptionReloadSupported) {
                player.setOption?.("captions", "reload", true)
                playerCaptionReloadRequested = true
                playerCaptionReloadReason = "requested"
              } else {
                playerCaptionReloadReason = "reload_option_unavailable"
              }
            } catch (error) {
              playerCaptionReloadErrorName =
                error instanceof Error ? error.name : "unknown"
              playerCaptionReloadReason = "reload_request_failed"
            }
          }
        }
        let source = capture ? `player_${capture.transport}` : "track_url"
        let body = capture?.body ?? ""
        responseStatus = capture?.status
        let cues = parseTimedTextCues(body)
        let timedOut = false
        let resourceTimingFetchAttempted = false
        const captionFetchAttempts: Array<{
          source: string
          status?: number
          bodyChars: number
          timedOut: boolean
        }> = []

        if (!cues.length) {
          // 扩展可能在 YouTube 已请求字幕轨后才启动；重试 Resource Timing 留下的原请求地址。
          const capturePromise = capture
            ? undefined
            : waitForCaptionCapture(
                track,
                videoId,
                captureWaitController.signal,
                CAPTURE_WAIT_MS,
                allowOmittedTrackParams
              )
          type CaptionAttempt =
            | { type: "capture"; value: CaptionCapture | undefined }
            | {
                type: "resource_timing_url" | "track_url"
                value: Awaited<ReturnType<typeof fetchCaptionBody>>
              }
          const attempts: Array<Promise<CaptionAttempt>> = []
          if (capturePromise) {
            attempts.push(
              capturePromise.then((value) => ({ type: "capture" as const, value }))
            )
          }
          attempts.push(
            fetchCaptionBody(track.baseUrl, controller.signal).then((value) => ({
              type: "track_url" as const,
              value
            }))
          )
          if (
            matchingResourceRequest &&
            matchingResourceRequest.requestUrl !== track.baseUrl
          ) {
            resourceTimingFetchAttempted = true
            attempts.push(
              fetchCaptionBody(
                matchingResourceRequest.requestUrl,
                controller.signal,
                true
              ).then((value) => ({
                type: "resource_timing_url" as const,
                value
              }))
            )
          }

          while (attempts.length && !cues.length) {
            const settled = await Promise.race(
              attempts.map((attempt, index) =>
                attempt.then((value) => ({ index, value }))
              )
            )
            attempts.splice(settled.index, 1)
            const { type, value } = settled.value
            if (type === "capture") {
              if (!value) continue
              capture = value
              responseStatus = value.status
              captionFetchAttempts.push({
                source: `player_${value.transport}`,
                status: value.status,
                bodyChars: value.body.length,
                timedOut: false
              })
              const capturedCues = parseTimedTextCues(value.body)
              if (capturedCues.length) {
                source = `player_${value.transport}`
                body = value.body
                cues = capturedCues
              } else if (value.body.length >= body.length) {
                source = `player_${value.transport}`
                body = value.body
              }
              continue
            }

            responseStatus = value.status ?? responseStatus
            timedOut ||= value.timedOut
            captionFetchAttempts.push({
              source: type,
              status: value.status,
              bodyChars: value.body.length,
              timedOut: value.timedOut
            })
            const fetchedCues = parseTimedTextCues(value.body)
            if (fetchedCues.length) {
              source = type
              body = value.body
              cues = fetchedCues
            } else if (value.body.length >= body.length) {
              source = type
              body = value.body
            }
          }
          if (cues.length) captureWaitController.abort()
        }

        // A captured URL may carry a proof token absent from the static track URL.
        if (!cues.length && capture) {
          source = "captured_url_retry"
          const capturedFetch = await fetchCaptionBody(
            capture.url,
            controller.signal,
            true
          )
          if (controller.signal.aborted) return
          captionFetchAttempts.push({
            source: "captured_url_retry",
            status: capturedFetch.status,
            bodyChars: capturedFetch.body.length,
            timedOut: capturedFetch.timedOut
          })
          responseStatus = capturedFetch.status ?? responseStatus
          timedOut ||= capturedFetch.timedOut
          if (capturedFetch.body.length > 0 || !body.trim()) {
            body = capturedFetch.body
          }
          const fetchedCues = parseTimedTextCues(capturedFetch.body)
          if (fetchedCues.length) cues = fetchedCues
        }

        bodyChars = body.length
        let textEventCount = 0
        try {
          const data = JSON.parse(body) as {
            events?: Array<{
              segs?: Array<{ utf8?: string }>
            }>
          }
          const events = data.events ?? []
          eventCount = events.length
          textEventCount = events.filter((item) =>
            (item.segs ?? []).some((segment) => Boolean(segment.utf8?.trim()))
          ).length
        } catch {
          // XML/VTT responses do not have JSON event counts.
        }
        const diagnosticReason = cues.length
          ? "ok"
          : timedOut
            ? "fetch_timeout"
            : body.trim()
              ? "unrecognized_timedtext"
              : "empty_body"
        const observedCaptionRequests = listVideoCaptionCaptures(
          videoId,
          track,
          allowOmittedTrackParams
        )
        const trackCaptionUrl = parseCaptionRequestUrl(track.baseUrl)
        let captureMatchReason = "no_player_request_observed"
        if (resourceTimingRequests.length) {
          captureMatchReason = "timedtext_request_did_not_match_selected_track"
        }
        if (observedCaptionRequests.length) {
          captureMatchReason = "player_request_did_not_match_selected_track"
        }
        if (matchingResourceRequest) {
          captureMatchReason = "player_request_found_in_resource_timing"
        }
        if (capture) captureMatchReason = "matched_player_request"
        const diagnostic = {
          language: track.language,
          kind: track.kind,
          trackIsServable: track.isServable,
          trackUrlProofTokenPresent: Boolean(
            trackCaptionUrl?.searchParams.has("pot") ||
              trackCaptionUrl?.searchParams.has("potc")
          ),
          trackUrlSignaturePresent: Boolean(
            trackCaptionUrl &&
              ["sig", "signature", "lsig", "spc"].some((key) =>
                trackCaptionUrl.searchParams.has(key)
              )
          ),
          source,
          captureObserved: Boolean(capture),
          captureMatchReason,
          captureWaitMs: CAPTURE_WAIT_MS,
          captureTransport: capture?.transport,
          captureStatus: capture?.status,
          playerCaptionReloadSupported,
          playerCaptionReloadRequested,
          playerCaptionReloadReason,
          playerCaptionOptions,
          playerCaptionReloadErrorName,
          observedCaptionRequests,
          captionFetchAttempts,
          resourceTimingUrlFound: Boolean(matchingResourceRequest),
          resourceTimingFetchAttempted,
          resourceTimingRequests: resourceTimingRequests.map(
            summarizeCaptionResourceRequest
          ),
          httpStatus: responseStatus,
          bodyChars,
          eventCount,
          textEventCount,
          cueCount: cues.length
        }
        if (cues.length) {
          console.info("[TabKeep字幕诊断] 已读取字幕时间轴", diagnostic)
        } else {
          console.warn("[TabKeep字幕诊断] 字幕轨无可用时间轴，回退到播放器字幕", {
            ...diagnostic,
            reason: diagnosticReason
          })
        }
        window.postMessage(
          {
            source: "tabkeep-tktranslator-youtube",
            nonce,
            type: "response",
            requestId: message.requestId,
            result: {
              ok: true,
              tracks,
              selectedTrackId: track.id,
              videoTitle,
              cues,
              liveCaptionMode: cues.length === 0,
              notice:
                cues.length === 0
                  ? "字幕轨没有返回文字，已改为读取播放器显示的字幕"
                  : undefined
            }
          },
          window.location.origin
        )
      } catch (error) {
        if (controller.signal.aborted) return
        console.warn("[TabKeep字幕诊断] 字幕时间轴读取失败，回退到播放器字幕", {
          language: track.language,
          kind: track.kind,
          httpStatus: responseStatus,
          bodyChars,
          eventCount,
          errorName: error instanceof Error ? error.name : "unknown",
          errorDetail:
            error instanceof Error
              ? error.message.replace(/https?:\/\/[^\s)]+/gi, "[url]").slice(0, 160)
              : "unknown"
        })
        window.postMessage(
          {
            source: "tabkeep-tktranslator-youtube",
            nonce,
            type: "response",
            requestId: message.requestId,
            result: {
              ok: true,
              tracks,
              selectedTrackId: track.id,
              videoTitle,
              liveCaptionMode: true,
              notice: "字幕轨接口不可读取，已改为读取播放器当前显示的字幕"
            }
          },
          window.location.origin
        )
      } finally {
        captureWaitController.abort()
        controller.signal.removeEventListener("abort", abortCaptureWait)
        pendingCaptionFetches.delete(message.requestId)
      }
    })()
  }

  const disposeBridge = () => {
    for (const controller of pendingCaptionFetches.values()) controller.abort()
    pendingCaptionFetches.clear()
    for (const waiter of [...captionCaptureWaiters]) waiter(undefined)
    captionCaptures.length = 0
    window.removeEventListener("message", listener)
    if (window.fetch === originalFetchWithCapture) {
      window.fetch = originalFetch
    }
    if (XMLHttpRequest.prototype.open === originalXhrOpenWithCapture) {
      XMLHttpRequest.prototype.open = originalXhrOpen
    }
    if (page.__tabKeepTKtranslatorYoutubeBridge?.nonce === nonce) {
      delete page.__tabKeepTKtranslatorYoutubeBridge
    }
  }

  window.addEventListener("message", listener)
  page.__tabKeepTKtranslatorYoutubeBridge = {
    nonce,
    listener,
    dispose: disposeBridge
  }
  return true
}

/** 以按需注入方式启动视频字幕管理器；函数体不能依赖模块闭包。 */
export function injectTKtranslatorVideo(
  tabId: number | undefined,
  youtubeNonce: string | undefined
): TKtranslatorVideoResponse {
  // 修改字幕管理器逻辑时递增版本号，让已注入页面重建管理器。
  const LIVE_CAPTION_MANAGER_REVISION = "streaming-dom-captions-v2"
  const LIVE_CAPTION_FIRST_SEND_MS = 280
  const LIVE_CAPTION_UPDATE_MAX_WAIT_MS = 450
  const MAX_CONCURRENT_TRANSLATIONS = 3
  const TIMED_CUE_GROUP_GAP_SECONDS = 1.1
  const TIMED_CUE_GROUP_HARD_GAP_SECONDS = 2.5
  const TIMED_CUE_GROUP_TARGET_DURATION_SECONDS = 10
  const TIMED_CUE_GROUP_CLAUSE_BREAK_DURATION_SECONDS = 14
  const TIMED_CUE_GROUP_HARD_MAX_DURATION_SECONDS = 18
  const TIMED_CUE_GROUP_TARGET_CHARS = 260
  const TIMED_CUE_GROUP_CLAUSE_BREAK_CHARS = 390
  const TIMED_CUE_GROUP_HARD_MAX_CHARS = 520

  type RuntimeMessage = { type?: string; action?: string; trackId?: string }
  type ManagerRegistry = typeof globalThis & {
    __tabKeepTKtranslatorVideo?: VideoManager
    __tabKeepTKtranslatorVideoRevision?: string
    __tabKeepVimeoPlayerConstructor?: new (
      iframe: HTMLIFrameElement
    ) => VimeoPlayer
  }
  type VimeoTextTrack = {
    language: string
    label: string
    kind: string
    mode?: string
  }
  type VimeoCueChangePayload = {
    language?: string | null
    kind?: string | null
    cues?: Array<{ html?: string; text?: string }>
  }
  type VimeoTimePayload = { seconds?: number }
  type VimeoPlayer = {
    ready: () => Promise<void>
    getTextTracks: () => Promise<VimeoTextTrack[]>
    enableTextTrack: (
      language: string,
      kind?: string | null,
      showing?: boolean
    ) => Promise<VimeoTextTrack>
    disableTextTrack: () => Promise<void>
    getCurrentTime: () => Promise<number>
    on: (event: string, callback: (payload: any) => void) => void
    off: (event: string, callback: (payload: any) => void) => void
  }
  type DomCaptionAdapter = {
    id: string
    label: string
    selectors: string[]
    nativeCaptionSelectors?: string[]
  }
  type StoredTrackMode = {
    track: TextTrack
    mode: "disabled" | "hidden" | "showing"
  }
  type TranslationResponse = {
    ok: boolean
    results?: Array<{ id: string; translatedText?: string; error?: string }>
    error?: string
  }
  type ActiveTranslationRequest = {
    cueKey: string
    text: string
    generation: number
    startedAt: number
  }

  const registry = globalThis as ManagerRegistry
  const existingManager = registry.__tabKeepTKtranslatorVideo
  if (
    existingManager &&
    registry.__tabKeepTKtranslatorVideoRevision === LIVE_CAPTION_MANAGER_REVISION
  )
    return registry.__tabKeepTKtranslatorVideo.start()
  existingManager?.stop()

  class TKtranslatorVideoManager {
    private status: TKtranslatorVideoStatus = "detecting"
    private running = false
    private video: HTMLVideoElement | null = null
    private vimeoIframe: HTMLIFrameElement | null = null
    private vimeoFrameSrc?: string
    private vimeoPlayer?: VimeoPlayer
    private vimeoOriginalTrack?: VimeoTextTrack
    private vimeoCurrentTime = 0
    private vimeoFirstDomCaptionLogged = false
    private vimeoFirstTranslationRequestLogged = false
    private vimeoFirstTranslationResultLogged = false
    private videoSource = ""
    private tracks: BridgeTrack[] = []
    private selectedTrackId?: string
    private cues: VideoCue[] = []
    private liveCaptionMode = false
    private notice?: string
    private liveCaptionText = ""
    private liveCaptionSequence = 0
    private liveCaptionDraftText = ""
    private liveCaptionDraftStart?: number
    private liveCaptionDraftCueKey?: string
    private liveCaptionSendTimer?: number
    private liveCaptionLastSubmittedText = ""
    private liveCaptionLastSubmittedAt?: number
    private liveCaptionLastFinalizedText = ""
    private liveCaptionLastFinalizedAt = Number.NEGATIVE_INFINITY
    private renderedLiveCaptionKeys?: string
    private readonly translations = new Map<string, string>()
    private readonly translatedSourceTexts = new Map<string, string>()
    private readonly failures = new Map<string, number>()
    private readonly pending = new Set<string>()
    private readonly pendingSourceTexts = new Map<string, string>()
    private readonly activeTranslationRequests = new Map<
      string,
      ActiveTranslationRequest
    >()
    private readonly previousModes: StoredTrackMode[] = []
    private readonly sessionId = `${tabId ?? "tab"}-${Date.now()}-${Math.random().toString(36).slice(2)}`
    private youtubeTitle?: string
    private requestNumber = 0
    private overlay?: HTMLDivElement
    private caption?: HTMLDivElement
    private genericButton?: HTMLButtonElement
    private youtubeButton?: HTMLButtonElement
    private nativeCaptionStyle?: HTMLStyleElement
    private activeTextTrack?: TextTrack
    private domObserver?: MutationObserver
    private readonly domNativeCaptionStyles = new Map<
      Document | ShadowRoot,
      HTMLStyleElement
    >()
    private domCaptionCaptureFrame?: number
    private readonly observedCaptionShadowRoots = new Set<ShadowRoot>()
    private videoResizeObserver?: ResizeObserver
    private youtubeNavigationTimer?: number
    private trackDiscoveryTimer?: number
    private html5Initializing = false
    private html5InitializeRequested = false
    private html5InitGeneration = 0
    private readonly cueModesChanged = () => {
      this.syncToTime()
      this.positionUi()
    }
    private readonly textTrackListChanged = (event: Event) => {
      if (!this.tracks.length && !this.isYoutubePage()) {
        if (event.type !== "addtrack" || this.html5Initializing) return
        window.clearTimeout(this.trackDiscoveryTimer)
        void this.initializeHtml5()
        return
      }
      if (event.type === "addtrack" && !this.isYoutubePage()) {
        const track = (event as TrackEvent).track
        if (
          track &&
          (track.kind === "subtitles" || track.kind === "captions") &&
          !this.previousModes.some((item) => item.track === track)
        ) {
          this.previousModes.push({ track, mode: track.mode })
          track.mode = "hidden"
        }
        this.refreshHtmlTrackList()
      }
      if (this.selectedTrackId?.startsWith("html5-")) this.refreshHtmlCues()
      else this.syncToTime()
    }
    private readonly textTrackCueChanged = () => this.refreshHtmlCues()
    private readonly playerEvents = ["timeupdate", "seeking", "seeked"] as const
    private readonly vimeoTimeUpdated = (payload: VimeoTimePayload) => {
      if (typeof payload.seconds === "number") {
        this.vimeoCurrentTime = payload.seconds
      }
      this.syncToTime()
      this.positionUi()
    }
    private readonly vimeoCueChanged = (payload: VimeoCueChangePayload) => {
      void this.captureVimeoCaption(payload)
    }

    private readonly onMessage = (
      message: RuntimeMessage,
      _sender: chrome.runtime.MessageSender,
      sendResponse: (response: TKtranslatorVideoResponse) => void
    ): boolean => {
      if (message?.type !== "TKTRANSLATOR_VIDEO_CONTROL") return false
      if (message.action === "stop") sendResponse(this.stop())
      else if (message.action === "status") sendResponse(this.getStatus())
      else if (message.action === "select-track" && message.trackId) {
        void this.selectTrack(message.trackId).then(sendResponse)
        return true
      }
      return false
    }

    start(): TKtranslatorVideoResponse {
      if (
        this.running &&
        this.status !== "unsupported" &&
        this.status !== "error"
      )
        return this.getStatus()
      if (this.status === "unsupported" || this.status === "error") this.stop()
      this.running = true
      this.status = "detecting"
      this.error = undefined
      chrome.runtime.onMessage.removeListener(this.onMessage)
      chrome.runtime.onMessage.addListener(this.onMessage)
      this.emitProgress()
      void this.initialize()
      return this.getStatus()
    }

    private error?: string

    private async initialize(): Promise<void> {
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      if (!this.running) return
      if (this.isYoutubePage()) {
        await this.initializeYoutube()
      } else if (this.isVimeoPage()) {
        await this.initializeVimeo()
      } else {
        await this.initializeHtml5()
      }
    }

    private isYoutubePage(): boolean {
      return (
        location.hostname === "www.youtube.com" ||
        location.hostname === "m.youtube.com"
      )
    }

    private isVimeoPage(): boolean {
      return (
        location.hostname === "vimeo.com" ||
        location.hostname.endsWith(".vimeo.com")
      )
    }

    private getDomCaptionAdapter(): DomCaptionAdapter | undefined {
      const host = location.hostname.toLowerCase()
      if (host === "vimeo.com" || host.endsWith(".vimeo.com")) {
        return {
          id: "vimeo",
          label: "Vimeo",
          selectors: [
            ".vp-captions",
            '[class*="CaptionsRenderer_module_captionsWindow"]',
            '[class*="CaptionsRenderer_module_captionsLine"]',
            '[class*="caption" i]',
            '[class*="subtitle" i]',
            '[class*="cue" i]',
            '[data-testid*="caption" i]'
          ],
          nativeCaptionSelectors: [
            ".vp-captions",
            '[class*="CaptionsRenderer_module_captionsWindow"]',
            '[class*="CaptionsRenderer_module_captionsLine"]'
          ]
        }
      }
      if (host === "netflix.com" || host.endsWith(".netflix.com")) {
        return {
          id: "netflix",
          label: "Netflix",
          selectors: [".player-timedtext-text-container"],
          nativeCaptionSelectors: [".player-timedtext-text-container"]
        }
      }
      if (
        host === "primevideo.com" ||
        host.endsWith(".primevideo.com") ||
        (/^(.+\.)?amazon\.[a-z.]+$/u.test(host) &&
          location.pathname.startsWith("/gp/video/"))
      ) {
        return {
          id: "prime-video",
          label: "Prime Video",
          selectors: [".atvwebplayersdk-captions-text"],
          nativeCaptionSelectors: [".atvwebplayersdk-captions-text"]
        }
      }
      if (
        host === "disneyplus.com" ||
        host.endsWith(".disneyplus.com")
      ) {
        return {
          id: "disney-plus",
          label: "Disney+",
          selectors: [
            ".hive-subtitle-renderer-cue-window",
            ".hive-subtitle-renderer-cue"
          ],
          nativeCaptionSelectors: [
            ".hive-subtitle-renderer-cue-window",
            ".hive-subtitle-renderer-cue"
          ]
        }
      }
      if (
        host === "max.com" ||
        host.endsWith(".max.com") ||
        host === "hbomax.com" ||
        host.endsWith(".hbomax.com")
      ) {
        return {
          id: "max",
          label: "Max",
          selectors: [
            '[class*="CaptionWindow"] [class*="TextCue"]',
            '[class*="CaptionWindow"] [class*="CueBoxContainer"]'
          ],
          nativeCaptionSelectors: [
            '[class*="CaptionWindow"] [class*="TextCue"]',
            '[class*="CaptionWindow"] [class*="CueBoxContainer"]'
          ]
        }
      }
      if (host === "hulu.com" || host.endsWith(".hulu.com")) {
        return {
          id: "hulu",
          label: "Hulu",
          selectors: [".caption-text-box"],
          nativeCaptionSelectors: [".caption-text-box"]
        }
      }
      if (
        host === "crunchyroll.com" ||
        host.endsWith(".crunchyroll.com")
      ) {
        return {
          id: "crunchyroll",
          label: "Crunchyroll",
          selectors: [
            ".bmpui-ui-subtitle-label",
            ".bmpui-ui-subtitle-overlay"
          ],
          nativeCaptionSelectors: [
            ".bmpui-ui-subtitle-label",
            ".bmpui-ui-subtitle-overlay"
          ]
        }
      }
      return undefined
    }

    private getDomCaptionRoots(): Array<Document | ShadowRoot> {
      const roots: Array<Document | ShadowRoot> = [document]
      const adapterId = this.getDomCaptionAdapter()?.id
      if (adapterId === "disney-plus") {
        for (const host of document.querySelectorAll("disney-web-player")) {
          if (host.shadowRoot) roots.push(host.shadowRoot)
        }
      } else if (adapterId === "vimeo") {
        const playerRoot = this.getVimeoPlayerRoot()
        if (playerRoot?.shadowRoot) roots.push(playerRoot.shadowRoot)
        if (playerRoot) {
          for (const host of playerRoot.querySelectorAll<HTMLElement>(
            'video, [data-vh-view], [class*="player" i], [id*="player" i]'
          )) {
            if (host.shadowRoot) roots.push(host.shadowRoot)
          }
        }
      }
      return Array.from(new Set(roots))
    }

    private getVimeoPlayerRoot(): HTMLElement | null {
      const pagePlayerRoot = document.querySelector<HTMLElement>(
        '[data-vh-view="vh-player-view"]'
      )
      if (pagePlayerRoot) return pagePlayerRoot

      const video = this.video
      return (
        video?.closest<HTMLElement>(
          ".vh-player-area, .player.js-player, .vp-video-wrapper"
        ) ??
        document.querySelector<HTMLElement>(
          ".vh-player-area, .player.js-player, .vp-video-wrapper"
        ) ??
        null
      )
    }

    private getDomCaptionElements(): HTMLElement[] {
      const adapter = this.getDomCaptionAdapter()
      if (!adapter) return []
      const roots = this.getDomCaptionRoots()
      const playerRoot =
        adapter.id === "vimeo" ? this.getVimeoPlayerRoot() : undefined
      const searchRoots = playerRoot
        ? [playerRoot, ...roots.filter((root) => root !== document)]
        : roots
      for (const selector of adapter.selectors) {
        const matches = Array.from(
          new Set(
            searchRoots.flatMap((root) => {
              const descendants = Array.from(
                root.querySelectorAll<HTMLElement>(selector)
              )
              if (
                root instanceof HTMLElement &&
                root.matches(selector)
              ) {
                descendants.unshift(root)
              }
              return descendants
            })
          )
        ).filter((element) => {
          const text = element.innerText || element.textContent || ""
          const hiddenByTranslator = this.isDomCaptionHiddenByTranslator(
            element,
            adapter
          )
          if (
            !text.trim() ||
            (adapter.id === "vimeo" && text.length > 800) ||
            !element.getClientRects().length
          )
            return false
          const style = getComputedStyle(element)
          return (
            style.display !== "none" &&
            (style.visibility !== "hidden" || hiddenByTranslator) &&
            (Number(style.opacity) !== 0 || hiddenByTranslator)
          )
        })
        const outermost = matches.filter(
          (element) => !matches.some((other) => other !== element && other.contains(element))
        )
        if (outermost.length) return outermost
      }
      return []
    }

    private isDomCaptionHiddenByTranslator(
      element: HTMLElement,
      adapter: DomCaptionAdapter
    ): boolean {
      const root = element.getRootNode()
      if (!this.domNativeCaptionStyles.has(root as Document | ShadowRoot))
        return false
      return (adapter.nativeCaptionSelectors ?? []).some((selector) => {
        try {
          return element.matches(selector) || Boolean(element.closest(selector))
        } catch {
          return false
        }
      })
    }

    private hideDomNativeCaptions(adapter: DomCaptionAdapter): void {
      const selectors = adapter.nativeCaptionSelectors ?? []
      if (!selectors.length) return
      for (const root of this.getDomCaptionRoots()) {
        if (this.domNativeCaptionStyles.has(root)) continue
        const style = document.createElement("style")
        style.dataset.tktranslatorNativeCaptions = adapter.id
        style.textContent = selectors
          .flatMap((selector) => [
            `${selector}{visibility:hidden!important}`,
            `${selector} *{visibility:hidden!important}`
          ])
          .join("\n")
        if (root instanceof Document) {
          root.documentElement.append(style)
        } else {
          root.append(style)
        }
        this.domNativeCaptionStyles.set(root, style)
      }
    }

    private restoreDomNativeCaptions(): void {
      for (const style of this.domNativeCaptionStyles.values()) style.remove()
      this.domNativeCaptionStyles.clear()
    }

    private getVimeoCaptionDiagnostics(): string {
      const adapter = this.getDomCaptionAdapter()
      const playerRoot = this.getVimeoPlayerRoot()
      const roots = this.getDomCaptionRoots()
      const searchRoots = playerRoot
        ? [playerRoot, ...roots.filter((root) => root !== document)]
        : roots
      const selectorCounts = (adapter?.selectors ?? []).map((selector) => {
        const count = searchRoots.reduce((total, root) => {
          const descendants = root.querySelectorAll(selector).length
          const rootMatch =
            root instanceof HTMLElement && root.matches(selector) ? 1 : 0
          return total + descendants + rootMatch
        }, 0)
        return `${selector}=${count}`
      })
      const candidateNodes = Array.from(
        new Set(
          searchRoots.flatMap((root) =>
            (adapter?.selectors ?? []).flatMap((selector) =>
              Array.from(root.querySelectorAll<HTMLElement>(selector))
            )
          )
        )
      ).slice(0, 6)
      const candidateDetails = candidateNodes.map((element) => {
        const style = getComputedStyle(element)
        const rect = element.getBoundingClientRect()
        const className =
          typeof element.className === "string" ? element.className : ""
        const classSummary = className.trim().split(/\s+/u).slice(0, 2).join(".")
        const textLength = (element.innerText || element.textContent || "")
          .trim().length
        return `${element.tagName.toLowerCase()}${classSummary ? `.${classSummary}` : ""}{text=${textLength},display=${style.display},visibility=${style.visibility},opacity=${style.opacity},box=${Math.round(rect.width)}x${Math.round(rect.height)}}`
      })
      const video = this.video ?? this.findVisibleVideo()
      const textTracks = video
        ? Array.from(video.textTracks, (track) =>
            `${track.kind}:${track.language || "und"}:${track.mode}:${track.cues?.length ?? 0}`
          ).join(",") || "none"
        : "no-video"
      const trackElementCount = playerRoot?.querySelectorAll("track").length ?? 0
      const captionResources = Array.from(performance.getEntriesByType("resource"))
        .map((entry) => {
          try {
            const url = new URL(entry.name)
            if (
              !/(?:vimeo|vimeocdn)/iu.test(url.hostname) ||
              !/(?:caption|subtitle|texttrack|\.vtt$)/iu.test(url.pathname)
            ) {
              return undefined
            }
            return `${url.hostname}${url.pathname}`
          } catch {
            return undefined
          }
        })
        .filter((resource): resource is string => Boolean(resource))
      const recentCaptionResources = Array.from(new Set(captionResources)).slice(-5)
      const rootName = playerRoot
        ? `${playerRoot.tagName.toLowerCase()}${
            typeof playerRoot.className === "string" && playerRoot.className
              ? `.${playerRoot.className.trim().replace(/\s+/gu, ".")}`
              : ""
          }`
        : "not-found"
      return [
        `playerRoot=${rootName}`,
        `video=${video ? "found" : "not-found"}`,
        `textTracks=${textTracks}`,
        `trackElements=${trackElementCount}`,
        `shadowRoots=${roots.length - 1}`,
        `visibleCaptionElements=${this.getDomCaptionElements().length}`,
        `selectorMatches=[${selectorCounts.join("; ")}]`,
        `captionNodes=[${candidateDetails.join("; ")}]`,
        `captionResources=[${recentCaptionResources.join("; ") || "none"}]`
      ].join(" | ")
    }

    private observeDomCaptionShadowRoots(): void {
      const adapter = this.getDomCaptionAdapter()
      if (!adapter) return
      if (
        this.domObserver &&
        (adapter.id === "disney-plus" || adapter.id === "vimeo")
      ) {
        for (const root of this.getDomCaptionRoots().filter(
          (candidate): candidate is ShadowRoot => candidate !== document
        )) {
          if (this.observedCaptionShadowRoots.has(root)) continue
          this.domObserver.observe(root, {
            childList: true,
            characterData: true,
            subtree: true,
            attributes: true,
            attributeFilter: ["src"]
          })
          this.observedCaptionShadowRoots.add(root)
        }
      }
      if (
        this.liveCaptionMode &&
        this.selectedTrackId === `dom-${adapter.id}`
      ) {
        this.hideDomNativeCaptions(adapter)
      }
    }

    private findVimeoIframe(): HTMLIFrameElement | null {
      return (
        Array.from(document.querySelectorAll<HTMLIFrameElement>("iframe"))
          .filter((iframe) => {
            try {
              const url = new URL(iframe.src, location.href)
              return (
                url.hostname === "player.vimeo.com" &&
                url.pathname.startsWith("/video/") &&
                iframe.getClientRects().length > 0
              )
            } catch {
              return false
            }
          })
          .sort(
            (a, b) =>
              b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight
          )[0] ?? null
      )
    }

    private async initializeVimeo(): Promise<void> {
      const iframe = this.findVimeoIframe()
      if (!iframe) {
        console.info("[TabKeep字幕诊断] Vimeo 页面没有找到播放器 iframe，尝试通用 HTML5 字幕轨")
        await this.initializeHtml5()
        return
      }

      const VimeoPlayerConstructor = (globalThis as ManagerRegistry)
        .__tabKeepVimeoPlayerConstructor
      if (!VimeoPlayerConstructor) {
        this.fail("Vimeo 字幕组件尚未加载，请重新开启字幕翻译", "unsupported")
        return
      }

      try {
        const player = new VimeoPlayerConstructor(iframe)
        this.vimeoIframe = iframe
        this.vimeoFrameSrc = iframe.src
        this.vimeoPlayer = player
        await player.ready()
        if (!this.running || this.vimeoIframe !== iframe) return

        const playerTracks = await player.getTextTracks()
        const isCaptionTrack = (track: VimeoTextTrack) =>
          !!track.language &&
          (track.kind === "subtitles" || track.kind === "captions")
        const tracks = playerTracks.flatMap((track, index) =>
          isCaptionTrack(track)
            ? [
                {
                  id: `vimeo-${index}-${track.language}-${track.kind}`,
                  label: track.label || track.language,
                  language: track.language,
                  kind: track.kind,
                  source: "vimeo" as const
                }
              ]
            : []
        )
        console.info("[TabKeep字幕诊断] Vimeo 字幕轨列表", {
          iframeSrc: iframe.src,
          trackCount: tracks.length,
          tracks: tracks.map(({ label, language, kind }) => ({
            label,
            language,
            kind
          }))
        })
        if (!tracks.length) {
          this.fail("Vimeo 当前视频没有提供可读取的字幕轨", "unsupported")
          return
        }

        this.tracks = tracks
        this.vimeoOriginalTrack = playerTracks.find(
          (track) => track.mode === "showing" && isCaptionTrack(track)
        )
        player.on("timeupdate", this.vimeoTimeUpdated)
        player.on("cuechange", this.vimeoCueChanged)
        this.vimeoCurrentTime = await player.getCurrentTime()
        const showingIndex = playerTracks.findIndex(
          (track) => track.mode === "showing" && isCaptionTrack(track)
        )
        const selected =
          tracks.find((track) => track.id.startsWith(`vimeo-${showingIndex}-`)) ??
          tracks.find((track) => track.language.toLowerCase().startsWith("en")) ??
          tracks[0]
        if (selected) await this.selectTrack(selected.id)
      } catch (error) {
        console.warn("[TabKeep字幕诊断] Vimeo 字幕轨初始化失败", {
          errorName: error instanceof Error ? error.name : "unknown",
          error: error instanceof Error ? error.message : String(error)
        })
        this.fail(
          error instanceof Error
            ? `Vimeo 字幕轨读取失败：${error.message}`
            : "Vimeo 字幕轨读取失败",
          "unsupported"
        )
      }
    }

    private isTimedCueSentenceEnd(text: string): boolean {
      const ending = text.trim().replace(/["'”’）)\]]+$/u, "")
      if (/(?:\.{2,}|…)$/u.test(ending)) return false
      if (
        /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|U\.S|U\.K|A\.M|P\.M|e\.g|i\.e)\.$/iu.test(
          ending
        )
      ) {
        return false
      }
      return /[.!?。！？]$/u.test(ending)
    }

    private timedCueBoundaryStrength(text: string): number {
      if (this.isTimedCueSentenceEnd(text)) return 2
      const ending = text.trim().replace(/["'”’）)\]]+$/u, "")
      return /(?:\.{2,}|…|[,;:，；：、—–])$/u.test(ending) ? 1 : 0
    }

    private timedCueTextLength(text: string): number {
      return Array.from(text).length
    }

    private joinTimedCueText(previous: string, next: string): string {
      const left = previous.trimEnd()
      const right = next.trimStart()
      if (!left) return right
      if (!right) return left

      const lastCharacter = Array.from(left).at(-1) ?? ""
      const firstCharacter = Array.from(right)[0] ?? ""
      const eastAsianCharacter =
        /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
      const noSpaceAfter = /[([{“‘'\/\-–—]$/u.test(left)
      const noSpaceBefore = /^[,.;:!?，。！？；：、)\]}”’'\/\-–—]/u.test(right)
      if (
        noSpaceAfter ||
        noSpaceBefore ||
        eastAsianCharacter.test(lastCharacter) ||
        eastAsianCharacter.test(firstCharacter)
      ) {
        return `${left}${right}`
      }
      return `${left} ${right}`
    }

    private groupTimedCues(cues: VideoCue[]): VideoCue[] {
      const ordered = [...cues]
        .filter(
          (cue) =>
            cue.text.trim() &&
            Number.isFinite(cue.start) &&
            Number.isFinite(cue.end) &&
            cue.end > cue.start
        )
        .sort((a, b) => a.start - b.start || a.end - b.end)
      const groups: VideoCue[] = []
      let pending: VideoCue[] = []

      const pendingText = (items: VideoCue[]): string =>
        items.reduce(
          (text, cue) => this.joinTimedCueText(text, cue.text),
          ""
        )

      const emitPending = (count = pending.length): void => {
        if (count <= 0) return
        const items = pending.splice(0, count)
        const first = items[0]
        if (!first) return
        groups.push({
          ...first,
          key: `sentence-${first.key}`,
          start: first.start,
          end: Math.max(...items.map((cue) => cue.end)),
          text: pendingText(items)
        })
      }

      const findHardLimitSplit = (): number => {
        if (pending.length < 2) return 0

        let bestIndex = 0
        let bestScore = Number.POSITIVE_INFINITY
        let prefix = ""
        let prefixEnd = pending[0]?.end ?? 0
        for (let index = 1; index < pending.length; index += 1) {
          const cue = pending[index - 1]
          if (!cue) continue
          prefix = this.joinTimedCueText(prefix, cue.text)
          prefixEnd = Math.max(prefixEnd, cue.end)
          const strength = this.timedCueBoundaryStrength(cue.text)
          const charDistance = Math.abs(
            this.timedCueTextLength(prefix) - TIMED_CUE_GROUP_TARGET_CHARS
          )
          const durationDistance = Math.abs(
            prefixEnd - (pending[0]?.start ?? prefixEnd) -
              TIMED_CUE_GROUP_TARGET_DURATION_SECONDS
          ) * 12
          // Prefer a natural punctuation boundary, then the boundary nearest
          // the target size. If the track has no punctuation at all, the same
          // score falls back to the least harmful existing cue boundary.
          const score = charDistance + durationDistance - strength * 80
          if (score < bestScore) {
            bestScore = score
            bestIndex = index
          }
        }
        return bestIndex
      }

      for (const cue of ordered) {
        const text = cue.text.replace(/\s+/g, " ").trim()
        const previous = pending.at(-1)
        if (previous) {
          const gap = cue.start - previous.end
          const previousHasNaturalBoundary =
            this.timedCueBoundaryStrength(previous.text) > 0
          if (
            gap > TIMED_CUE_GROUP_HARD_GAP_SECONDS ||
            (gap > TIMED_CUE_GROUP_GAP_SECONDS &&
              previousHasNaturalBoundary)
          ) {
            emitPending()
          }
        }

        pending.push({ ...cue, text })

        while (pending.length) {
          const latest = pending.at(-1)
          if (!latest) break
          const textLength = this.timedCueTextLength(pendingText(pending))
          const duration = latest.end - (pending[0]?.start ?? latest.start)
          const boundaryStrength = this.timedCueBoundaryStrength(latest.text)
          const exceededHardLimit =
            textLength > TIMED_CUE_GROUP_HARD_MAX_CHARS ||
            duration > TIMED_CUE_GROUP_HARD_MAX_DURATION_SECONDS
          if (exceededHardLimit && pending.length > 1) {
            const splitIndex = findHardLimitSplit()
            emitPending(splitIndex || 1)
            continue
          }

          if (
            this.isTimedCueSentenceEnd(latest.text) ||
            ((textLength >= TIMED_CUE_GROUP_CLAUSE_BREAK_CHARS ||
              duration >= TIMED_CUE_GROUP_CLAUSE_BREAK_DURATION_SECONDS) &&
              boundaryStrength > 0)
          ) {
            emitPending()
            break
          }

          // The target is intentionally soft: when the sentence is still
          // open, keep collecting cues until punctuation or the hard guard.
          if (!exceededHardLimit) break

          break
        }
      }

      emitPending()

      return groups
    }

    private translationContextForCue(cue: VideoCue): string | undefined {
      if (this.liveCaptionMode) {
        return cue.key === this.liveCaptionDraftCueKey
          ? this.liveCaptionLastFinalizedText || undefined
          : undefined
      }

      const index = this.cues.findIndex((item) => item.key === cue.key)
      if (index < 0) return undefined
      const previous = this.cues[index - 1]
      const next = this.cues[index + 1]
      const context = [
        previous ? `前句：${previous.text}` : undefined,
        next ? `后句：${next.text}` : undefined
      ].filter((item): item is string => Boolean(item))
      return context.length ? context.join("\n") : undefined
    }

    private async initializeYoutube(): Promise<void> {
      if (!youtubeNonce) {
        this.fail("YouTube 字幕桥接未启动，请重新打开扩展后重试")
        return
      }
      try {
        let snapshot = await this.requestYoutube("list")
        for (
          let attempt = 0;
          attempt < 5 && !snapshot.tracks?.length;
          attempt += 1
        ) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 300))
          if (!this.running) return
          snapshot = await this.requestYoutube("list")
        }
        if (!this.running) return
        this.tracks = snapshot.tracks ?? []
        this.youtubeTitle = snapshot.videoTitle
        const selected =
          snapshot.selectedTrackId ?? this.defaultTrackId(this.tracks)
        if (!selected) {
          console.warn("[TabKeep字幕诊断] 没有可选择的 YouTube 字幕轨", {
            discoveredTrackCount: this.tracks.length,
            playerSelectedTrackFound: Boolean(snapshot.selectedTrackId),
            hasBridgeError: Boolean(snapshot.error)
          })
          this.fail(
            snapshot.error ?? "YouTube 当前没有提供可读取的字幕轨",
            "unsupported"
          )
          return
        }
        await this.selectTrack(selected)
      } catch (error) {
        console.warn("[TabKeep字幕诊断] 获取 YouTube 字幕轨列表失败", {
          errorName: error instanceof Error ? error.name : "unknown"
        })
        this.fail(error instanceof Error ? error.message : String(error))
      }
    }

    private async requestYoutube(
      action: string,
      trackId?: string
    ): Promise<NonNullable<YoutubeBridgeMessage["result"]>> {
      const requestId = `tkyt-${++this.requestNumber}`
      return await new Promise((resolve, reject) => {
        const timeout = window.setTimeout(() => {
          if (action === "cues") {
            console.warn("[TabKeep字幕诊断] 字幕时间轴请求超时", {
              action,
              timeoutMs: 12_000
            })
          }
          window.removeEventListener("message", listener)
          window.postMessage(
            {
              source: "tabkeep-tktranslator",
              nonce: youtubeNonce,
              action: "cancel",
              requestId
            },
            location.origin
          )
          reject(new Error("读取 YouTube 字幕超时"))
        }, 12_000)
        const listener = (event: MessageEvent<YoutubeBridgeMessage>) => {
          if (event.source !== window || event.origin !== location.origin)
            return
          const data = event.data
          if (
            data?.source !== "tabkeep-tktranslator-youtube" ||
            data.nonce !== youtubeNonce ||
            data.type !== "response" ||
            data.requestId !== requestId ||
            !data.result
          )
            return
          window.clearTimeout(timeout)
          window.removeEventListener("message", listener)
          resolve(data.result)
        }
        window.addEventListener("message", listener)
        window.postMessage(
          {
            source: "tabkeep-tktranslator",
            nonce: youtubeNonce,
            type: "request",
            requestId,
            action,
            trackId
          },
          location.origin
        )
      })
    }

    private async initializeHtml5(): Promise<void> {
      this.html5InitGeneration += 1
      this.html5InitializeRequested = true
      if (this.html5Initializing) return
      this.html5Initializing = true
      try {
        while (this.html5InitializeRequested && this.running) {
          this.html5InitializeRequested = false
          const generation = this.html5InitGeneration
          await this.initializeHtml5Internal(generation)
        }
      } finally {
        this.html5Initializing = false
      }
    }

    private async initializeHtml5Internal(generation: number): Promise<void> {
      const video = this.findVisibleVideo()
      if (!video) {
        if (this.getDomCaptionAdapter()) {
          this.activateDomCaptionMode()
          return
        }
        this.fail("当前页面没有可用的视频播放器", "unsupported")
        return
      }
      this.setActiveVideo(video)

      let nativeTracks = this.readHtml5Tracks()
      if (nativeTracks.length) this.restoreDomNativeCaptions()
      if (!nativeTracks.length) {
        if (this.getDomCaptionAdapter()) {
          this.activateDomCaptionMode()
          return
        }
        this.status = "detecting"
        this.error = undefined
        this.observePage()
        window.clearTimeout(this.trackDiscoveryTimer)
        this.trackDiscoveryTimer = window.setTimeout(() => {
          if (this.running && !this.tracks.length) {
            this.fail("当前视频没有提供可读取的 HTML5 字幕轨", "unsupported")
          }
        }, 3_000)
        this.emitProgress()
        return
      }
      window.clearTimeout(this.trackDiscoveryTimer)
      this.trackDiscoveryTimer = undefined

      const initiallyShowing = nativeTracks.find(
        ({ track }) => track.mode === "showing"
      )
      for (const { track } of nativeTracks) {
        this.previousModes.push({ track, mode: track.mode })
        // hidden 会加载 cue，但不会让浏览器再画一层原生字幕。
        track.mode = "hidden"
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 400))
      if (!this.running || generation !== this.html5InitGeneration) return
      nativeTracks = this.readHtml5Tracks()
      for (const { track } of nativeTracks) {
        if (this.previousModes.some((item) => item.track === track)) continue
        this.previousModes.push({ track, mode: track.mode })
        track.mode = "hidden"
      }
      this.tracks = nativeTracks.map(({ track, index }) => ({
        id: `html5-${index}-${track.language || "und"}-${track.kind}`,
        label: track.label || track.language || `字幕轨 ${index + 1}`,
        language: track.language || "",
        kind: track.kind,
        source: "html5"
      }))
      const preferred =
        initiallyShowing ??
        nativeTracks.find(({ track }) =>
          track.language.toLowerCase().startsWith("en")
        ) ??
        nativeTracks[0]
      await this.selectTrack(
        `html5-${preferred.index}-${preferred.track.language || "und"}-${preferred.track.kind}`
      )
      if (!this.running || generation !== this.html5InitGeneration) return
      this.mountUi()
      this.observePage()
      this.status = "active"
      this.error = undefined
      this.refreshHtmlCues()
    }

    private activateDomCaptionMode(): void {
      const adapter = this.getDomCaptionAdapter()
      if (!adapter) return
      window.clearTimeout(this.trackDiscoveryTimer)
      this.trackDiscoveryTimer = undefined
      this.cancelTranslationRequests()
      this.activeTextTrack?.removeEventListener(
        "cuechange",
        this.textTrackCueChanged
      )
      this.activeTextTrack = undefined
      for (const item of this.previousModes) item.track.mode = item.mode
      this.previousModes.length = 0
      this.tracks = [
        {
          id: `dom-${adapter.id}`,
          label: `${adapter.label}当前字幕`,
          language: "",
          kind: "captions",
          source: "dom"
        }
      ]
      this.selectedTrackId = `dom-${adapter.id}`
      this.cues = []
      this.translations.clear()
      this.translatedSourceTexts.clear()
      this.failures.clear()
      this.pending.clear()
      this.pendingSourceTexts.clear()
      this.translatedCount = 0
      this.failedCount = 0
      this.liveCaptionMode = true
      this.liveCaptionSequence = 0
      this.notice =
        adapter.id === "vimeo"
          ? "正在监听 Vimeo 播放器字幕，检测到后会自动翻译"
          : `${adapter.label}字幕会随播放逐条读取和翻译`
      this.error = undefined
      this.status = "active"
      if (adapter.id === "vimeo") {
        this.vimeoFirstDomCaptionLogged = false
        this.vimeoFirstTranslationRequestLogged = false
        this.vimeoFirstTranslationResultLogged = false
        console.info(
          `[TabKeep字幕诊断] Vimeo 已切换到页面字幕监听模式：${this.getVimeoCaptionDiagnostics()}`
        )
      }
      this.resetLiveCaptionDraft()
      this.mountUi()
      this.observePage()
      this.observeDomCaptionShadowRoots()
      this.hideDomNativeCaptions(adapter)
      this.captureDomCaption()
      this.emitProgress()
    }

    private getVideoSource(video: HTMLVideoElement): string {
      return video.currentSrc || video.src || video.querySelector("source")?.src || ""
    }

    private defaultTrackId(tracks: BridgeTrack[]): string | undefined {
      return tracks.find((track) => track.kind !== "asr")?.id ?? tracks[0]?.id
    }

    private readHtml5Tracks(): Array<{ track: TextTrack; index: number }> {
      if (!this.video) return []
      return Array.from(this.video.textTracks)
        .map((track, index) => ({ track, index }))
        .filter(
          ({ track }) => track.kind === "subtitles" || track.kind === "captions"
        )
    }

    private refreshHtmlTrackList(): void {
      if (!this.video) return
      this.tracks = this.readHtml5Tracks().map(({ track, index }) => ({
        id: `html5-${index}-${track.language || "und"}-${track.kind}`,
        label: track.label || track.language || `字幕轨 ${index + 1}`,
        language: track.language || "",
        kind: track.kind,
        source: "html5"
      }))
      if (
        this.selectedTrackId &&
        !this.tracks.some((track) => track.id === this.selectedTrackId)
      ) {
        this.selectedTrackId = undefined
      }
      if (!this.selectedTrackId && this.tracks.length) {
        void this.selectTrack(this.tracks[0].id)
      } else if (this.selectedTrackId) {
        this.refreshHtmlCues()
      }
      this.emitProgress()
    }

    private async selectTrack(
      trackId: string
    ): Promise<TKtranslatorVideoResponse> {
      if (!this.running) return this.getStatus()
      const selected = this.tracks.find((track) => track.id === trackId)
      if (!selected) return this.getStatus()
      this.cancelTranslationRequests()
      const selectionGeneration = this.generation
      this.activeTextTrack?.removeEventListener(
        "cuechange",
        this.textTrackCueChanged
      )
      this.activeTextTrack = undefined
      this.selectedTrackId = trackId
      this.translations.clear()
      this.translatedSourceTexts.clear()
      this.failures.clear()
      this.pending.clear()
      this.pendingSourceTexts.clear()
      this.cues = []
      this.liveCaptionMode = false
      this.notice = undefined
      this.resetLiveCaptionDraft()
      this.translatedCount = 0
      this.failedCount = 0
      this.error = undefined
      if (selected.source === "dom") {
        const adapter = this.getDomCaptionAdapter()
        if (!adapter) {
          this.fail("当前页面字幕区域已不可用", "unsupported")
          return this.getStatus()
        }
        this.liveCaptionMode = true
        this.liveCaptionSequence = 0
        this.notice =
          adapter.id === "vimeo"
            ? "正在监听 Vimeo 播放器字幕，检测到后会自动翻译"
            : `${adapter.label}字幕会随播放逐条读取和翻译`
        this.status = "active"
        this.error = undefined
        this.mountUi()
        this.observePage()
        this.observeDomCaptionShadowRoots()
        this.hideDomNativeCaptions(adapter)
        this.captureDomCaption()
      } else if (selected.source === "vimeo") {
        const player = this.vimeoPlayer
        if (!player) {
          this.fail("Vimeo 播放器已经关闭，请重新开启字幕翻译", "unsupported")
          return this.getStatus()
        }
        this.status = "translating"
        this.liveCaptionMode = true
        this.notice = "Vimeo 字幕会随播放逐条翻译，不能提前翻译整段视频"
        this.liveCaptionSequence = 0
        this.liveCaptionText = ""
        this.emitProgress()
        try {
          await player.enableTextTrack(
            selected.language,
            selected.kind,
            false
          )
          if (
            !this.running ||
            this.generation !== selectionGeneration ||
            this.selectedTrackId !== trackId
          )
            return this.getStatus()
          this.vimeoCurrentTime = await player.getCurrentTime()
          this.mountUi()
          this.observePage()
          this.status = "active"
          this.error = undefined
          this.syncToTime()
        } catch (error) {
          if (this.running && this.selectedTrackId === trackId) {
            console.warn("[TabKeep字幕诊断] Vimeo 字幕轨选择失败", {
              language: selected.language,
              kind: selected.kind,
              errorName: error instanceof Error ? error.name : "unknown"
            })
            this.fail(
              error instanceof Error
                ? `无法启用 Vimeo 字幕轨：${error.message}`
                : "无法启用 Vimeo 字幕轨",
              "unsupported"
            )
          }
        }
      } else if (selected.source === "youtube") {
        this.status = "translating"
        this.emitProgress()
        try {
          const snapshot = await this.requestYoutube("cues", trackId)
          if (
            !this.running ||
            this.generation !== selectionGeneration ||
            this.selectedTrackId !== trackId
          )
            return this.getStatus()
          if (!snapshot.ok || !snapshot.cues?.length) {
            if (!snapshot.liveCaptionMode) {
              this.fail(
                snapshot.error ?? "所选字幕轨没有可翻译的文字",
                "unsupported"
              )
              return this.getStatus()
            }
          }
          if (!snapshot.ok) {
            this.fail(
              snapshot.error ?? "所选字幕轨没有可翻译的文字",
              "unsupported"
            )
            return this.getStatus()
          }
          this.liveCaptionMode = Boolean(snapshot.liveCaptionMode)
          this.notice = snapshot.notice
          const selectedTrack = this.tracks.find((track) => track.id === trackId)
          console.info("[TabKeep字幕诊断] 字幕读取模式", {
            mode: this.liveCaptionMode ? "播放器当前字幕" : "带时间轴字幕轨",
            language: selectedTrack?.language,
            kind: selectedTrack?.kind,
            trackCueCount: snapshot.cues?.length ?? 0,
            notice: snapshot.notice
          })
          this.resetLiveCaptionDraft()
          this.liveCaptionSequence = 0
          const orderedCues = (snapshot.cues ?? []).sort(
            (a, b) => a.start - b.start || a.end - b.end
          )
          this.cues = this.liveCaptionMode
            ? orderedCues
            : this.groupTimedCues(orderedCues)
          if (!this.liveCaptionMode) {
            const unitLengths = this.cues.map((cue) =>
              this.timedCueTextLength(cue.text)
            )
            console.info("[TabKeep字幕诊断] 字幕句组", {
              sourceCueCount: orderedCues.length,
              translationUnitCount: this.cues.length,
              targetChars: TIMED_CUE_GROUP_TARGET_CHARS,
              hardMaxChars: TIMED_CUE_GROUP_HARD_MAX_CHARS,
              maxSourceCueChars: orderedCues.reduce(
                (max, cue) =>
                  Math.max(max, this.timedCueTextLength(cue.text)),
                0
              ),
              maxTranslationUnitChars: unitLengths.reduce(
                (max, length) => Math.max(max, length),
                0
              ),
              unitsOverTarget: unitLengths.filter(
                (length) => length > TIMED_CUE_GROUP_TARGET_CHARS
              ).length
            })
          }
          this.youtubeTitle = snapshot.videoTitle ?? this.youtubeTitle
          const video = document.querySelector<HTMLVideoElement>(
            "#movie_player video"
          )
          if (!video) {
            this.fail("YouTube 播放器尚未准备好", "unsupported")
            return this.getStatus()
          }
          this.setActiveVideo(video)
          this.hideYoutubeNativeCaptions()
          this.mountUi()
          this.observePage()
          this.status = "active"
          this.error = undefined
          if (this.liveCaptionMode) this.captureYoutubeCaption()
          this.syncToTime()
        } catch (error) {
          if (this.running && this.selectedTrackId === trackId) {
            console.warn("[TabKeep字幕诊断] 初始化所选字幕轨失败", {
              language: selected.language,
              kind: selected.kind,
              source: selected.source,
              errorName: error instanceof Error ? error.name : "unknown"
            })
            this.fail(error instanceof Error ? error.message : String(error))
          }
        }
      } else {
        const index = Number(trackId.split("-")[1])
        const nativeTrack = this.video?.textTracks[index]
        if (!nativeTrack) {
          this.fail("所选字幕轨已经从页面移除", "unsupported")
          return this.getStatus()
        }
        nativeTrack.mode = "hidden"
        this.activeTextTrack = nativeTrack
        nativeTrack.addEventListener("cuechange", this.textTrackCueChanged)
        let cues = nativeTrack.cues ? Array.from(nativeTrack.cues) : []
        for (
          let attempt = 0;
          attempt < 15 && !cues.length && this.running;
          attempt += 1
        ) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 100))
          if (this.generation !== selectionGeneration) return this.getStatus()
          cues = nativeTrack.cues ? Array.from(nativeTrack.cues) : []
        }
        const htmlCues = cues
          .flatMap((cue, cueIndex) => {
            const text = this.toPlainText((cue as VTTCue).text ?? "")
            return text && cue.endTime > cue.startTime
              ? [
                  {
                    key: `${trackId}-${cueIndex}-${cue.startTime}`,
                    start: cue.startTime,
                    end: cue.endTime,
                    text
                  }
                ]
              : []
          })
          .sort((a, b) => a.start - b.start || a.end - b.end)
        this.cues = this.groupTimedCues(htmlCues)
        if (!this.cues.length) {
          if (this.getDomCaptionAdapter()) {
            this.activateDomCaptionMode()
            return this.getStatus()
          }
          this.fail("字幕轨已找到，但浏览器尚未载入字幕文字", "unsupported")
          return this.getStatus()
        }
        this.mountUi()
        this.observePage()
        this.status = "active"
        this.error = undefined
        this.syncToTime()
      }
      this.emitProgress()
      return this.getStatus()
    }

    private refreshHtmlCues(): void {
      if (
        !this.running ||
        !this.video ||
        !this.selectedTrackId?.startsWith("html5-")
      )
        return
      const index = Number(this.selectedTrackId.split("-")[1])
      const track = this.video.textTracks[index]
      if (!track?.cues) return
      const cues = Array.from(track.cues).flatMap((cue, cueIndex) => {
        const text = this.toPlainText((cue as VTTCue).text ?? "")
        return text && cue.endTime > cue.startTime
          ? [
              {
                key: `${this.selectedTrackId}-${cueIndex}-${cue.startTime}-${text}`,
                start: cue.startTime,
                end: cue.endTime,
                text
              }
            ]
          : []
      })
      this.cues = this.groupTimedCues(
        cues.sort((a, b) => a.start - b.start || a.end - b.end)
      )
      if (
        this.cues.length &&
        (this.status === "unsupported" || this.status === "error")
      ) {
        this.status = "active"
        this.error = undefined
        this.mountUi()
        this.observePage()
        this.emitProgress()
      }
      this.syncToTime()
    }

    private toPlainText(value: string): string {
      const withoutMarkup = value.replace(/<[^>]*>/g, " ")
      const decoded = withoutMarkup.replace(
        /&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi,
        (entity, code: string) => {
          if (code[0] === "#") {
            const codePoint = code[1]?.toLowerCase() === "x"
              ? Number.parseInt(code.slice(2), 16)
              : Number.parseInt(code.slice(1), 10)
            return Number.isInteger(codePoint) &&
              codePoint >= 0 &&
              codePoint <= 0x10ffff &&
              !(codePoint >= 0xd800 && codePoint <= 0xdfff)
              ? String.fromCodePoint(codePoint)
              : entity
          }
          const named: Record<string, string> = {
            amp: "&",
            lt: "<",
            gt: ">",
            quot: '"',
            apos: "'",
            nbsp: "\u00a0"
          }
          return named[code.toLowerCase()] ?? entity
        }
      )
      return decoded.replace(/\s+/g, " ").trim()
    }

    private syncToTime(): void {
      if (!this.running || (!this.video && !this.vimeoIframe)) return
      const time = this.currentMediaTime()
      if (this.liveCaptionMode) {
        this.renderLiveCaptionHistory()
        void this.pumpTranslations(time)
        return
      }
      if (!this.cues.length) {
        this.renderCue(undefined)
        return
      }
      const cue = this.findCue(time)
      this.renderCue(cue)
      void this.pumpTranslations(time)
    }

    private currentMediaTime(): number {
      return this.video?.currentTime ?? this.vimeoCurrentTime
    }

    private findCue(time: number): VideoCue | undefined {
      let low = 0
      let high = this.cues.length - 1
      while (low <= high) {
        const mid = (low + high) >> 1
        const cue = this.cues[mid]
        if (time < cue.start) high = mid - 1
        else if (time >= cue.end) low = mid + 1
        else return cue
      }
      return undefined
    }

    private captureYoutubeCaption(): void {
      if (!this.running || !this.liveCaptionMode || !this.video) return
      const snapshot = Array.from(
        document.querySelectorAll<HTMLElement>(
          "#movie_player .ytp-caption-window-container .ytp-caption-segment"
        )
      )
        .map((segment) => segment.textContent || segment.innerText || "")
        .join(" ")
        .replace(/\s+/g, " ")
        .trim()
      if (snapshot === this.liveCaptionText) return

      const time = this.video.currentTime
      if (!Number.isFinite(time)) return
      const observedAt = performance.now()
      const text = this.normalizeLiveCaptionSnapshot(snapshot)
      this.liveCaptionText = snapshot

      if (text && !this.vimeoFirstDomCaptionLogged && this.getDomCaptionAdapter()?.id === "vimeo") {
        this.vimeoFirstDomCaptionLogged = true
        console.info(
          `[TabKeep字幕诊断] Vimeo 首次读到字幕：chars=${Array.from(text).length} | videoTime=${time.toFixed(2)}`
        )
      }

      if (!snapshot) {
        this.finalizeLiveCaptionDraft()
      } else {
        let nextText = this.removeRecentFinalizedOverlap(text)
        if (!nextText) {
          this.syncToTime()
          return
        }

        if (this.liveCaptionDraftText) {
          const mergedText = this.mergeLiveCaptionContinuation(
            this.liveCaptionDraftText,
            nextText
          )
          if (mergedText === undefined) {
            this.finalizeLiveCaptionDraft()
          } else {
            nextText = mergedText
          }
        }

        if (!this.liveCaptionDraftText) {
          this.liveCaptionDraftStart = time
          this.liveCaptionDraftText = nextText
          const cue: VideoCue = {
            key: `yt-live-${++this.liveCaptionSequence}-${time.toFixed(3)}`,
            start: time,
            end: Math.max(time + 1, time + 8),
            text: nextText,
            firstObservedAt: observedAt,
            lastObservedAt: observedAt
          }
          this.liveCaptionDraftCueKey = cue.key
          this.cues.push(cue)
          console.debug("[TabKeep字幕性能] 检测到播放器字幕", {
            cueId: cue.key,
            videoTime: Number(time.toFixed(2))
          })
        } else {
          this.liveCaptionDraftText = nextText
        }
        const draftCue = this.cues.find(
          (cue) => cue.key === this.liveCaptionDraftCueKey
        )
        if (draftCue) {
          draftCue.text = nextText
          draftCue.end = Math.max(draftCue.start + 1, time + 8)
          draftCue.lastObservedAt = observedAt
          this.failures.delete(draftCue.key)
        }
        this.scheduleLiveCaptionSend()
      }

      this.syncToTime()
      this.emitProgress()
    }

    private captureVimeoCaption(payload: VimeoCueChangePayload): void {
      if (
        !this.running ||
        !this.liveCaptionMode ||
        !this.selectedTrackId?.startsWith("vimeo-")
      ) {
        return
      }
      const selected = this.tracks.find(
        (track) => track.id === this.selectedTrackId
      )
      if (!selected) return
      if (payload.language && payload.language !== selected.language) return
      if (payload.kind && payload.kind !== selected.kind) return

      const snapshot = this.normalizeLiveCaptionSnapshot(
        (payload.cues ?? [])
          .map((cue) => this.toPlainText(cue.text ?? cue.html ?? ""))
          .filter(Boolean)
          .join(" ")
      )
      const time = this.vimeoCurrentTime
      if (!Number.isFinite(time)) return
      if (
        snapshot === this.liveCaptionText &&
        Math.abs(time - (this.liveCaptionDraftStart ?? time)) < 0.75
      ) {
        return
      }
      this.liveCaptionText = snapshot

      if (!snapshot) {
        if (this.liveCaptionDraftText) this.finalizeLiveCaptionDraft()
      } else {
        if (this.liveCaptionDraftText) this.finalizeLiveCaptionDraft()
        const observedAt = performance.now()
        const cue: VideoCue = {
          key: `vimeo-live-${++this.liveCaptionSequence}-${time.toFixed(3)}`,
          start: time,
          end: Math.max(time + 1, time + 8),
          text: snapshot,
          firstObservedAt: observedAt,
          lastObservedAt: observedAt
        }
        this.liveCaptionDraftStart = time
        this.liveCaptionDraftText = snapshot
        this.liveCaptionDraftCueKey = cue.key
        this.cues.push(cue)
        console.debug("[TabKeep字幕性能] 检测到 Vimeo 字幕", {
          cueId: cue.key,
          videoTime: Number(time.toFixed(2)),
          chars: Array.from(snapshot).length
        })
        this.scheduleLiveCaptionSend()
      }

      this.syncToTime()
      this.emitProgress()
    }

    private captureDomCaption(): void {
      const adapter = this.getDomCaptionAdapter()
      if (
        !this.running ||
        !this.liveCaptionMode ||
        !this.selectedTrackId?.startsWith("dom-") ||
        !adapter
      ) {
        return
      }
      const snapshot = this.normalizeLiveCaptionSnapshot(
        this.getDomCaptionElements()
          .map((element) => element.innerText || element.textContent || "")
          .filter(Boolean)
          .join(" ")
      )
      if (snapshot === this.liveCaptionText) return

      const time = this.currentMediaTime()
      if (!Number.isFinite(time)) return
      const observedAt = performance.now()
      const text = this.normalizeLiveCaptionSnapshot(snapshot)
      this.liveCaptionText = snapshot

      if (!snapshot) {
        this.finalizeLiveCaptionDraft()
      } else {
        let nextText = this.removeRecentFinalizedOverlap(text)
        if (!nextText) {
          this.syncToTime()
          return
        }

        if (this.liveCaptionDraftText) {
          const mergedText = this.mergeLiveCaptionContinuation(
            this.liveCaptionDraftText,
            nextText
          )
          if (mergedText === undefined) {
            this.finalizeLiveCaptionDraft()
          } else {
            nextText = mergedText
          }
        }

        if (!this.liveCaptionDraftText) {
          this.liveCaptionDraftStart = time
          this.liveCaptionDraftText = nextText
          const cue: VideoCue = {
            key: `site-live-${adapter.id}-${++this.liveCaptionSequence}-${time.toFixed(3)}`,
            start: time,
            end: Math.max(time + 1, time + 8),
            text: nextText,
            firstObservedAt: observedAt,
            lastObservedAt: observedAt
          }
          this.liveCaptionDraftCueKey = cue.key
          this.cues.push(cue)
          console.debug("[TabKeep字幕性能] 检测到播放器字幕", {
            site: adapter.id,
            chars: Array.from(nextText).length,
            videoTime: Number(time.toFixed(2))
          })
        } else {
          this.liveCaptionDraftText = nextText
        }
        const draftCue = this.cues.find(
          (cue) => cue.key === this.liveCaptionDraftCueKey
        )
        if (draftCue) {
          draftCue.text = nextText
          draftCue.end = Math.max(draftCue.start + 1, time + 8)
          draftCue.lastObservedAt = observedAt
          this.failures.delete(draftCue.key)
        }
        this.scheduleLiveCaptionSend()
      }

      this.syncToTime()
      this.emitProgress()
    }

    private normalizeLiveCaptionSnapshot(value: string): string {
      return value.replace(/\s+/g, " ").trim()
    }

    private isLiveCaptionCue(cue: VideoCue): boolean {
      return (
        cue.key.startsWith("yt-live-") ||
        cue.key.startsWith("vimeo-live-") ||
        cue.key.startsWith("site-live-")
      )
    }

    private liveCaptionTokens(value: string): Array<{
      value: string
      start: number
      end: number
    }> {
      const pattern =
        /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu
      return Array.from(value.matchAll(pattern), (match) => {
        const start = match.index ?? 0
        return {
          value: match[0].toLocaleLowerCase(),
          start,
          end: start + match[0].length
        }
      })
    }

    private hasMeaningfulLiveCaptionOverlap(
      tokens: Array<{ value: string }>,
      overlap: number
    ): boolean {
      if (overlap < 1) return false
      const overlapping = tokens.slice(0, overlap)
      const isEastAsian = overlapping.some((token) =>
        /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(
          token.value
        )
      )
      const letters = overlapping.reduce(
        (total, token) => total + Array.from(token.value).length,
        0
      )
      return isEastAsian ? overlap >= 4 : overlap >= 2 && letters >= 8
    }

    private removeRecentFinalizedOverlap(value: string): string {
      if (
        !this.liveCaptionLastFinalizedText ||
        Date.now() - this.liveCaptionLastFinalizedAt > 3_000
      ) {
        return value
      }

      const previousTokens = this.liveCaptionTokens(
        this.liveCaptionLastFinalizedText
      )
      const nextTokens = this.liveCaptionTokens(value)
      if (!previousTokens.length || !nextTokens.length) return value

      let overlap = 0
      const previousIsFullPrefix =
        previousTokens.length <= nextTokens.length &&
        previousTokens.every(
          (token, index) => token.value === nextTokens[index]?.value
        )
      if (
        previousIsFullPrefix &&
        (previousTokens.length >= 2 ||
          Array.from(previousTokens[0].value).length >= 8)
      ) {
        overlap = previousTokens.length
      } else {
        const maxOverlap = Math.min(previousTokens.length, nextTokens.length)
        for (let size = maxOverlap; size > 0; size -= 1) {
          const isSuffix = previousTokens
            .slice(-size)
            .every((token, index) => token.value === nextTokens[index]?.value)
          if (
            isSuffix &&
            this.hasMeaningfulLiveCaptionOverlap(nextTokens, size)
          ) {
            overlap = size
            break
          }
        }
      }
      if (!this.hasMeaningfulLiveCaptionOverlap(nextTokens, overlap)) return value

      const tail = value
        .slice(nextTokens[overlap - 1].end)
        .replace(/^[\s,.;:!?，。；：！？]+/u, "")
        .trimStart()
      return tail
    }

    private countLiveCaptionUnits(text: string): number {
      const normalized = text.trim()
      if (!normalized) return 0
      // 东亚文字按字符计数，其它文字按词计数，仅用于诊断日志。
      if (
        /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(
          normalized
        )
      ) {
        return Array.from(normalized.replace(/\s+/g, "")).length
      }
      return (
        normalized.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) ?? []
      ).length
    }

    private mergeLiveCaptionContinuation(
      previous: string,
      next: string
    ): string | undefined {
      const previousTokens = this.liveCaptionTokens(previous)
      const nextTokens = this.liveCaptionTokens(next)
      if (!previousTokens.length || !nextTokens.length) return undefined

      const isPrefix = (
        shorter: Array<{ value: string }>,
        longer: Array<{ value: string }>
      ) => shorter.every((token, index) => token.value === longer[index]?.value)
      if (isPrefix(previousTokens, nextTokens)) return next
      if (isPrefix(nextTokens, previousTokens)) return next

      const maxOverlap = Math.min(previousTokens.length, nextTokens.length)
      let overlap = 0
      for (let size = maxOverlap; size > 0; size -= 1) {
        const matches = previousTokens
          .slice(-size)
          .every((token, index) => token.value === nextTokens[index]?.value)
        if (matches && this.hasMeaningfulLiveCaptionOverlap(nextTokens, size)) {
          overlap = size
          break
        }
      }
      if (!overlap) return undefined

      const tail = next.slice(nextTokens[overlap - 1].end).trimStart()
      if (!tail) return previous

      const left = previous.trimEnd().replace(/[\s,.;:!?，。；：！？]+$/u, "")
      const needsSpace =
        /[\p{L}\p{N}]$/u.test(left) && /^[\p{L}\p{N}]/u.test(tail)
      return `${left}${needsSpace ? " " : ""}${tail}`
    }

    private liveCaptionEndsSentence(text: string): boolean {
      return /[.!?。！？]["'”’）)\]]*$/u.test(text.trim())
    }

    private shouldSubmitLiveDraft(cue: VideoCue, now = performance.now()): boolean {
      if (cue.key !== this.liveCaptionDraftCueKey) return true
      if (cue.text === this.liveCaptionLastSubmittedText) return false
      if (this.liveCaptionEndsSentence(cue.text)) return true

      const baseline =
        this.liveCaptionLastSubmittedAt ?? cue.firstObservedAt ?? now
      const waitMs = this.liveCaptionLastSubmittedText
        ? LIVE_CAPTION_UPDATE_MAX_WAIT_MS
        : LIVE_CAPTION_FIRST_SEND_MS
      return now - baseline >= waitMs
    }

    private scheduleLiveCaptionSend(): void {
      const cue = this.cues.find(
        (item) => item.key === this.liveCaptionDraftCueKey
      )
      if (!cue || cue.text === this.liveCaptionLastSubmittedText) return

      if (this.shouldSubmitLiveDraft(cue)) {
        window.clearTimeout(this.liveCaptionSendTimer)
        this.liveCaptionSendTimer = undefined
        void this.pumpTranslations(this.currentMediaTime() || cue.start)
        return
      }
      if (this.liveCaptionSendTimer !== undefined) return

      const now = performance.now()
      const baseline =
        this.liveCaptionLastSubmittedAt ?? cue.firstObservedAt ?? now
      const waitMs = this.liveCaptionLastSubmittedText
        ? LIVE_CAPTION_UPDATE_MAX_WAIT_MS
        : LIVE_CAPTION_FIRST_SEND_MS
      const delay = Math.max(0, baseline + waitMs - now)
      this.liveCaptionSendTimer = window.setTimeout(() => {
        this.liveCaptionSendTimer = undefined
        void this.pumpTranslations(this.currentMediaTime() || cue.start)
      }, delay)
    }

    private finalizeLiveCaptionDraft(): void {
      window.clearTimeout(this.liveCaptionSendTimer)
      this.liveCaptionSendTimer = undefined
      const text = this.liveCaptionDraftText.trim()
      const start = this.liveCaptionDraftStart ?? this.currentMediaTime()
      const cue = this.cues.find(
        (item) => item.key === this.liveCaptionDraftCueKey
      )
      this.liveCaptionDraftText = ""
      this.liveCaptionDraftStart = undefined
      this.liveCaptionDraftCueKey = undefined
      this.liveCaptionLastSubmittedText = ""
      this.liveCaptionLastSubmittedAt = undefined
      if (!text) return

      const now = this.currentMediaTime() || start
      if (cue) {
        cue.text = text
        cue.end = Math.max(start + 1, now + 8)
        cue.lastObservedAt = performance.now()
      }
      this.liveCaptionLastFinalizedText = text
      this.liveCaptionLastFinalizedAt = Date.now()
      if (this.cues.length > 60) {
        const removed = this.cues.splice(0, this.cues.length - 60)
        for (const oldCue of removed) {
          this.translations.delete(oldCue.key)
          this.translatedSourceTexts.delete(oldCue.key)
          this.failures.delete(oldCue.key)
        }
      }
    }

    private resetLiveCaptionDraft(): void {
      window.clearTimeout(this.liveCaptionSendTimer)
      this.liveCaptionSendTimer = undefined
      this.liveCaptionText = ""
      this.liveCaptionDraftText = ""
      this.liveCaptionDraftStart = undefined
      this.liveCaptionDraftCueKey = undefined
      this.liveCaptionLastSubmittedText = ""
      this.liveCaptionLastSubmittedAt = undefined
      this.liveCaptionLastFinalizedText = ""
      this.liveCaptionLastFinalizedAt = Number.NEGATIVE_INFINITY
      this.renderedLiveCaptionKeys = undefined
    }
    private pumpTranslations(currentTime: number): void {
      if (!this.running) return
      this.cancelOutdatedRequests(currentTime)

      const horizonEnd = currentTime + 45
      const upcoming = this.liveCaptionMode
        ? this.cues
            .filter((cue) => this.isLiveCaptionCue(cue))
            .slice(-2)
            .reverse()
        : this.cues.filter(
            (cue) => cue.end > currentTime && cue.start <= horizonEnd
          )
      const candidates = upcoming.filter(
        (cue) =>
          (!this.liveCaptionMode || this.shouldSubmitLiveDraft(cue)) &&
          this.translatedSourceTexts.get(cue.key) !== cue.text &&
          this.pendingSourceTexts.get(cue.key) !== cue.text &&
          (this.failures.get(cue.key) ?? 0) <= Date.now()
      )
      if (!candidates.length) return

      const availableSlots =
        MAX_CONCURRENT_TRANSLATIONS - this.activeTranslationRequests.size
      if (availableSlots <= 0) return
      const generation = this.generation
      let started = 0
      for (const cue of candidates) {
        if (started >= availableSlots) break
        const text = cue.text
        if (Array.from(text).length > 12_000) {
          this.failures.set(cue.key, Date.now() + 60_000)
          this.failedCount += 1
          continue
        }
        const requestId = `${generation}-${++this.requestNumber}`
        const startedAt = performance.now()
        const request: ActiveTranslationRequest = {
          cueKey: cue.key,
          text,
          generation,
          startedAt
        }
        this.activeTranslationRequests.set(requestId, request)
        this.pendingSourceTexts.set(cue.key, text)
        this.pending.add(cue.key)
        if (cue.key === this.liveCaptionDraftCueKey) {
          this.liveCaptionLastSubmittedText = text
          this.liveCaptionLastSubmittedAt = startedAt
        }
        this.status = "translating"
        if (this.liveCaptionMode) this.renderLiveCaptionHistory()
        else this.renderCue(this.findCue(currentTime))
        this.emitProgress()
        const context = this.translationContextForCue(cue)
        console.debug("[TabKeep字幕性能] 翻译请求开始", {
          cueId: cue.key,
          chars: Array.from(text).length,
          units: this.countLiveCaptionUnits(text),
          contextChars: context ? Array.from(context).length : 0,
          firstSeenToRequestMs:
            cue.firstObservedAt === undefined
              ? undefined
              : Math.round(startedAt - cue.firstObservedAt),
          sinceLastChangeMs:
            cue.lastObservedAt === undefined
              ? undefined
              : Math.round(startedAt - cue.lastObservedAt),
          activeRequests: this.activeTranslationRequests.size
        })
        if (
          this.selectedTrackId === "dom-vimeo" &&
          !this.vimeoFirstTranslationRequestLogged
        ) {
          this.vimeoFirstTranslationRequestLogged = true
          console.info(
            `[TabKeep字幕诊断] Vimeo 首次提交翻译：chars=${Array.from(text).length} | firstSeenToRequestMs=${cue.firstObservedAt === undefined ? "unknown" : Math.round(startedAt - cue.firstObservedAt)}`
          )
        }
        void this.translateCue(cue, text, requestId, request, context)
        started += 1
      }
    }

    private cancelOutdatedRequests(currentTime: number): void {
      const recentKeys = this.liveCaptionMode
        ? new Set(
            this.cues
              .filter((cue) => this.isLiveCaptionCue(cue))
              .slice(-2)
              .map((cue) => cue.key)
          )
        : new Set(
            this.cues
              .filter(
                (cue) =>
                  cue.end > currentTime && cue.start <= currentTime + 45
              )
              .map((cue) => cue.key)
          )
      let cancelled = false
      for (const [requestId, request] of this.activeTranslationRequests) {
        const cue = this.cues.find((item) => item.key === request.cueKey)
        const isOutdated =
          !recentKeys.has(request.cueKey) || !cue || cue.text !== request.text
        if (!isOutdated) continue

        cancelled = true
        this.activeTranslationRequests.delete(requestId)
        if (this.pendingSourceTexts.get(request.cueKey) === request.text) {
          this.pendingSourceTexts.delete(request.cueKey)
          this.pending.delete(request.cueKey)
        }
        void chrome.runtime
          .sendMessage({
            type: "TKTRANSLATOR_VIDEO_CANCEL_TRANSLATIONS",
            sessionId: this.sessionId,
            requestId
          })
          .catch(() => undefined)
        console.debug("[TabKeep字幕性能] 取消过期翻译", {
          cueId: request.cueKey,
          ageMs: Math.round(performance.now() - request.startedAt)
        })
      }
      if (cancelled && this.running && !this.activeTranslationRequests.size) {
        this.status = "active"
        this.emitProgress()
      }
    }

    private async translateCue(
      cue: VideoCue,
      text: string,
      requestId: string,
      request: ActiveTranslationRequest,
      context?: string
    ): Promise<void> {
      const generation = request.generation
      try {
        const response = (await chrome.runtime.sendMessage({
          type: "TKTRANSLATOR_VIDEO_TRANSLATE_BATCH",
          sessionId: this.sessionId,
          requestId,
          items: [{ id: cue.key, text }],
          sourceLang: "auto",
          targetLang: "简体中文",
          context
        })) as TranslationResponse | undefined
        if (
          this.activeTranslationRequests.get(requestId) !== request ||
          !this.running ||
          generation !== this.generation
        ) {
          return
        }

        const currentCue = this.cues.find((item) => item.key === cue.key)
        const latestLiveKeys = this.liveCaptionMode
          ? new Set(
              this.cues
                .filter((item) => this.isLiveCaptionCue(item))
                .slice(-2)
                .map((item) => item.key)
            )
          : undefined
        const isCurrent =
          currentCue?.text === text &&
          (!latestLiveKeys || latestLiveKeys.has(cue.key))
        const durationMs = Math.round(performance.now() - request.startedAt)
        const result = response?.results?.find((item) => item.id === cue.key)
        const translation = this.stripOriginalEcho(
          text,
          result?.translatedText?.trim() ?? ""
        )
        if (response?.ok && translation && isCurrent) {
          const isFirstTranslation = !this.translations.has(cue.key)
          this.translations.set(cue.key, translation)
          this.translatedSourceTexts.set(cue.key, text)
          this.failures.delete(cue.key)
          if (isFirstTranslation) this.translatedCount += 1
          if (this.liveCaptionMode) this.renderLiveCaptionHistory()
          else this.renderCue(this.findCue(this.currentMediaTime() ?? cue.start))
          const firstSeenToDisplayMs =
            cue.firstObservedAt === undefined
              ? undefined
              : Math.round(performance.now() - cue.firstObservedAt)
          console.debug("[TabKeep字幕性能] 译文显示", {
            cueId: cue.key,
            requestMs: durationMs,
            firstSeenToDisplayMs,
            displayed:
              !!this.caption &&
              this.captionsVisible &&
              !this.caption.hidden &&
              this.caption.textContent?.includes(translation)
          })
          if (
            this.selectedTrackId === "dom-vimeo" &&
            !this.vimeoFirstTranslationResultLogged
          ) {
            this.vimeoFirstTranslationResultLogged = true
            console.info(
              `[TabKeep字幕诊断] Vimeo 首次译文已返回并显示：requestMs=${durationMs} | chars=${Array.from(translation).length}`
            )
          }
        } else if (!isCurrent) {
          console.debug("[TabKeep字幕性能] 丢弃过期译文", {
            cueId: cue.key,
            requestMs: durationMs
          })
        } else {
          this.failures.set(cue.key, Date.now() + 15_000)
          this.failedCount += 1
          this.error = result?.error ?? response?.error ?? "字幕翻译暂时失败"
          if (!translation && result?.translatedText?.trim()) {
            this.error = "翻译结果只有原文，没有译文"
          }
          if (this.selectedTrackId === "dom-vimeo") {
            console.warn(
              `[TabKeep字幕诊断] Vimeo 翻译未显示：${this.error} | requestMs=${durationMs}`
            )
          }
          console.debug("[TabKeep字幕性能] 翻译响应失败", {
            cueId: cue.key,
            requestMs: durationMs,
            firstSeenToResponseMs:
              cue.firstObservedAt === undefined
                ? undefined
                : Math.round(performance.now() - cue.firstObservedAt),
            hasError: !!(result?.error ?? response?.error)
          })
        }
      } catch (error) {
        if (
          this.activeTranslationRequests.get(requestId) === request &&
          generation === this.generation &&
          this.running
        ) {
          this.failures.set(cue.key, Date.now() + 15_000)
          this.failedCount += 1
          this.error = error instanceof Error ? error.message : String(error)
          if (this.selectedTrackId === "dom-vimeo") {
            console.warn(
              `[TabKeep字幕诊断] Vimeo 翻译请求异常：${this.error}`
            )
          }
          console.debug("[TabKeep字幕性能] 翻译请求失败", {
            cueId: cue.key,
            requestMs: Math.round(performance.now() - request.startedAt)
          })
        }
      } finally {
        if (this.activeTranslationRequests.get(requestId) === request) {
          this.activeTranslationRequests.delete(requestId)
          if (this.pendingSourceTexts.get(cue.key) === text) {
            this.pendingSourceTexts.delete(cue.key)
            this.pending.delete(cue.key)
          }
          if (generation === this.generation && this.running) {
            this.status = this.activeTranslationRequests.size
              ? "translating"
              : "active"
            this.syncToTime()
            this.emitProgress()
          }
        }
      }
    }

    private stripOriginalEcho(source: string, translation: string): string {
      const output = translation.trim()
      const sourceText = source.trim()
      if (!output || !sourceText) return output

      const normalize = (value: string) =>
        value.normalize("NFKC").replace(/\s+/gu, " ").trim().toLocaleLowerCase()
      const sourceKey = normalize(sourceText)
      let lines = output.split(/\r?\n/u)

      const sourceLineIndex = lines.findIndex((line) => {
        const match = line.match(/^\s*(?:原文|source|original)\s*[:：]\s*(.*)$/iu)
        return normalize(match?.[1] ?? line) === sourceKey
      })
      if (sourceLineIndex >= 0 && lines.length > 1) {
        lines.splice(sourceLineIndex, 1)
      }
      lines = lines
        .map((line) => line.replace(/^\s*(?:译文|translation)\s*[:：]\s*/iu, ""))
        .filter(Boolean)
      let cleaned = lines.join("\n").trim()
      if (!cleaned || normalize(cleaned) === sourceKey) return ""

      const escapedSource = sourceText
        .split(/\s+/u)
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
        .join("\\s+")
      const prefixPattern = new RegExp(
        `^\\s*${escapedSource}(?=$|\\s|[:：|]|[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}])`,
        "iu"
      )
      const prefix = prefixPattern.exec(cleaned)
      if (prefix && prefix[0].length < cleaned.length) {
        cleaned = cleaned
          .slice(prefix[0].length)
          .replace(/^[\s:：|—–-]+/u, "")
          .trim()
      }
      return cleaned
    }

    private generation = 0
    private translatedCount = 0
    private failedCount = 0

    private renderCue(cue?: VideoCue): void {
      if (!this.caption) return
      if (this.liveCaptionMode) {
        this.renderLiveCaptionHistory()
        return
      }
      if (!cue) {
        this.caption.replaceChildren()
        this.caption.hidden = true
        return
      }
      const translation = this.translations.get(cue.key)
      this.caption.replaceChildren()
      if (translation) {
        const translated = document.createElement("div")
        translated.textContent = translation
        translated.style.cssText =
          "color:#fff;text-shadow:0 1px 3px #000,0 0 6px #000;font-weight:600"
        this.caption.append(translated)
        if (
          this.pending.has(cue.key) &&
          this.translatedSourceTexts.get(cue.key) !== cue.text
        ) {
          const updating = document.createElement("div")
          updating.textContent = "译文更新中…"
          updating.style.cssText =
            "margin-top:2px;color:#d1d5db;font-size:13px;text-shadow:0 1px 3px #000"
          this.caption.append(updating)
        }
      } else if (this.pending.has(cue.key)) {
        const pending = document.createElement("div")
        pending.textContent = "翻译中…"
        pending.style.cssText =
          "color:#d1d5db;text-shadow:0 1px 3px #000"
        this.caption.append(pending)
      } else {
        this.caption.hidden = true
        return
      }
      this.caption.hidden = !this.captionsVisible
      this.positionUi()
    }

    private renderLiveCaptionHistory(): void {
      if (!this.caption) return
      const recent = this.cues
        .filter(
          (cue) =>
            this.isLiveCaptionCue(cue) && this.translations.has(cue.key)
        )
        .slice(-2)
      const keys = recent
        .map((cue) =>
          JSON.stringify([
            cue.key,
            this.translatedSourceTexts.get(cue.key) ?? "",
            this.translations.get(cue.key) ?? ""
          ])
        )
        .join("|")
      if (keys === this.renderedLiveCaptionKeys) return
      this.renderedLiveCaptionKeys = keys
      this.caption.replaceChildren()
      if (!recent.length) {
        this.caption.hidden = true
        return
      }

      recent.forEach((cue, index) => {
        const line = document.createElement("div")
        line.textContent = this.translations.get(cue.key) ?? ""
        line.style.cssText =
          index === recent.length - 1
            ? "color:#fff;text-shadow:0 1px 3px #000,0 0 6px #000;font-weight:600;transition:opacity .2s ease,transform .2s ease"
            : "margin-bottom:5px;color:rgba(255,255,255,.78);font-size:.86em;text-shadow:0 1px 3px #000,0 0 6px #000;transition:opacity .2s ease,transform .2s ease"
        this.caption?.append(line)
      })
      this.caption.hidden = !this.captionsVisible
      this.positionUi()
    }

    private mountUi(): void {
      if (!this.getPlayerElement() || this.overlay) return
      const root = document.createElement("div")
      root.dataset.tktranslatorVideo = "true"
      root.style.cssText =
        "position:fixed;z-index:2147483646;pointer-events:none;"
      const caption = document.createElement("div")
      caption.style.cssText =
        "position:absolute;left:50%;bottom:8%;transform:translateX(-50%);max-width:90%;min-width:min(320px,90vw);padding:8px 14px;border-radius:5px;background:rgba(0,0,0,.42);text-align:center;font:20px/1.45 system-ui,sans-serif;"
      caption.hidden = true
      root.append(caption)
      this.caption = caption
      this.overlay = root

      if (this.isYoutubePage()) {
        const button = document.createElement("button")
        button.type = "button"
        button.className = "ytp-button tktranslator-video-toggle"
        button.title = "显示或隐藏字幕翻译"
        button.setAttribute("aria-label", button.title)
        button.textContent = "译"
        button.style.cssText =
          "width:42px;font-size:14px;font-weight:700;color:#fff;"
        button.addEventListener("click", () => this.toggleCaptions())
        this.youtubeButton = button
        this.mountYoutubeButton()
      } else {
        const button = document.createElement("button")
        button.type = "button"
        button.textContent = "译"
        button.title = "显示或隐藏字幕翻译"
        button.setAttribute("aria-label", button.title)
        button.style.cssText =
          "position:absolute;right:10px;top:10px;pointer-events:auto;border:1px solid rgba(255,255,255,.55);border-radius:4px;padding:4px 8px;background:rgba(0,0,0,.65);color:#fff;font:600 13px system-ui,sans-serif;"
        button.addEventListener("click", () => this.toggleCaptions())
        this.genericButton = button
        root.append(button)
      }
      document.documentElement.append(root)
      this.positionUi()
    }

    private captionsVisible = true
    private toggleCaptions(): void {
      this.captionsVisible = !this.captionsVisible
      if (this.caption)
        this.caption.hidden = !this.captionsVisible || !this.caption.textContent
      if (this.captionsVisible) this.positionUi()
      const button = this.youtubeButton ?? this.genericButton
      if (button)
        button.setAttribute("aria-pressed", String(this.captionsVisible))
    }

    private positionUi(): void {
      const playerElement = this.getPlayerElement()
      if (!playerElement || !this.overlay) return
      const fullscreen = document.fullscreenElement
      if (fullscreen && !fullscreen.contains(this.overlay))
        fullscreen.append(this.overlay)
      else if (
        !fullscreen &&
        this.overlay.parentElement !== document.documentElement
      )
        document.documentElement.append(this.overlay)
      const rect = playerElement.getBoundingClientRect()
      this.overlay.style.left = `${Math.max(0, rect.left)}px`
      this.overlay.style.top = `${Math.max(0, rect.top)}px`
      this.overlay.style.width = `${Math.max(0, rect.width)}px`
      this.overlay.style.height = `${Math.max(0, rect.height)}px`
      this.positionTranslatedCaption(rect)
      if (this.genericButton)
        this.genericButton.style.display =
          rect.width > 0 && rect.height > 0 ? "block" : "none"
    }

    private positionTranslatedCaption(videoRect: DOMRect): void {
      if (!this.caption || this.caption.hidden) return

      const caption = this.caption
      caption.style.top = ""
      caption.style.bottom = "8%"
      let visibleSegments: HTMLElement[]
      if (this.isYoutubePage()) {
        const container = document.querySelector<HTMLElement>(
          "#movie_player .ytp-caption-window-container"
        )
        if (!container) return
        const containerStyle = getComputedStyle(container)
        if (
          containerStyle.display === "none" ||
          containerStyle.visibility === "hidden" ||
          Number(containerStyle.opacity) === 0
        ) {
          return
        }
        visibleSegments = Array.from(
          container.querySelectorAll<HTMLElement>(".ytp-caption-segment")
        ).filter((segment) => {
          if (!segment.textContent?.trim()) return false
          const style = getComputedStyle(segment)
          const segmentRect = segment.getBoundingClientRect()
          return (
            style.display !== "none" &&
            style.visibility !== "hidden" &&
            Number(style.opacity) !== 0 &&
            segmentRect.width > 0 &&
            segmentRect.height > 0
          )
        })
      } else if (this.getDomCaptionAdapter()) {
        visibleSegments = this.getDomCaptionElements()
      } else {
        return
      }
      if (!visibleSegments.length) return

      const segmentRects = visibleSegments.map((segment) =>
        segment.getBoundingClientRect()
      )
      const captionTop = Math.max(
        videoRect.top,
        Math.min(...segmentRects.map((segmentRect) => segmentRect.top))
      )
      const captionBottom = Math.min(
        videoRect.bottom,
        Math.max(...segmentRects.map((segmentRect) => segmentRect.bottom))
      )
      if (captionBottom <= captionTop) return

      // YouTube 的字幕通常靠近画面底部，把译文放在原文上方；字幕移到上方时则反向避让。
      const rootTop = Math.max(0, videoRect.top)
      const rootBottom = rootTop + Math.max(0, videoRect.height)
      const gap = Math.max(8, videoRect.height * 0.012)
      const translatedHeight = caption.getBoundingClientRect().height
      const spaceAbove = captionTop - videoRect.top
      const spaceBelow = videoRect.bottom - captionBottom
      const fitsAbove = spaceAbove >= translatedHeight + gap
      const fitsBelow = spaceBelow >= translatedHeight + gap
      const placeAbove =
        fitsAbove
          ? !fitsBelow || spaceAbove >= spaceBelow
          : !fitsBelow && spaceAbove >= spaceBelow
      if (placeAbove) {
        caption.style.bottom = `${Math.max(0, rootBottom - captionTop + gap)}px`
      } else {
        caption.style.bottom = ""
        caption.style.top = `${Math.max(0, captionBottom - rootTop + gap)}px`
      }
    }

    private mountYoutubeButton(): void {
      if (!this.youtubeButton?.isConnected) {
        const controls = document.querySelector(
          "#movie_player .ytp-right-controls"
        )
        if (controls && this.youtubeButton) controls.prepend(this.youtubeButton)
      }
    }

    private hideYoutubeNativeCaptions(): void {
      // 字幕翻译显示期间隐藏原生字幕层，停止时移除样式恢复播放器外观。
      if (!this.nativeCaptionStyle) {
        const style = document.createElement("style")
        style.dataset.tktranslatorYoutubeCaptions = "true"
        style.textContent =
          ".ytp-caption-window-container{display:none!important}"
        document.documentElement.append(style)
        this.nativeCaptionStyle = style
      }
    }

    private observePage(): void {
      if (this.domObserver) return
      this.domObserver = new MutationObserver(() => {
        if (this.isVimeoPage()) {
          const iframe = this.findVimeoIframe()
          if (
            iframe &&
            (iframe !== this.vimeoIframe || iframe.src !== this.vimeoFrameSrc)
          ) {
            this.resetForVimeoChange(iframe)
            return
          }
          if (!iframe) {
            const video = this.findVisibleVideo()
            const sourceChanged =
              video &&
              this.getDomCaptionAdapter() &&
              this.videoSource !== this.getVideoSource(video)
            if (video && (video !== this.video || sourceChanged)) {
              this.resetForVideoChange(video)
              void this.initializeHtml5()
              return
            }
            if (this.getDomCaptionAdapter()) {
              this.observeDomCaptionShadowRoots()
              this.scheduleDomCaptionCapture()
            }
          }
        } else if (this.isYoutubePage()) {
          this.mountYoutubeButton()
          this.captureYoutubeCaption()
          const video = document.querySelector<HTMLVideoElement>(
            "#movie_player video"
          )
          if (video && video !== this.video) this.setActiveVideo(video)
        } else {
          const video = this.findVisibleVideo()
          const sourceChanged =
            video &&
            this.getDomCaptionAdapter() &&
            this.videoSource !== this.getVideoSource(video)
          if (video && (video !== this.video || sourceChanged)) {
            this.resetForVideoChange(video)
            void this.initializeHtml5()
            return
          }
          if (this.getDomCaptionAdapter()) {
            this.observeDomCaptionShadowRoots()
            this.scheduleDomCaptionCapture()
          }
        }
        this.positionUi()
      })
      const observationRoot = this.isYoutubePage()
        ? document.querySelector("#movie_player") ?? document.body
        : this.isVimeoPage()
          ? document.body
          : this.getDomCaptionAdapter()
            ? document.body
            : this.video?.parentElement ?? document.body
      this.domObserver.observe(observationRoot, {
        childList: true,
        characterData: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["src"]
      })
      window.addEventListener("resize", this.cueModesChanged)
      window.addEventListener("scroll", this.cueModesChanged, true)
      document.addEventListener("fullscreenchange", this.cueModesChanged)
      if (this.video) this.attachVideoEvents(this.video)
      this.videoResizeObserver = new ResizeObserver(this.cueModesChanged)
      const playerElement = this.getPlayerElement()
      if (playerElement) this.videoResizeObserver.observe(playerElement)
      this.observeDomCaptionShadowRoots()
      if (this.isYoutubePage()) {
        window.addEventListener("yt-navigate-finish", this.onYoutubeNavigate)
      }
    }

    private findVisibleVideo(): HTMLVideoElement | null {
      return (
        Array.from(
          new Set(
            this.getDomCaptionRoots().flatMap((root) =>
              Array.from(root.querySelectorAll<HTMLVideoElement>("video"))
            )
          )
        )
          .filter((video) => video.getClientRects().length > 0)
          .sort((a, b) => {
            if (!a.paused && b.paused) return -1
            if (a.paused && !b.paused) return 1
            return (
              b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight
            )
          })[0] ?? null
      )
    }

    private getPlayerElement(): HTMLElement | null {
      return this.video ?? this.vimeoIframe
    }

    private attachVideoEvents(video: HTMLVideoElement): void {
      for (const event of this.playerEvents)
        video.addEventListener(event, this.cueModesChanged)
      video.textTracks.addEventListener("addtrack", this.textTrackListChanged)
      video.textTracks.addEventListener("change", this.textTrackListChanged)
    }

    private detachVideoEvents(video: HTMLVideoElement): void {
      for (const event of this.playerEvents)
        video.removeEventListener(event, this.cueModesChanged)
      video.textTracks.removeEventListener(
        "addtrack",
        this.textTrackListChanged
      )
      video.textTracks.removeEventListener("change", this.textTrackListChanged)
    }

    private setActiveVideo(video: HTMLVideoElement): void {
      if (this.video === video) {
        this.videoSource = this.getVideoSource(video)
        return
      }
      if (this.video) this.detachVideoEvents(this.video)
      this.video = video
      this.videoSource = this.getVideoSource(video)
      if (this.domObserver) {
        this.attachVideoEvents(video)
        this.videoResizeObserver?.disconnect()
        this.videoResizeObserver?.observe(video)
        if (!this.isYoutubePage()) {
          this.domObserver.disconnect()
          this.observedCaptionShadowRoots.clear()
          const observationRoot =
            this.isVimeoPage() || this.getDomCaptionAdapter()
              ? document.body
              : video.parentElement ?? document.body
          this.domObserver.observe(observationRoot, {
            childList: true,
            characterData: true,
            subtree: true
          })
          this.observeDomCaptionShadowRoots()
        }
      }
      this.positionUi()
    }

    private scheduleDomCaptionCapture(): void {
      if (this.domCaptionCaptureFrame !== undefined) return
      this.domCaptionCaptureFrame = window.requestAnimationFrame(() => {
        this.domCaptionCaptureFrame = undefined
        this.captureDomCaption()
      })
    }

    private detachVimeoEvents(): void {
      if (!this.vimeoPlayer) return
      this.vimeoPlayer.off("timeupdate", this.vimeoTimeUpdated)
      this.vimeoPlayer.off("cuechange", this.vimeoCueChanged)
    }

    private restoreVimeoTrackState(): void {
      const player = this.vimeoPlayer
      if (!player) return
      const originalTrack = this.vimeoOriginalTrack
      const restore = originalTrack
        ? player.enableTextTrack(
            originalTrack.language,
            originalTrack.kind,
            true
          )
        : player.disableTextTrack()
      void restore.catch(() => undefined)
    }

    private cancelTranslationRequests(): void {
      this.generation += 1
      this.pending.clear()
      this.pendingSourceTexts.clear()
      for (const requestId of this.activeTranslationRequests.keys()) {
        void chrome.runtime
          .sendMessage({
            type: "TKTRANSLATOR_VIDEO_CANCEL_TRANSLATIONS",
            sessionId: this.sessionId,
            requestId
          })
          .catch(() => undefined)
      }
      this.activeTranslationRequests.clear()
    }

    private resetForVideoChange(video: HTMLVideoElement): void {
      this.cancelTranslationRequests()
      this.activeTextTrack?.removeEventListener(
        "cuechange",
        this.textTrackCueChanged
      )
      this.activeTextTrack = undefined
      for (const item of this.previousModes) item.track.mode = item.mode
      this.previousModes.length = 0
      window.clearTimeout(this.trackDiscoveryTimer)
      this.trackDiscoveryTimer = undefined
      this.setActiveVideo(video)
      this.videoSource = this.getVideoSource(video)
      this.restoreDomNativeCaptions()
      this.tracks = []
      this.selectedTrackId = undefined
      this.cues = []
      this.translations.clear()
      this.translatedSourceTexts.clear()
      this.failures.clear()
      this.translatedCount = 0
      this.failedCount = 0
      this.liveCaptionMode = false
      this.resetLiveCaptionDraft()
      this.error = undefined
      this.overlay?.remove()
      this.youtubeButton?.remove()
      this.nativeCaptionStyle?.remove()
      this.restoreDomNativeCaptions()
      this.overlay = undefined
      this.caption = undefined
      this.genericButton = undefined
      this.youtubeButton = undefined
      this.nativeCaptionStyle = undefined
      this.status = "detecting"
      this.emitProgress()
    }

    private resetForVimeoChange(iframe: HTMLIFrameElement): void {
      this.cancelTranslationRequests()
      this.detachVimeoEvents()
      this.restoreDomNativeCaptions()
      this.vimeoPlayer = undefined
      this.vimeoOriginalTrack = undefined
      this.vimeoIframe = iframe
      this.vimeoFrameSrc = iframe.src
      this.vimeoCurrentTime = 0
      this.videoResizeObserver?.disconnect()
      if (this.videoResizeObserver) this.videoResizeObserver.observe(iframe)
      this.tracks = []
      this.selectedTrackId = undefined
      this.cues = []
      this.translations.clear()
      this.translatedSourceTexts.clear()
      this.failures.clear()
      this.translatedCount = 0
      this.failedCount = 0
      this.liveCaptionMode = false
      this.liveCaptionText = ""
      this.resetLiveCaptionDraft()
      this.error = undefined
      this.overlay?.remove()
      this.overlay = undefined
      this.caption = undefined
      this.genericButton?.remove()
      this.genericButton = undefined
      this.status = "detecting"
      this.emitProgress()
      void this.initializeVimeo()
    }

    private readonly onYoutubeNavigate = () => {
      if (!this.running || !youtubeNonce) return
      this.cancelTranslationRequests()
      this.translations.clear()
      this.translatedSourceTexts.clear()
      this.failures.clear()
      this.cues = []
      this.selectedTrackId = undefined
      this.liveCaptionMode = false
      this.resetLiveCaptionDraft()
      this.renderCue(undefined)
      this.status = "detecting"
      this.emitProgress()
      window.clearTimeout(this.youtubeNavigationTimer)
      this.youtubeNavigationTimer = window.setTimeout(() => {
        void this.initializeYoutube()
      }, 500)
    }

    private fail(
      message: string,
      status: "unsupported" | "error" = "error"
    ): void {
      window.clearTimeout(this.trackDiscoveryTimer)
      this.trackDiscoveryTimer = undefined
      this.error = message
      this.status = status
      this.emitProgress()
    }

    stop(): TKtranslatorVideoResponse {
      this.running = false
      this.generation += 1
      this.status = "stopped"
      this.error = undefined
      chrome.runtime.onMessage.removeListener(this.onMessage)
      this.restoreVimeoTrackState()
      this.detachVimeoEvents()
      if (this.isYoutubePage() && youtubeNonce) {
        window.postMessage(
          {
            source: "tabkeep-tktranslator",
            nonce: youtubeNonce,
            action: "dispose"
          },
          location.origin
        )
      }
      this.cancelTranslationRequests()
      this.html5InitGeneration += 1
      this.html5InitializeRequested = false
      if (this.video) this.detachVideoEvents(this.video)
      this.activeTextTrack?.removeEventListener(
        "cuechange",
        this.textTrackCueChanged
      )
      this.activeTextTrack = undefined
      for (const item of this.previousModes) item.track.mode = item.mode
      this.previousModes.length = 0
      this.domObserver?.disconnect()
      this.domObserver = undefined
      if (this.domCaptionCaptureFrame !== undefined) {
        window.cancelAnimationFrame(this.domCaptionCaptureFrame)
        this.domCaptionCaptureFrame = undefined
      }
      this.observedCaptionShadowRoots.clear()
      this.videoResizeObserver?.disconnect()
      this.videoResizeObserver = undefined
      window.clearTimeout(this.youtubeNavigationTimer)
      this.youtubeNavigationTimer = undefined
      window.clearTimeout(this.trackDiscoveryTimer)
      this.trackDiscoveryTimer = undefined
      window.removeEventListener("resize", this.cueModesChanged)
      window.removeEventListener("scroll", this.cueModesChanged, true)
      window.removeEventListener("yt-navigate-finish", this.onYoutubeNavigate)
      document.removeEventListener("fullscreenchange", this.cueModesChanged)
      this.overlay?.remove()
      this.youtubeButton?.remove()
      this.nativeCaptionStyle?.remove()
      this.restoreDomNativeCaptions()
      this.overlay = undefined
      this.caption = undefined
      this.genericButton = undefined
      this.youtubeButton = undefined
      this.nativeCaptionStyle = undefined
      this.translations.clear()
      this.translatedSourceTexts.clear()
      this.pending.clear()
      this.pendingSourceTexts.clear()
      this.cues = []
      this.liveCaptionMode = false
      this.notice = undefined
      this.resetLiveCaptionDraft()
      this.tracks = []
      this.selectedTrackId = undefined
      this.translatedCount = 0
      this.failedCount = 0
      this.youtubeTitle = undefined
      this.video = null
      this.videoSource = ""
      this.vimeoIframe = null
      this.vimeoFrameSrc = undefined
      this.vimeoPlayer = undefined
      this.vimeoOriginalTrack = undefined
      this.vimeoCurrentTime = 0
      const current = globalThis as ManagerRegistry
      if (current.__tabKeepTKtranslatorVideo === this) {
        delete current.__tabKeepTKtranslatorVideo
        delete current.__tabKeepTKtranslatorVideoRevision
      }
      return this.getStatus()
    }

    getStatus(): TKtranslatorVideoResponse {
      return {
        ok: this.status !== "error",
        name: "TKtranslatorVideo",
        status: this.status,
        tabId,
        videoTitle: this.youtubeTitle ?? document.title,
        tracks: this.tracks.map(({ id, label, language, kind, source }) => ({
          id,
          label,
          language,
          kind,
          source
        })),
        selectedTrackId: this.selectedTrackId,
        totalCount: this.liveCaptionMode
          ? this.liveCaptionSequence
          : this.cues.length,
        translatedCount: this.translatedCount,
        failedCount: this.failedCount,
        liveCaptionMode: this.liveCaptionMode,
        notice: this.notice,
        error: this.error
      }
    }

    private emitProgress(): void {
      void chrome.runtime
        .sendMessage({
          type: "TKTRANSLATOR_VIDEO_PROGRESS",
          ...this.getStatus()
        })
        .catch(() => undefined)
    }
  }

  const manager = new TKtranslatorVideoManager()
  registry.__tabKeepTKtranslatorVideo = manager
  registry.__tabKeepTKtranslatorVideoRevision = LIVE_CAPTION_MANAGER_REVISION
  return manager.start()
}
