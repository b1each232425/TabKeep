import { useEffect, useMemo, useRef, useState } from "react"
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Gamepad2,
  GitBranch,
  LoaderCircle,
  LogOut,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from "lucide-react"

import {
  cancelXiaoheiheLogin,
  createXiaoheiheLoginQr,
  deleteCivitaiCredential,
  deleteGitHubCredential,
  getCivitaiCredentialStatus,
  getGitHubCredentialStatus,
  getXiaoheiheAccount,
  getXiaoheiheLoginStatus,
  listXiaoheiheTopics,
  logoutXiaoheihe,
  NewsApiError,
  importCivitaiFavorites,
  importGitHubStarList,
  subscribeCivitaiModels,
  subscribeGitHubRepositories,
  subscribeXiaoheiheTopics,
  type GitHubStarredRepository,
  type CivitaiFavoriteModel,
  type XiaoheiheAccount,
  type XiaoheiheLogin,
  type XiaoheiheTopic,
} from "./api"
import type { NewsSource } from "../../src/types"

interface ProviderDialogProps {
  initialPlatform?: "github" | "civitai"
  open: boolean
  onClose: () => void
  onSubscribed: (sources: NewsSource[], newItems: number, notice: string) => void
}

function isPending(login: XiaoheiheLogin | null): boolean {
  return login?.state === "waiting_scan" || login?.state === "scanned_waiting_confirmation"
}

