import { useEffect, useState } from "react"
import { PlugZap, RotateCcw } from "lucide-react"
import {
  DEFAULT_TRANSLATE_PROVIDER_CONFIG,
  getTranslateProviderConfig,
  setTranslateProviderConfig,
  testTranslateProvider,
} from "../api"
import type { TranslateProvider, TranslateProviderConfig, TranslateProviderTestResponse } from "../types"
import { Button, Disclosure, Notice, TextField, FormRow, SelectMenu, SettingsGroup } from "../components"
import { errorMessage } from "../lib/errors"

export function TranslationConfigPanel() {
  const [status, setStatus] = useState<string | null>(null)
  const [ready, setReady] = useState(false)
  const [resetPending, setResetPending] = useState(false)
  const [translateProviderConfig, setTranslateProviderConfigState] = useState<TranslateProviderConfig>(
    DEFAULT_TRANSLATE_PROVIDER_CONFIG,
  )
  const [translateProviderSaving, setTranslateProviderSaving] = useState(false)
  const [translateProviderTesting, setTranslateProviderTesting] = useState(false)
  const [translateProviderTest, setTranslateProviderTest] = useState<TranslateProviderTestResponse | null>(
    null,
  )

  useEffect(() => {
    let cancelled = false
    getTranslateProviderConfig()
      .then((value) => {
        if (!cancelled) {
          setTranslateProviderConfigState(value)
          setReady(true)
        }
      })
      .catch((error) => {
        if (!cancelled) setStatus(errorMessage(error))
      })
    return () => {
      cancelled = true
    }
  }, [])

  const saveTranslateProviderSettings = async () => {
    setTranslateProviderSaving(true)
    setStatus(null)
    try {
      const saved = await setTranslateProviderConfig(translateProviderConfig)
      setTranslateProviderConfigState(saved)
      setResetPending(false)
      setStatus("翻译服务设置已保存")
    } catch (err) {
      setStatus(errorMessage(err))
    } finally {
      setTranslateProviderSaving(false)
    }
  }

  const testCurrentTranslateProvider = async () => {
    setTranslateProviderTesting(true)
    setTranslateProviderTest(null)
    setStatus(null)
    try {
      const result = await testTranslateProvider(translateProviderConfig)
      setTranslateProviderTest(result)
      setStatus(
        result.ok
          ? `测试成功 · ${result.provider} · ${result.latencyMs}ms`
          : result.error ?? "翻译服务测试失败",
      )
    } catch (err) {
      setStatus(errorMessage(err))
    } finally {
      setTranslateProviderTesting(false)
    }
  }

  if (!ready) return <Notice>{status ?? "正在读取翻译服务设置…"}</Notice>
  return (
    <SettingsGroup title="翻译服务">
      <div className="tk-panel-body space-y-4">
        {status && <Notice>{status}</Notice>}
        <div className="grid min-w-0 gap-3">
          <FormRow label="翻译服务商">
            <SelectMenu<TranslateProvider>
              label="服务"
              value={translateProviderConfig.provider}
              onChange={(provider) =>
                setTranslateProviderConfigState({ ...translateProviderConfig, provider })
              }
              options={[
                { value: "openai_compatible", label: "使用主模型" },
                { value: "baidu", label: "百度翻译" },
                { value: "volcengine", label: "火山翻译" },
              ]}
            />
          </FormRow>
          {translateProviderConfig.provider === "openai_compatible" && (
            <p className="col-span-full text-sm leading-6 text-muted-foreground">
              翻译将使用已保存的主模型和 API Key。修改模型配置后，请先保存主模型，再测试翻译连接。
            </p>
          )}
          {translateProviderConfig.provider === "baidu" && (
            <>
              <TextField
                label="百度 App ID"
                type="password"
                value={translateProviderConfig.baiduAppId}
                onChange={(value) =>
                  setTranslateProviderConfigState({
                    ...translateProviderConfig,
                    baiduAppId: value,
                  })
                }
                placeholder="在百度翻译开放平台获取"
              />
              <TextField
                label="百度密钥"
                type="password"
                value={translateProviderConfig.baiduSecret}
                onChange={(value) =>
                  setTranslateProviderConfigState({
                    ...translateProviderConfig,
                    baiduSecret: value,
                  })
                }
                placeholder="Secret Key"
              />
            </>
          )}

          {translateProviderConfig.provider === "volcengine" && (
            <>
              <TextField
                label="火山 Access Key"
                type="password"
                value={translateProviderConfig.volcengineAccessKey}
                onChange={(value) =>
                  setTranslateProviderConfigState({
                    ...translateProviderConfig,
                    volcengineAccessKey: value,
                  })
                }
                placeholder="Access Key ID"
              />
              <TextField
                label="火山 Secret Key"
                type="password"
                value={translateProviderConfig.volcengineSecretKey}
                onChange={(value) =>
                  setTranslateProviderConfigState({
                    ...translateProviderConfig,
                    volcengineSecretKey: value,
                  })
                }
                placeholder="Secret Access Key"
              />
              <Disclosure title="服务区域" className="text-sm">
              <TextField
                label="区域代码"
                value={translateProviderConfig.volcengineRegion}
                onChange={(value) =>
                  setTranslateProviderConfigState({
                    ...translateProviderConfig,
                    volcengineRegion: value,
                  })
                }
                placeholder="cn-north-1"
              />
              </Disclosure>
            </>
          )}
        </div>
      </div>
        {resetPending && <Notice>保存后将清除原有的百度和火山翻译凭据。</Notice>}
      <div className="tk-command-bar">
        <Button onClick={saveTranslateProviderSettings} disabled={translateProviderSaving}>
          {translateProviderSaving ? "保存中..." : "保存翻译服务"}
        </Button>
        <Button
          variant="secondary"
          onClick={testCurrentTranslateProvider}
          disabled={translateProviderTesting}
        >
          <PlugZap className={`h-4 w-4 ${translateProviderTesting ? "animate-pulse" : ""}`} />
          {translateProviderTesting ? "测试中..." : "测试连接"}
        </Button>
        <Button
          variant="ghost"
          disabled={translateProviderSaving || translateProviderTesting}
          onClick={() => {
            setStatus(null)
            setTranslateProviderTest(null)
            setTranslateProviderConfigState(DEFAULT_TRANSLATE_PROVIDER_CONFIG)
            setResetPending(true)
          }}
        >
          <RotateCcw className="h-4 w-4" />
          重置
        </Button>
        {translateProviderTest && (
          <span className={`text-sm ${translateProviderTest.ok ? "text-emerald-700" : "text-rose-700"}`}>
            {translateProviderTest.ok
              ? `${translateProviderTest.provider} · ${translateProviderTest.latencyMs}ms · ${translateProviderTest.translatedText ?? ""}`
              : translateProviderTest.error ?? "测试失败"}
          </span>
        )}
      </div>
    </SettingsGroup>
  )
}
