import { useRef } from "react"
import { BookOpen, X } from "lucide-react"

import { Button } from "../components/primitives"

const examples = [
  { provider: "Google Gemini", model: "gemini-3.5-flash-lite", baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/" },
  { provider: "硅基流动", model: "Qwen/Qwen3.5-4B", baseURL: "https://api.siliconflow.cn/v1" },
  { provider: "DeepSeek", model: "deepseek-v4-flash", baseURL: "https://api.deepseek.com" },
  { provider: "OpenAI", model: "gpt-5-mini", baseURL: "https://api.openai.com/v1" },
  { provider: "OpenRouter", model: "openai/gpt-5-mini", baseURL: "https://openrouter.ai/api/v1" },
]

type Example = (typeof examples)[number]

export function ModelExamples({ baseURL, disabled, onApply }: {
  baseURL: string
  disabled: boolean
  onApply: (example: Example, sameService: boolean) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const normalize = (url: string) => url.trim().replace(/\/+$/, "")

  return (
    <>
      <Button variant="ghost" disabled={disabled} aria-haspopup="dialog" onClick={() => dialog.current?.showModal()}>
        <BookOpen className="h-4 w-4" aria-hidden="true" />
        填写示例
      </Button>
      <dialog ref={dialog} aria-labelledby="model-examples-title"
        className="m-auto w-[min(620px,92vw)] max-h-[88vh] overflow-hidden rounded-xl border border-slate-200 bg-white p-0 text-slate-900 shadow-xl backdrop:bg-slate-900/35"
        onClick={(event) => { if (event.target === event.currentTarget) dialog.current?.close() }}>
        <div className="flex max-h-[87vh] flex-col">
          <header className="flex items-center justify-between gap-3 px-5 pt-4">
            <h3 className="text-base font-semibold" id="model-examples-title">主模型 API 填写示例</h3>
            <button className="tk-icon-button" aria-label="关闭示例" onClick={() => dialog.current?.close()}>
              <X className="h-4 w-4" />
            </button>
          </header>
          <p className="px-5 pb-4 pt-1 text-sm leading-5 text-slate-600">
            按申请 API Key 的平台选择地址。模型名可按需修改，无需在地址后加 /chat/completions。
          </p>
          <ul className="min-h-0 divide-y divide-slate-100 overflow-y-auto border-y border-slate-200">
            {examples.map((example) => {
              const sameService = normalize(baseURL) === normalize(example.baseURL)
              return (
                <li key={example.provider} className="flex items-center gap-3 px-5 py-3 hover:bg-slate-50">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 text-sm font-semibold">
                      {example.provider}
                      {sameService && <span className="text-xs font-medium text-sky-700">当前地址</span>}
                    </div>
                    <div className="mt-1 break-all font-mono text-sm">{example.model}</div>
                    <div className="mt-0.5 break-all font-mono text-xs text-slate-600">{example.baseURL}</div>
                  </div>
                  <Button variant="secondary" aria-label={"填入 " + example.provider + " 示例"} onClick={() => {
                    dialog.current?.close()
                    onApply(example, sameService)
                  }}>填入</Button>
                </li>
              )
            })}
          </ul>
          <p className="bg-slate-50 px-5 py-3 text-xs leading-5 text-slate-600">
            切换平台会清空表单中的密钥。点击「保存模型设置」后才会更新已保存的配置。
          </p>
        </div>
      </dialog>
    </>
  )
}