export function ProviderDialog({ initialPlatform, open, onClose, onSubscribed }: ProviderDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const openRef = useRef(open)
  const viewRef = useRef<"providers" | "xiaoheihe" | "github" | "civitai">("providers")
  const [view, setView] = useState<"providers" | "xiaoheihe" | "github" | "civitai">("providers")
  const [account, setAccount] = useState<XiaoheiheAccount | null>(null)
  const [login, setLogin] = useState<XiaoheiheLogin | null>(null)
  const [topics, setTopics] = useState<XiaoheiheTopic[]>([])
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [search, setSearch] = useState("")
  const [githubToken, setGithubToken] = useState("")
  const [githubLogin, setGithubLogin] = useState("")
  const [githubRepositories, setGithubRepositories] = useState<GitHubStarredRepository[]>([])
  const [githubSelection, setGithubSelection] = useState<string[]>([])
  const [githubSearch, setGithubSearch] = useState("")
  const [githubTruncated, setGithubTruncated] = useState(false)
  const [githubCredentialSaved, setGithubCredentialSaved] = useState(false)
  const [githubEditing, setGithubEditing] = useState(false)
  const [githubChecking, setGithubChecking] = useState(false)
  const githubRequest = useRef(0)
  const [githubCredentialNotice, setGithubCredentialNotice] = useState("")
  const [civitaiToken, setCivitaiToken] = useState("")
  const [civitaiUsername, setCivitaiUsername] = useState("")
  const [civitaiFavorites, setCivitaiFavorites] = useState<CivitaiFavoriteModel[]>([])
  const [civitaiSelection, setCivitaiSelection] = useState<number[]>([])
  const [civitaiSearch, setCivitaiSearch] = useState("")
  const [civitaiTruncated, setCivitaiTruncated] = useState(false)
  const [civitaiCredentialSaved, setCivitaiCredentialSaved] = useState(false)
  const [civitaiCredentialNotice, setCivitaiCredentialNotice] = useState("")
  const [loading, setLoading] = useState(false)
  const [operation, setOperation] = useState<boolean | "readStars" | "subscribe" | "removeToken">(false)
  const busy = Boolean(operation)
  const [error, setError] = useState("")

  useEffect(() => {
    openRef.current = open
    const dialog = dialogRef.current
    if (!dialog) return
    if (open && !dialog.open) {
      if (initialPlatform === "github") openGithub()
      if (initialPlatform === "civitai") openCivitai()
      dialog.showModal()
    }
    if (!open && dialog.open) dialog.close()
  }, [open])

  async function startLogin(): Promise<void> {
    setOperation(true)
    setError("")
    setLogin(null)
    try {
      const nextLogin = await createXiaoheiheLoginQr()
      if (!openRef.current || viewRef.current !== "xiaoheihe") {
        if (isPending(nextLogin)) void cancelXiaoheiheLogin(nextLogin.loginId).catch(() => undefined)
        return
      }
      setLogin(nextLogin)
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "暂时无法生成二维码")
    } finally {
      setOperation(false)
    }
  }

  async function loadTopics(): Promise<void> {
    setLoading(true)
    setError("")
    try {
      const result = await listXiaoheiheTopics()
      setTopics(result.items)
      setSelectedIds([])
    } catch (requestError) {
      if (requestError instanceof NewsApiError && requestError.status === 401) {
        setAccount({ connected: false })
        setError("小黑盒登录已失效，请重新扫码。")
      } else {
        setError(requestError instanceof Error ? requestError.message : "无法读取小黑盒话题目录")
      }
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (!open || view !== "xiaoheihe") return
    let cancelled = false
    setLoading(true)
    setError("")
    void getXiaoheiheAccount()
      .then(async (currentAccount) => {
        if (cancelled) return
        setAccount(currentAccount)
        if (currentAccount.connected) {
          await loadTopics()
        } else {
          await startLogin()
        }
      })
      .catch((requestError: unknown) => {
        if (cancelled) return
        setError(requestError instanceof Error ? requestError.message : "无法读取小黑盒账号状态")
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, view])

  useEffect(() => {
    if (!open || view !== "civitai") return
    let cancelled = false
    void getCivitaiCredentialStatus()
      .then((status) => {
        if (!cancelled) setCivitaiCredentialSaved(status.saved)
      })
      .catch(() => {
        if (!cancelled) setCivitaiCredentialSaved(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, view])

  useEffect(() => {
    if (!open || view !== "github") return
    const id = ++githubRequest.current
    setGithubChecking(true)
    void getGitHubCredentialStatus()
      .then(({ saved }) => {
        if (id !== githubRequest.current) return
        setGithubCredentialSaved(saved)
        if (saved) void handleGithubImport("")
      })
      .catch(() => {
        if (id === githubRequest.current) setError("无法确认是否已保存令牌，请重新输入。")
      })
      .finally(() => {
        if (id === githubRequest.current) setGithubChecking(false)
      })
    return () => {
      githubRequest.current++
      setOperation((current) => current === "readStars" ? false : current)
    }
  }, [open, view])

  useEffect(() => {
    if (!open || view !== "xiaoheihe" || !isPending(login)) return
    let cancelled = false
    let timer: number | undefined
    let failures = 0
    let pending: AbortController | undefined
    const poll = async (): Promise<void> => {
      if (!login) return
      const controller = new AbortController()
      pending = controller
      const timeout = window.setTimeout(() => controller.abort(), 12000)
      try {
        const nextLogin = await getXiaoheiheLoginStatus(login.loginId, controller.signal)
        if (cancelled) return
        failures = 0
        setError("")
        setLogin(nextLogin)
        if (isPending(nextLogin)) timer = window.setTimeout(() => void poll(), 2200)
        else if (nextLogin.state === "failed" || nextLogin.state === "expired") setError(nextLogin.message)
      } catch (requestError) {
        if (cancelled) return
        failures++
        // 失效的扫码任务无法恢复。连续断网时也允许用户重新生成二维码。
        if ((requestError instanceof NewsApiError && requestError.status < 500) || failures >= 3) {
          const message = "扫码状态检查已中断，请重新生成二维码。"
          setLogin({ ...login, state: "failed", qrImage: null, message })
          setError(requestError instanceof NewsApiError ? requestError.message : "")
          return
        }
        setError("暂时无法检查扫码状态，稍后自动重试。")
        timer = window.setTimeout(() => void poll(), failures * 3000)
      } finally {
        window.clearTimeout(timeout)
      }
    }
    timer = window.setTimeout(() => void poll(), 1500)
    return () => {
      cancelled = true
      pending?.abort()
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [open, view, login?.loginId, login?.state])

  useEffect(() => {
    if (!open || view !== "xiaoheihe" || login?.state !== "success") return
    setAccount({
      connected: true,
      uid: login.uid,
      nickname: login.nickname,
    })
    void loadTopics()
  }, [open, view, login?.state])

  const filteredTopics = useMemo(() => {
    const query = search.trim().toLocaleLowerCase()
    if (!query) return topics
    return topics.filter((topic) => `${topic.group} ${topic.name}`.toLocaleLowerCase().includes(query))
  }, [search, topics])

  const filteredGithubRepositories = useMemo(() => {
    const query = githubSearch.trim().toLocaleLowerCase()
    if (!query) return githubRepositories
    return githubRepositories.filter((repository) =>
      `${repository.fullName} ${repository.description ?? ""}`.toLocaleLowerCase().includes(query),
    )
  }, [githubRepositories, githubSearch])

  const filteredCivitaiFavorites = useMemo(() => {
    const query = civitaiSearch.trim().toLocaleLowerCase()
    if (!query) return civitaiFavorites
    return civitaiFavorites.filter((model) =>
      `${model.name} ${model.creator ?? ""} ${model.type} ${model.description ?? ""}`
        .toLocaleLowerCase()
        .includes(query),
    )
  }, [civitaiFavorites, civitaiSearch])

  function openGithub(): void {
    viewRef.current = "github"
    setView("github")
    setGithubChecking(true)
    setGithubEditing(false)
    setOperation(false)
    setError("")
    setGithubToken("")
    setGithubLogin("")
    setGithubRepositories([])
    setGithubSelection([])
    setGithubSearch("")
    setGithubTruncated(false)
    setGithubCredentialSaved(false)
    setGithubCredentialNotice("")
  }

  function openCivitai(): void {
    viewRef.current = "civitai"
    setView("civitai")
    setError("")
    setCivitaiToken("")
    setCivitaiUsername("")
    setCivitaiFavorites([])
    setCivitaiSelection([])
    setCivitaiSearch("")
    setCivitaiTruncated(false)
    setCivitaiCredentialSaved(false)
    setCivitaiCredentialNotice("")
  }

  function closeDialog(): void {
    if (login && isPending(login)) void cancelXiaoheiheLogin(login.loginId).catch(() => undefined)
    openRef.current = false
    viewRef.current = "providers"
    setLogin(null)
    setGithubToken("")
    setCivitaiToken("")
    setError("")
    setView("providers")
    onClose()
  }

  function backToProviders(): void {
    if (login && isPending(login)) void cancelXiaoheiheLogin(login.loginId).catch(() => undefined)
    viewRef.current = "providers"
    setLogin(null)
    setGithubToken("")
    setCivitaiToken("")
    setView("providers")
  }

  async function handleGithubImport(token: string): Promise<void> {
    const id = githubRequest.current
    setGithubToken("")
    setOperation("readStars")
    setError("")
    try {
      const result = await importGitHubStarList(token || undefined)
      if (id !== githubRequest.current || viewRef.current !== "github") return
      setGithubEditing(false)
      setGithubSearch("")
      setGithubCredentialSaved(result.credentialSaved)
      setGithubCredentialNotice(result.credentialSaved ? "" : "令牌未保存，下次读取时需重新输入。")
      setGithubLogin(result.viewerLogin)
      setGithubRepositories(result.items)
      setGithubSelection([])
      setGithubTruncated(result.truncated)
      if (result.items.length === 0) setError("这个账号还没有给仓库点过 Star。")
    } catch (requestError) {
      if (id !== githubRequest.current || viewRef.current !== "github") return
      if (requestError instanceof NewsApiError && [401, 403, 422].includes(requestError.status)) {
        setGithubEditing(true)
      }
      setError(requestError instanceof Error ? requestError.message : "读取 GitHub Star 列表失败")
    } finally {
      if (id === githubRequest.current) setOperation(false)
    }
  }

  async function handleGithubForgetCredential(): Promise<void> {
    setOperation("removeToken")
    setError("")
    try {
      await deleteGitHubCredential()
      if (!openRef.current || viewRef.current !== "github") return
      setGithubCredentialSaved(false)
      setGithubEditing(false)
      setGithubLogin("")
      setGithubRepositories([])
      setGithubSelection([])
      setGithubCredentialNotice("本机令牌已移除，已有订阅不受影响。")
      setGithubToken("")
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "移除已保存的 GitHub 令牌 失败")
    } finally {
      setOperation(false)
    }
  }

  function toggleGithubRepository(repository: GitHubStarredRepository): void {
    if (repository.isPrivate || repository.isArchived || repository.isSubscribed) return
    setGithubSelection((current) => {
      if (current.includes(repository.fullName)) {
        return current.filter((fullName) => fullName !== repository.fullName)
      }
      if (current.length >= 100) return current
      return [...current, repository.fullName]
    })
  }

  function selectVisibleGithubRepositories(): void {
    const visibleFullNames = filteredGithubRepositories
      .filter((repository) => !repository.isPrivate && !repository.isArchived && !repository.isSubscribed)
      .map((repository) => repository.fullName)
    setGithubSelection((current) => [...new Set([...current, ...visibleFullNames])].slice(0, 100))
  }

  async function handleGithubSubscribe(): Promise<void> {
    if (!githubSelection.length) return
    setOperation("subscribe")
    setError("")
    try {
      const result = await subscribeGitHubRepositories(githubSelection)
      const notice = [
        `已订阅 ${result.sources.length} 个仓库`,
        result.alreadySubscribed && `已跳过 ${result.alreadySubscribed} 个已有订阅`,
        result.newItems && `新增 ${result.newItems} 条资讯`,
        result.historicalItems && `已导入 ${result.historicalItems} 条历史动态`,
        result.syncPending && "首次同步在后台进行，稍后刷新查看更新",
        result.failedSources && `${result.failedSources} 个仓库首次同步失败`,
      ].filter(Boolean).join("，")
      onSubscribed(result.sources, result.newItems, notice)
      closeDialog()
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "订阅 GitHub 仓库失败")
    } finally {
      setOperation(false)
    }
  }

  async function handleCivitaiImport(): Promise<void> {
    const token = civitaiToken.trim()
    if (!token && !civitaiCredentialSaved) {
      setError("请输入 Civitai API Key。")
      return
    }
    setCivitaiToken("")
    setOperation(true)
    setError("")
    try {
      const result = await importCivitaiFavorites(token || undefined)
      if (!openRef.current || viewRef.current !== "civitai") return
      setCivitaiCredentialSaved(result.credentialSaved)
      setCivitaiCredentialNotice(
        result.credentialSaved
          ? "API Key 已安全保存在本机。"
          : "收藏读取成功，但当前系统没有保存 API Key；下次需要重新输入。",
      )
      setCivitaiUsername(result.username)
      setCivitaiFavorites(result.items)
      setCivitaiSelection(
        result.items
          .filter((model) => model.isAvailable && !model.isSubscribed)
          .slice(0, 10)
          .map((model) => model.id),
      )
      setCivitaiTruncated(result.truncated)
      if (result.items.length === 0) setError("这个 Civitai 账号当前没有可读取的收藏模型。")
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "读取 Civitai 收藏失败")
    } finally {
      setOperation(false)
    }
  }

  async function handleCivitaiForgetCredential(): Promise<void> {
    setOperation(true)
    setError("")
    try {
      await deleteCivitaiCredential()
      if (!openRef.current || viewRef.current !== "civitai") return
      setCivitaiCredentialSaved(false)
      setCivitaiCredentialNotice("已移除本机保存的 API Key。")
      setCivitaiToken("")
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "移除已保存的 Civitai API Key 失败")
    } finally {
      setOperation(false)
    }
  }

  function toggleCivitaiModel(model: CivitaiFavoriteModel): void {
    if (!model.isAvailable || model.isSubscribed) return
    setCivitaiSelection((current) => {
      if (current.includes(model.id)) return current.filter((id) => id !== model.id)
      if (current.length >= 100) return current
      return [...current, model.id]
    })
  }

  function selectVisibleCivitaiModels(): void {
    const visibleIds = filteredCivitaiFavorites
      .filter((model) => model.isAvailable && !model.isSubscribed)
      .map((model) => model.id)
    setCivitaiSelection((current) => [...new Set([...current, ...visibleIds])].slice(0, 100))
  }

  async function handleCivitaiSubscribe(): Promise<void> {
    if (!civitaiSelection.length) return
    setOperation(true)
    setError("")
    try {
      const result = await subscribeCivitaiModels(civitaiSelection)
      const added = result.sources.length - result.alreadySubscribed
      const notice = `已添加 ${added} 个 Civitai 模型跟踪，跳过 ${result.alreadySubscribed} 个已有订阅${result.historicalItems ? `，回顾了 ${result.historicalItems} 个最近公开版本` : ""}。之后发现的新公开版本会进入资讯流。`
      onSubscribed(result.sources, result.newItems, notice)
      closeDialog()
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "添加 Civitai 模型跟踪失败")
    } finally {
      setOperation(false)
    }
  }

  function toggleTopic(topic: XiaoheiheTopic): void {
    if (topic.subscribed) return
    setSelectedIds((current) => {
      if (current.includes(topic.id)) return current.filter((id) => id !== topic.id)
      if (current.length >= 20) return current
      return [...current, topic.id]
    })
  }

  async function handleSubscribe(): Promise<void> {
    if (!selectedIds.length) return
    setOperation(true)
    setError("")
    try {
      const result = await subscribeXiaoheiheTopics(selectedIds)
      onSubscribed(result.sources, result.newItems, `已添加 ${result.sources.length} 个小黑盒话题，新增 ${result.newItems} 条资讯。`)
      setTopics((current) => current.map((topic) => (
        selectedIds.includes(topic.id) ? { ...topic, subscribed: true } : topic
      )))
      setSelectedIds([])
    } catch (requestError) {
      if (requestError instanceof NewsApiError && requestError.status === 401) {
        setAccount({ connected: false })
        setError("小黑盒登录已失效，请重新扫码。")
      } else {
        setError(requestError instanceof Error ? requestError.message : "添加话题失败")
      }
    } finally {
      setOperation(false)
    }
  }

  async function handleLogout(): Promise<void> {
    if (!window.confirm("清除保存在此电脑上的小黑盒登录信息？现有话题订阅会保留，但之后需要重新扫码。")) return
    setOperation(true)
    setError("")
    try {
      await logoutXiaoheihe()
      setAccount({ connected: false })
      setTopics([])
      setLogin(null)
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "退出小黑盒账号失败")
    } finally {
      setOperation(false)
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="reader-provider-dialog"
      aria-labelledby="reader-provider-title"
      onCancel={(event) => { event.preventDefault(); closeDialog() }}
      onClick={(event) => { if (event.target === event.currentTarget) closeDialog() }}
    >
      <div className="reader-provider-dialog-panel">
        <header className="reader-provider-dialog-header">
          {view !== "providers" && (
            <button className="reader-icon-button" type="button" aria-label="返回平台列表" onClick={backToProviders}>
              <ArrowLeft aria-hidden="true" />
            </button>
          )}
          <div>
            <h2 id="reader-provider-title">
              {view === "providers"
                ? "添加特殊订阅源"
                : view === "github"
                  ? "订阅 GitHub 仓库"
                  : view === "civitai"
                    ? "Civitai 模型更新"
                    : "小黑盒话题"}
            </h2>
          </div>
          <button className="reader-icon-button" type="button" aria-label="关闭弹窗" onClick={closeDialog}>
            <X aria-hidden="true" />
          </button>
        </header>

        {view === "providers" ? (
          <div className="reader-provider-list">
            <button type="button" className="reader-provider-card" onClick={openGithub}>
              <span className="reader-provider-logo"><GitBranch aria-hidden="true" /></span>
              <span className="reader-provider-copy">
                <strong>GitHub</strong>
                <small>从 Star 列表选择仓库，跟踪更新</small>
              </span>
              <ChevronRight aria-hidden="true" />
            </button>
            <button type="button" className="reader-provider-card" onClick={openCivitai}>
              <span className="reader-provider-logo"><Sparkles aria-hidden="true" /></span>
              <span className="reader-provider-copy">
                <strong>Civitai</strong>
                <small>导入账号收藏的模型，跟踪新版本</small>
              </span>
              <ChevronRight aria-hidden="true" />
            </button>
            <button
              type="button"
              className="reader-provider-card"
              onClick={() => { viewRef.current = "xiaoheihe"; setView("xiaoheihe") }}
            >
              <span className="reader-provider-logo"><Gamepad2 aria-hidden="true" /></span>
              <span className="reader-provider-copy">
                <strong>小黑盒</strong>
                <small>扫码登录后选择话题订阅</small>
              </span>
              <ChevronRight aria-hidden="true" />
            </button>
          </div>
        ) : view === "github" ? (
          <section className="reader-github-section" aria-label="导入 GitHub Star 仓库">
            {githubChecking ? (
              <p className="reader-topic-help" role="status">正在检查本机令牌…</p>
            ) : githubCredentialSaved && !githubEditing ? (
              <div className="reader-github-account" style={{ alignItems: "center" }}>
                <span role="status">
                  {operation === "readStars" ? "正在读取 Star 列表…" : githubLogin
                    ? `@${githubLogin} · ${githubRepositories.length} 个已加星仓库`
                    : "GitHub Star"}
                  {githubTruncated && <small>（仅显示前 2,000 个）</small>}
                </span>
                <div className="reader-github-token-row">
                  <button type="button" className="reader-button reader-button-secondary" disabled={busy}
                    onClick={() => void handleGithubImport("")}>
                    {githubLogin ? "刷新列表" : "重新读取"}
                  </button>
                  <button type="button" className="reader-button reader-button-secondary" disabled={busy}
                    onClick={() => setGithubEditing(true)}>修改令牌</button>
                </div>
              </div>
            ) : (
              <form
                className="reader-github-import-form"
                onSubmit={(event) => { event.preventDefault(); if (githubToken.trim()) void handleGithubImport(githubToken.trim()) }}
              >
                <label className="reader-github-token-label" htmlFor="reader-github-token">GitHub 令牌</label>
                <div className="reader-github-token-row">
                  <input
                    id="reader-github-token"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    disabled={busy}
                    value={githubToken}
                    onChange={(event) => setGithubToken(event.target.value)}
                    placeholder={githubCredentialSaved ? "粘贴新令牌" : "粘贴个人访问令牌"}
                    aria-describedby="reader-github-help"
                  />
                  <button className="reader-button reader-button-primary" type="submit" disabled={busy || !githubToken.trim()}>
                    {operation === "readStars" ? <LoaderCircle aria-hidden="true" className="reader-spin" /> : <RefreshCw aria-hidden="true" />}
                    <span>{operation === "readStars" ? "读取中" : githubCredentialSaved ? "验证并替换" : "读取 Star 列表"}</span>
                  </button>
                </div>
                <p id="reader-github-help" className="reader-topic-help">
                  请将 Starring 权限设为只读，无需开启 Watch。
                  {!githubCredentialSaved && "验证通过后，令牌会保存在本机。"}
                  <a href="https://github.com/settings/personal-access-tokens/new?name=TabKeep+Star+reader&description=Read+your+starred+repositories&starring=read" target="_blank" rel="noreferrer">创建只读令牌</a>
                </p>
                {githubCredentialSaved && (
                  <div className="reader-github-account">
                    <span>令牌已保存在本机</span>
                    <button className="reader-button reader-button-secondary" type="button" disabled={busy} onClick={() => void handleGithubForgetCredential()}>
                      {operation === "removeToken" ? "正在移除" : "移除令牌"}
                    </button>
                  </div>
                )}
                {githubCredentialNotice && <p className="reader-topic-help" role="status">{githubCredentialNotice}</p>}
                {githubCredentialSaved && (
                  <button type="button" className="reader-button reader-button-secondary" disabled={busy}
                    onClick={() => { setGithubToken(""); setGithubEditing(false); setError("") }}>收起配置</button>
                )}
              </form>
            )}
            <details className="reader-topic-help">
              <summary>订阅后会收到哪些更新？</summary>
              <p>首次订阅会导入最近 3 个版本，并回顾近 7 天的项目动态。先展示近期动态，其余记录在后台分批补齐。GitHub 限流时会暂停并自动重试。</p>
              <p>TabKeep 每天检查新版本、议题、拉取请求、评论、评审和默认分支的提交，并生成中文摘要。新版本说明会自动翻译，也可查看原文。</p>
            </details>

            {error && <p className="reader-dialog-error" role="alert">{error}</p>}

            {githubRepositories.length > 0 && (
              <>
                {(!githubCredentialSaved || githubEditing) && (
                  <span className="reader-github-account">@{githubLogin} · {githubRepositories.length} 个已加星仓库{githubTruncated && "（仅显示前 2,000 个）"}</span>
                )}
                <div className="reader-topic-toolbar">
                  <label className="reader-topic-search">
                    <Search aria-hidden="true" />
                    <span className="reader-visually-hidden">搜索 GitHub 仓库</span>
                    <input value={githubSearch} onChange={(event) => setGithubSearch(event.target.value)} placeholder="搜索仓库" />
                  </label>
                  <button className="reader-button reader-button-secondary" type="button" disabled={busy} onClick={selectVisibleGithubRepositories}>
                    全选当前结果
                  </button>
                </div>
                <p className="reader-topic-help">仅可订阅公开且未归档的仓库。</p>
                <div className="reader-topic-list" aria-live="polite">
                  {filteredGithubRepositories.map((repository) => {
                    const unavailableReason = repository.isPrivate
                      ? "私有仓库"
                      : repository.isArchived
                        ? "已归档"
                        : repository.isSubscribed
                          ? "已订阅"
                          : ""
                    const checked = githubSelection.includes(repository.fullName)
                    return (
                      <label key={repository.fullName} className={`reader-topic-option ${unavailableReason ? "is-subscribed" : ""}`}>
                        <input
                          type="checkbox"
                          checked={repository.isSubscribed || checked}
                          disabled={busy || Boolean(unavailableReason) || (!checked && githubSelection.length >= 100)}
                          onChange={() => toggleGithubRepository(repository)}
                        />
                        <span className="reader-topic-check"><Check aria-hidden="true" /></span>
                        <span className="reader-topic-label">
                          <strong>{repository.fullName}</strong>
                          {repository.description && <small>{repository.description}</small>}
                        </span>
                        {unavailableReason && <span className="reader-topic-existing">{unavailableReason}</span>}
                      </label>
                    )
                  })}
                  {filteredGithubRepositories.length === 0 && <p className="reader-topic-empty">没有找到匹配的仓库。</p>}
                </div>
                <footer className="reader-topic-footer">
                  <span>已选择 {githubSelection.length} / 100</span>
                  <button className="reader-button reader-button-primary" type="button" disabled={!githubSelection.length || busy} onClick={() => void handleGithubSubscribe()}>
                    {operation === "subscribe" ? <LoaderCircle aria-hidden="true" className="reader-spin" /> : <Plus aria-hidden="true" />}
                    <span>{operation === "subscribe" ? "正在订阅" : "订阅所选仓库"}</span>
                  </button>
                </footer>
              </>
            )}
          </section>
        ) : view === "civitai" ? (
          <section className="reader-civitai-section" aria-label="导入 Civitai 收藏模型">
            <form
              className="reader-github-import-form"
              onSubmit={(event) => { event.preventDefault(); void handleCivitaiImport() }}
            >
              <label className="reader-github-token-label" htmlFor="reader-civitai-token">Civitai API Key</label>
              <div className="reader-github-token-row">
                <input
                  id="reader-civitai-token"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={civitaiToken}
                  onChange={(event) => setCivitaiToken(event.target.value)}
                  placeholder={civitaiCredentialSaved ? "已保存；留空使用，或输入新 API Key" : "粘贴 Civitai API Key"}
                  aria-describedby="reader-civitai-help"
                />
                <button className="reader-button reader-button-primary" type="submit" disabled={busy || (!civitaiToken.trim() && !civitaiCredentialSaved)}>
                  {busy ? <LoaderCircle aria-hidden="true" className="reader-spin" /> : <RefreshCw aria-hidden="true" />}
                  <span>{busy ? "读取中" : civitaiFavorites.length ? "重新导入" : "读取收藏"}</span>
                </button>
              </div>
              <p id="reader-civitai-help" className="reader-topic-help">
                API Key 验证成功后会保存在当前 Windows 用户的凭据管理器中；留空可使用已保存的 Key。后续检查公开模型版本不需要 Key。
              </p>
              {civitaiCredentialSaved && (
                <div className="reader-github-account">
                  <span>本机已保存 Civitai API Key；输入新 Key 可替换。</span>
                  <button className="reader-button reader-button-secondary" type="button" disabled={busy} onClick={() => void handleCivitaiForgetCredential()}>
                    移除已保存 Key
                  </button>
                </div>
              )}
              {civitaiCredentialNotice && <p className="reader-topic-help" role="status">{civitaiCredentialNotice}</p>}
              <p className="reader-topic-help">
                订阅时会回顾最近 3 个公开版本，并标记为订阅前历史；之后每天检查新版本。版本说明保留原文，需要时可让大模型翻译；也可以在资讯页点击“立即检查”手动触发。
              </p>
            </form>

            {error && <p className="reader-dialog-error" role="alert">{error}</p>}

            {civitaiFavorites.length > 0 && (
              <>
                <div className="reader-github-account">
                  <span>已读取 {civitaiUsername ? `@${civitaiUsername} 的 ` : ""}{civitaiFavorites.length} 个收藏模型</span>
                  {civitaiTruncated && <small>列表较长，仅显示前 2,000 个</small>}
                </div>
                <div className="reader-topic-toolbar">
                  <label className="reader-topic-search">
                    <Search aria-hidden="true" />
                    <span className="reader-visually-hidden">搜索 Civitai 收藏模型</span>
                    <input value={civitaiSearch} onChange={(event) => setCivitaiSearch(event.target.value)} placeholder="搜索模型、作者或类型" />
                  </label>
                  <button className="reader-button reader-button-secondary" type="button" disabled={busy} onClick={selectVisibleCivitaiModels}>
                    全选当前结果
                  </button>
                </div>
                <p className="reader-topic-help">选择要跟踪的模型，最多 100 个。当前订阅和已归档/下架模型不可重复添加。</p>
                <div className="reader-topic-list" aria-live="polite">
                  {filteredCivitaiFavorites.map((model) => {
                    const unavailableReason = model.isSubscribed ? "已订阅" : !model.isAvailable ? "已下架/归档" : ""
                    const checked = civitaiSelection.includes(model.id)
                    const metadata = [model.creator, model.type, model.latestVersionId ? `版本 ${model.latestVersionId}` : ""]
                      .filter(Boolean)
                      .join(" · ")
                    return (
                      <label key={model.id} className={`reader-topic-option ${unavailableReason ? "is-subscribed" : ""}`}>
                        <input
                          type="checkbox"
                          checked={model.isSubscribed || checked}
                          disabled={busy || Boolean(unavailableReason) || (!checked && civitaiSelection.length >= 100)}
                          onChange={() => toggleCivitaiModel(model)}
                        />
                        <span className="reader-topic-check"><Check aria-hidden="true" /></span>
                        <span className="reader-topic-label">
                          <strong>{model.name}</strong>
                          <small>{metadata || "Civitai 模型"}{model.description ? ` · ${model.description}` : ""}</small>
                        </span>
                        {unavailableReason && <span className="reader-topic-existing">{unavailableReason}</span>}
                      </label>
                    )
                  })}
                  {filteredCivitaiFavorites.length === 0 && <p className="reader-topic-empty">没有找到匹配的模型。</p>}
                </div>
                <footer className="reader-topic-footer">
                  <span>已选择 {civitaiSelection.length} / 100</span>
                  <button className="reader-button reader-button-primary" type="button" disabled={!civitaiSelection.length || busy} onClick={() => void handleCivitaiSubscribe()}>
                    {busy ? <LoaderCircle aria-hidden="true" className="reader-spin" /> : <Plus aria-hidden="true" />}
                    <span>{busy ? "正在添加" : "添加所选模型"}</span>
                  </button>
                </footer>
              </>
            )}
          </section>
        ) : (
          <>
            <div className="reader-provider-account">
              <span className={`reader-account-dot ${account?.connected ? "is-connected" : ""}`} />
              <span>
                {account?.connected
                  ? `已登录${account.nickname ? `：${account.nickname}` : ""}`
                  : isPending(login) ? login?.message : "未登录小黑盒"}
              </span>
              {account?.connected ? (
                <button className="reader-link-button" type="button" disabled={busy} onClick={() => void handleLogout()}>
                  <LogOut aria-hidden="true" />退出账号
                </button>
              ) : null}
            </div>

            {error && <p className="reader-dialog-error" role="alert">{error}</p>}

            {loading && !login && !account?.connected ? (
              <div className="reader-dialog-loading"><LoaderCircle aria-hidden="true" className="reader-spin" />正在连接小黑盒…</div>
            ) : !account?.connected ? (
              <section className="reader-qr-section" aria-label="小黑盒扫码登录">
                {login?.qrImage && isPending(login) ? (
                  <>
                    <img className="reader-qr-image" src={login.qrImage} alt="小黑盒登录二维码" />
                    <p className="reader-qr-hint">使用小黑盒客户端扫码，并在手机上确认登录。</p>
                    <p className="reader-qr-expiry">二维码有效期至 {new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(new Date(login.expiresAt))}</p>
                  </>
                ) : (
                  <div className="reader-qr-expired">
                    <Gamepad2 aria-hidden="true" />
                    <p>{login?.message || "准备小黑盒扫码登录"}</p>
                    <button className="reader-button reader-button-primary" type="button" disabled={busy} onClick={() => void startLogin()}>
                      {busy ? <LoaderCircle aria-hidden="true" className="reader-spin" /> : <RefreshCw aria-hidden="true" />}
                      <span>{busy ? "正在生成" : "生成登录二维码"}</span>
                    </button>
                  </div>
                )}
              </section>
            ) : (
              <section className="reader-topic-section" aria-label="选择小黑盒话题">
                <div className="reader-topic-toolbar">
                  <label className="reader-topic-search">
                    <Search aria-hidden="true" />
                    <span className="reader-visually-hidden">搜索话题</span>
                    <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="搜索话题" />
                  </label>
                  <button className="reader-icon-button" type="button" aria-label="刷新话题目录" disabled={loading} onClick={() => void loadTopics()}>
                    {loading ? <LoaderCircle aria-hidden="true" className="reader-spin" /> : <RefreshCw aria-hidden="true" />}
                  </button>
                </div>
                <p className="reader-topic-help">选择最多 20 个话题。每个话题会作为独立订阅源保存在 TabKeep 本机。</p>
                <div className="reader-topic-list" aria-live="polite">
                  {filteredTopics.map((topic) => {
                    const checked = topic.subscribed || selectedIds.includes(topic.id)
                    return (
                      <label key={topic.id} className={`reader-topic-option ${topic.subscribed ? "is-subscribed" : ""}`}>
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={topic.subscribed || busy}
                          onChange={() => toggleTopic(topic)}
                        />
                        <span className="reader-topic-check"><Check aria-hidden="true" /></span>
                        <span className="reader-topic-label">
                          <strong>{topic.name}</strong>
                          {topic.group && <small>{topic.group}</small>}
                        </span>
                        {topic.subscribed && <span className="reader-topic-existing">已订阅</span>}
                      </label>
                    )
                  })}
                  {!loading && filteredTopics.length === 0 && <p className="reader-topic-empty">没有找到匹配的话题。</p>}
                  {loading && <div className="reader-dialog-loading"><LoaderCircle aria-hidden="true" className="reader-spin" />正在读取话题目录…</div>}
                </div>
                <footer className="reader-topic-footer">
                  <span>已选择 {selectedIds.length} / 20</span>
                  <button className="reader-button reader-button-primary" type="button" disabled={!selectedIds.length || busy} onClick={() => void handleSubscribe()}>
                    {busy ? <LoaderCircle aria-hidden="true" className="reader-spin" /> : <Plus aria-hidden="true" />}
                    <span>{busy ? "添加并采集中…" : "添加所选话题"}</span>
                  </button>
                </footer>
              </section>
            )}
          </>
        )}
      </div>
    </dialog>
  )
}
