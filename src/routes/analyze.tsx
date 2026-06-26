import { createFileRoute } from "@tanstack/react-router"
import { type ReactNode, useEffect, useRef, useState } from "react"
import { useAtom } from "jotai"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import { DEEPSEEK_BASE_URL, DEEPSEEK_MODELS, MAX_RECIPIENTS, llmSettingsAtom } from "~/atoms/settings"
import type { EmailConfig, LLMConfig, ScheduleMode } from "~/atoms/settings"
import { apiFetch, llmFetch } from "~/utils/api"

// 收件邮箱白名单正则（域名分段不含点，避免超线性回溯）
const EMAIL_RE = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/
// 每天发送时间 HH:MM（24 小时制）
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

const inputCls =
  "w-full p-2 border border-primary/20 rounded bg-zinc-200/60 dark:bg-zinc-700/40 text-sm focus:outline-none focus:border-primary transition-colors"
const labelCls = "block text-xs op-70 mb-1"
const btnCls =
  "px-4 py-2 rounded bg-primary/20 hover:bg-primary/30 text-sm font-bold disabled:op-50 disabled:cursor-not-allowed flex items-center justify-center gap-1"

export const Route = createFileRoute("/analyze")({ component: AnalyzePage })

interface AnalyzeResult {
  text: string
  newsCount: number
  articleHits: number
}

// 前端勾选后传给 /api/analyze 的素材子集
interface SelectedItem {
  sourceId: string
  title: string
  url: string
}

// 调 /api/analyze 生成口播稿；items 为空时后端取今日全部归档
async function requestAnalyze(apiKey: string, model: string, items?: SelectedItem[]): Promise<AnalyzeResult> {
  return await llmFetch<AnalyzeResult>("analyze", apiKey, {
    method: "POST",
    body: { baseUrl: DEEPSEEK_BASE_URL, model, items },
  })
}

// 服务器上「已生效」的定时任务状态（GET /api/settings，不含 apiKey）
interface ServerStatus {
  enabled: number
  scheduleMode: ScheduleMode
  sendHour: number
  sendMinute: number
  sendAt: number | null
  toEmails: string[]
  hasLlmKey: boolean
  llmModel: string
  lastSentDate: string | null
  updatedAt: number
}

interface Msg {
  ok: boolean
  text: string
}

// 今日归档汇总（GET /api/archive），口播稿选题的原始素材
interface ArchiveItem {
  sourceId: string
  newsId: string
  title: string
  url: string
  firstSeen: number
}
interface ArchiveData {
  total?: number // 精简模式下为原始条数（> count 表示已 AI 精简）
  count: number
  items: ArchiveItem[]
}

// 约束文档（GET /api/prompts）：每份含当前生效内容 + 是否自定义
type PromptKey = "select" | "write"
interface PromptItem {
  content: string
  isCustom: boolean
}
interface PromptData {
  select: PromptItem
  write: PromptItem
}

function pad(n: number) {
  return String(n).padStart(2, "0")
}

// UTC ms → 北京时间 HH:MM
function bjTime(ms: number): string {
  const d = new Date(ms + 8 * 3600 * 1000)
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
}

// sendAt(UTC ms，按北京时间解释) ↔ datetime-local 输入框的 "YYYY-MM-DDTHH:MM"
function sendAtToLocalInput(ms: number | null): string {
  if (!ms) {
    return ""
  }
  const b = new Date(ms + 8 * 3600 * 1000)
  return `${b.getUTCFullYear()}-${pad(b.getUTCMonth() + 1)}-${pad(b.getUTCDate())}T${pad(b.getUTCHours())}:${pad(b.getUTCMinutes())}`
}

function localInputToSendAt(s: string): number | null {
  if (!s) {
    return null
  }
  const ms = Date.parse(`${s}:00+08:00`)
  return Number.isNaN(ms) ? null : ms
}

// 通用弹框外壳：遮罩 + 卡片 + 可滚动内容区 + 可选底部操作栏
function Modal({
  title,
  icon,
  onClose,
  children,
  footer,
}: {
  title: string
  icon?: string
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div
        className="bg-base rounded-xl w-full max-w-2xl max-h-[90vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between p-4 border-b border-primary/15">
          <h3 className="text-lg font-bold flex items-center gap-2">
            {icon && <span className={icon} />}
            {title}
          </h3>
          <button type="button" onClick={onClose} className="op-50 hover:op-100 text-lg" aria-label="关闭">
            <span className="i-ph:x" />
          </button>
        </div>
        <div className="overflow-y-auto flex-1 p-4">{children}</div>
        {footer && <div className="p-4 border-t border-primary/15">{footer}</div>}
      </div>
    </div>
  )
}

// 拉取汇总弹框：勾选今日归档素材（默认全选）→ 底部「立即分析」生成口播稿
function ArchiveDialog({
  apiKey,
  model,
  onResult,
  onClose,
}: {
  apiKey: string
  model: string
  onResult: (r: AnalyzeResult) => void
  onClose: () => void
}) {
  const [data, setData] = useState<ArchiveData | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState("")
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [analyzing, setAnalyzing] = useState(false)
  const [analyzeErr, setAnalyzeErr] = useState("")
  const selectAllRef = useRef<HTMLInputElement>(null)

  const keyOf = (it: ArchiveItem) => `${it.sourceId}-${it.newsId}`
  const llmKey = apiKey.trim()

  useEffect(() => {
    let alive = true
    async function load() {
      try {
        // 有 key：拉取后用 DeepSeek 初筛去重（几百条 → 最多 50 条）；无 key：直接拉全部
        const d = llmKey
          ? await llmFetch<ArchiveData>("shortlist", llmKey, {
            method: "POST",
            body: { baseUrl: DEEPSEEK_BASE_URL, model },
          })
          : await apiFetch<ArchiveData>("archive")
        if (alive) {
          setData(d)
          // 默认全选
          setSelected(new Set(d.items.map((it) => `${it.sourceId}-${it.newsId}`)))
        }
      } catch (e: any) {
        if (alive) {
          setErr(e?.data?.message || e?.message || "拉取失败，请重试")
        }
      } finally {
        if (alive) {
          setLoading(false)
        }
      }
    }
    void load()
    return () => {
      alive = false
    }
  }, [llmKey, model])

  const total = data?.items.length ?? 0

  // 部分勾选时显示半选态（indeterminate 只能由 JS 设置）
  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = selected.size > 0 && selected.size < total
    }
  }, [selected, total])

  function toggle(key: string) {
    setAnalyzeErr("")
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(key)) {
        next.delete(key)
      } else {
        next.add(key)
      }
      return next
    })
  }

  function toggleAll() {
    setAnalyzeErr("")
    if (!data) {
      return
    }
    setSelected((prev) => (prev.size < total ? new Set(data.items.map(keyOf)) : new Set()))
  }

  async function analyze() {
    if (!data || selected.size === 0) {
      return
    }
    if (!apiKey.trim()) {
      setAnalyzeErr("请先在左侧填写 DeepSeek API Key")
      return
    }
    const items: SelectedItem[] = data.items
      .filter((it) => selected.has(keyOf(it)))
      .map((it) => ({ sourceId: it.sourceId, title: it.title, url: it.url }))
    setAnalyzing(true)
    setAnalyzeErr("")
    try {
      const r = await requestAnalyze(apiKey.trim(), model, items)
      onResult(r)
    } catch (e: any) {
      setAnalyzeErr(e?.data?.message || e?.message || "分析失败，请重试")
    } finally {
      setAnalyzing(false)
    }
  }

  let body: ReactNode = null
  if (loading) {
    body = (
      <div className="text-sm op-60 flex items-center gap-2">
        <span className="i-ph:circle-dashed animate-spin" />
        {llmKey ? "DeepSeek 精简去重中…（从今日全部新闻里筛出最多 50 条，约十几秒）" : "拉取中…"}
      </div>
    )
  } else if (err) {
    body = (
      <div className="p-2 text-sm text-red-500 bg-red-500/10 rounded flex items-center gap-1">
        <span className="i-ph:warning-circle" />
        {err}
      </div>
    )
  } else if (data) {
    body = (
      <>
        <div className="text-sm op-70 mb-3">
          {data.total && data.total > data.count ? (
            <>
              已用 DeepSeek 从 <b>{data.total}</b>
              {" 条精简去重为 "}
              <b className="color-primary">{data.count}</b>
              {" 条，勾选要分析的新闻（默认全选）"}
            </>
          ) : (
            <>
              今日已归档 <b className="color-primary">{data.count}</b>
              {" 条，勾选要分析的新闻（默认全选）"}
            </>
          )}
        </div>
        {data.count === 0 ? (
          <div className="text-sm op-50">今日暂无归档，等自动抓取任务跑过一次后再试。</div>
        ) : (
          <ul className="flex flex-col gap-1">
            {data.items.map((it) => {
              const key = keyOf(it)
              const checked = selected.has(key)
              return (
                <li key={key}>
                  <label
                    className={$([
                      "flex items-center gap-2 text-sm rounded px-2 py-1.5 cursor-pointer transition-colors",
                      checked ? "bg-primary/10" : "hover:bg-primary/5",
                    ])}
                  >
                    <input type="checkbox" className="shrink-0" checked={checked} onChange={() => toggle(key)} />
                    <span className="shrink-0 op-50 font-mono text-xs">{bjTime(it.firstSeen)}</span>
                    <span className="shrink-0 px-1.5 py-0.5 rounded bg-primary/10 text-xs">{it.sourceId}</span>
                    <span className="truncate" title={it.title}>
                      {it.title}
                    </span>
                    <a
                      href={it.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="shrink-0 ml-auto op-40 hover:op-100 hover:color-primary"
                      title="打开原文"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <span className="i-ph:arrow-square-out" />
                    </a>
                  </label>
                </li>
              )
            })}
          </ul>
        )}
      </>
    )
  }

  const footer =
    data && data.count > 0 ? (
      <div className="flex items-center gap-3 flex-wrap">
        <label className="flex items-center gap-1.5 text-sm cursor-pointer">
          <input
            ref={selectAllRef}
            type="checkbox"
            checked={total > 0 && selected.size === total}
            onChange={toggleAll}
          />
          全选
        </label>
        <span className="text-xs op-60">
          已选 {selected.size}
          {" / "}
          {total}
        </span>
        {analyzeErr && (
          <span className="text-xs text-red-500 flex items-center gap-1">
            <span className="i-ph:warning-circle" />
            {analyzeErr}
          </span>
        )}
        <button
          type="button"
          onClick={analyze}
          disabled={analyzing || selected.size === 0 || !apiKey.trim()}
          className={$([btnCls, "ml-auto"])}
        >
          <span className={analyzing ? "i-ph:circle-dashed animate-spin" : "i-ph:magic-wand"} />
          {analyzing ? "分析中…" : `立即分析（${selected.size}）`}
        </button>
      </div>
    ) : null

  return (
    <Modal title="今日新闻汇总" icon="i-ph:database" onClose={onClose} footer={footer}>
      {body}
    </Modal>
  )
}

const PROMPT_META: {
  key: PromptKey
  label: string
  purpose: string
  writeWhat: string
  note: string
}[] = [
  {
    key: "select",
    label: "选题规则",
    purpose: "从今天抓到的几百条新闻里，挑出 1 条主线 + 2-4 条呼应新闻，决定这期视频「讲什么」",
    writeWhat:
      "选题口味（偏爱哪些类型/热点词，如 AI、特朗普、美股）、什么算「爆款」、多源都在报的热点怎么优先、选题阶段要避开的题材",
    note: "只负责「选」不写稿；输出是固定 JSON 结构（主线/呼应/热点），别改字段本身；标题、链接原样照抄",
  },
  {
    key: "write",
    label: "写稿规则",
    purpose: "把选中的新闻写成 400-500 字口播稿（含吸睛大标题 + 片尾「本期主线」）",
    writeWhat:
      "稿件结构与各段字数、开头钩子公式、语言风格（白话/短句/第二人称）、数字读法、要植入的热点、合规红线与安全表达",
    note: "只管「怎么写」不挑新闻；第一行必须是 # 大标题，正文纯文本不带 markdown；结尾保留「本期主线：…」一行",
  },
]

const promptTextareaCls =
  "w-full h-64 p-3 border border-primary/20 rounded bg-zinc-200/60 dark:bg-zinc-700/40 text-xs font-mono leading-relaxed focus:outline-none focus:border-primary transition-colors resize-y"

// 查看/编辑口播稿约束 prompt：两份各一个可编辑文本框，可保存 / 恢复默认
function PromptDialog({ onClose }: { onClose: () => void }) {
  const [data, setData] = useState<PromptData | null>(null)
  const [drafts, setDrafts] = useState<Record<PromptKey, string>>({ select: "", write: "" })
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState("")
  const [saving, setSaving] = useState<PromptKey | null>(null)
  const [msg, setMsg] = useState<Partial<Record<PromptKey, Msg>>>({})

  async function load() {
    setLoading(true)
    setErr("")
    try {
      const d = await apiFetch<PromptData>("prompts")
      setData(d)
      setDrafts({ select: d.select.content, write: d.write.content })
    } catch (e: any) {
      setErr(e?.data?.message || e?.message || "读取失败，请重试")
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
  }, [])

  async function save(key: PromptKey) {
    const content = drafts[key]
    if (!content.trim()) {
      setMsg((m) => ({ ...m, [key]: { ok: false, text: "内容不能为空" } }))
      return
    }
    setSaving(key)
    setMsg((m) => ({ ...m, [key]: undefined }))
    try {
      await apiFetch("prompts", { method: "PUT", body: { key, content } })
      setData((d) => (d ? { ...d, [key]: { content, isCustom: true } } : d))
      setMsg((m) => ({ ...m, [key]: { ok: true, text: "已保存" } }))
    } catch (e: any) {
      setMsg((m) => ({ ...m, [key]: { ok: false, text: e?.data?.message || e?.message || "保存失败" } }))
    } finally {
      setSaving(null)
    }
  }

  async function reset(key: PromptKey) {
    setSaving(key)
    setMsg((m) => ({ ...m, [key]: undefined }))
    try {
      await apiFetch("prompts", { method: "DELETE", query: { key } })
      const d = await apiFetch<PromptData>("prompts")
      setData(d)
      setDrafts((dr) => ({ ...dr, [key]: d[key].content }))
      setMsg((m) => ({ ...m, [key]: { ok: true, text: "已恢复默认" } }))
    } catch (e: any) {
      setMsg((m) => ({ ...m, [key]: { ok: false, text: e?.data?.message || e?.message || "恢复失败" } }))
    } finally {
      setSaving(null)
    }
  }

  let body: ReactNode = null
  if (loading) {
    body = (
      <div className="text-sm op-60 flex items-center gap-2">
        <span className="i-ph:circle-dashed animate-spin" />
        读取中…
      </div>
    )
  } else if (err) {
    body = (
      <div className="p-2 text-sm text-red-500 bg-red-500/10 rounded flex items-center gap-1">
        <span className="i-ph:warning-circle" />
        {err}
      </div>
    )
  } else if (data) {
    body = (
      <div className="flex flex-col gap-5">
        {PROMPT_META.map((p) => {
          const item = data[p.key]
          const dirty = drafts[p.key] !== item.content
          const m = msg[p.key]
          return (
            <section key={p.key}>
              <div className="flex items-center gap-2 mb-1">
                <h4 className="text-sm font-bold op-80 flex items-center gap-1">
                  <span className="i-ph:file-text" />
                  {p.label}
                </h4>
                <span
                  className={$([
                    "text-xs px-1.5 py-0.5 rounded",
                    item.isCustom ? "bg-primary/15 color-primary" : "op-50 bg-primary/5",
                  ])}
                >
                  {item.isCustom ? "已自定义" : "默认"}
                </span>
              </div>
              <div className="mb-2 flex flex-col gap-0.5 text-xs op-60 leading-relaxed">
                <p>
                  <span className="font-medium op-80">作用 · </span>
                  {p.purpose}
                </p>
                <p>
                  <span className="font-medium op-80">该写什么 · </span>
                  {p.writeWhat}
                </p>
                <p>
                  <span className="font-medium op-80">注意 · </span>
                  {p.note}
                </p>
              </div>
              <textarea
                className={promptTextareaCls}
                value={drafts[p.key]}
                spellCheck={false}
                onChange={(e) => {
                  setMsg((mm) => ({ ...mm, [p.key]: undefined }))
                  setDrafts((dr) => ({ ...dr, [p.key]: e.target.value }))
                }}
              />
              <div className="flex items-center gap-2 mt-1.5">
                <button
                  type="button"
                  onClick={() => save(p.key)}
                  disabled={saving !== null || !dirty || !drafts[p.key].trim()}
                  className={btnCls}
                >
                  <span className={saving === p.key ? "i-ph:circle-dashed animate-spin" : "i-ph:floppy-disk"} />
                  保存
                </button>
                {item.isCustom && (
                  <button
                    type="button"
                    onClick={() => reset(p.key)}
                    disabled={saving !== null}
                    className="px-3 py-1.5 rounded text-sm bg-primary/10 hover:bg-primary/20 transition-colors disabled:op-50"
                  >
                    <span className="i-ph:arrow-counter-clockwise mr-1" />
                    恢复默认
                  </button>
                )}
                {m && (
                  <span className={$(["text-xs flex items-center gap-1", m.ok ? "color-primary" : "text-red-500"])}>
                    <span className={m.ok ? "i-ph:check-circle" : "i-ph:warning-circle"} />
                    {m.text}
                  </span>
                )}
              </div>
            </section>
          )
        })}
      </div>
    )
  }

  return (
    <Modal title="口播稿规则（可编辑）" icon="i-ph:scroll" onClose={onClose}>
      {body}
    </Modal>
  )
}

// 结果弹框：渲染口播稿 + 复制 + 发送邮件
function ResultDialog({
  result,
  recipientCount,
  onClose,
  onSend,
  sending,
  sendMsg,
}: {
  result: AnalyzeResult
  recipientCount: number
  onClose: () => void
  onSend: () => void
  sending: boolean
  sendMsg: Msg | null
}) {
  const [copied, setCopied] = useState(false)

  async function copy() {
    try {
      await navigator.clipboard.writeText(result.text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // 忽略复制失败
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div
        className="bg-base rounded-xl w-full max-w-2xl max-h-[90vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between p-4 border-b border-primary/15">
          <h3 className="text-lg font-bold flex items-center gap-2">
            <span className="i-ph:file-text" />
            分析结果
            <span className="text-xs op-50 font-normal">
              {result.newsCount}
              {" 条素材 · 抓取 "}
              {result.articleHits}
              {" 篇正文"}
            </span>
          </h3>
          <button type="button" onClick={onClose} className="op-50 hover:op-100 text-lg" aria-label="关闭">
            <span className="i-ph:x" />
          </button>
        </div>

        <article className="prose prose-sm dark:prose-invert max-w-none p-4 overflow-y-auto flex-1">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={{
              a: ({ children, ...props }) => (
                <a {...props} target="_blank" rel="noopener noreferrer">
                  {children}
                </a>
              ),
            }}
          >
            {result.text}
          </ReactMarkdown>
        </article>

        <div className="flex items-center gap-3 flex-wrap p-4 border-t border-primary/15">
          <button
            type="button"
            onClick={copy}
            className="px-3 py-1.5 rounded hover:bg-primary/10 text-sm flex items-center gap-1"
          >
            <span className="i-ph:copy" />
            {copied ? "已复制 ✓" : "复制原文"}
          </button>
          <button type="button" onClick={onSend} disabled={sending} className={btnCls}>
            <span className="i-ph:paper-plane-tilt" />
            {sending ? "发送中…" : `发送邮件（${recipientCount}）`}
          </button>
          {sendMsg && (
            <span
              className={`text-sm flex items-center gap-1 ${sendMsg.ok ? "text-green-600 dark:text-green-400" : "text-red-500"}`}
            >
              <span className={sendMsg.ok ? "i-ph:check-circle" : "i-ph:warning-circle"} />
              {sendMsg.text}
            </span>
          )}
        </div>
      </div>
    </div>
  )
}

function AnalyzePage() {
  const [settings, setSettings] = useAtom(llmSettingsAtom)
  const [dailyTime, setDailyTime] = useState(`${pad(settings.email.sendHour)}:${pad(settings.email.sendMinute)}`)

  const [analyzing, setAnalyzing] = useState(false)
  const [analyzeErr, setAnalyzeErr] = useState("")
  const [result, setResult] = useState<AnalyzeResult | null>(null)
  const [resultOpen, setResultOpen] = useState(false)

  const [sending, setSending] = useState(false)
  const [sendMsg, setSendMsg] = useState<Msg | null>(null)

  const [savingSchedule, setSavingSchedule] = useState(false)
  const [scheduleMsg, setScheduleMsg] = useState<Msg | null>(null)

  const [serverStatus, setServerStatus] = useState<ServerStatus | null>(null)
  const [statusLoading, setStatusLoading] = useState(true)

  const [archiveOpen, setArchiveOpen] = useState(false)
  const [promptOpen, setPromptOpen] = useState(false)

  // 加载服务器真实状态，并用「已生效的定时设置」校准草稿（apiKey / 邮箱不动）
  useEffect(() => {
    let alive = true
    async function load() {
      try {
        const s = await apiFetch<ServerStatus>("settings")
        if (!alive) {
          return
        }
        setServerStatus(s)
        setSettings((prev) => ({
          ...prev,
          email: {
            ...prev.email,
            enabled: !!s.enabled,
            scheduleMode: s.scheduleMode,
            sendHour: s.sendHour,
            sendMinute: s.sendMinute,
            sendAt: s.sendAt,
          },
        }))
        setDailyTime(`${pad(s.sendHour)}:${pad(s.sendMinute)}`)
      } catch {
        if (alive) {
          setServerStatus(null)
        }
      } finally {
        if (alive) {
          setStatusLoading(false)
        }
      }
    }
    void load()
    return () => {
      alive = false
    }
  }, [setSettings])

  const cfg = settings.llm
  const email = settings.email

  function setCfg<K extends keyof LLMConfig>(key: K, value: LLMConfig[K]) {
    setSettings({ ...settings, llm: { ...settings.llm, [key]: value } })
  }

  function setEmail<K extends keyof EmailConfig>(key: K, value: EmailConfig[K]) {
    setScheduleMsg(null)
    setSettings({ ...settings, email: { ...settings.email, [key]: value } })
  }

  function cleanEmails(): string[] {
    return email.toEmails.map((e) => e.trim()).filter(Boolean)
  }

  // 校验收件邮箱：合法返回清洗后的列表，否则抛错
  function requireValidEmails(): string[] {
    const cleaned = cleanEmails()
    if (cleaned.length === 0) {
      throw new Error("请至少填写一个收件邮箱")
    }
    const bad = cleaned.find((e) => !EMAIL_RE.test(e))
    if (bad) {
      throw new Error(`收件邮箱格式无效：${bad}`)
    }
    return cleaned
  }

  // 拉取服务器最新状态，刷新顶部「当前定时任务」徽标
  async function refreshStatus() {
    try {
      const s = await apiFetch<ServerStatus>("settings")
      setServerStatus(s)
    } catch {
      // 拉取失败则保留旧状态
    }
  }

  // 草稿与服务器已生效设置是否不一致（有未保存修改）
  function scheduleDirty(): boolean {
    if (!serverStatus) {
      return false
    }
    if (email.enabled !== !!serverStatus.enabled) {
      return true
    }
    if (!email.enabled) {
      return false
    }
    if (email.scheduleMode !== serverStatus.scheduleMode) {
      return true
    }
    if (cleanEmails().join(",") !== serverStatus.toEmails.join(",")) {
      return true
    }
    if (email.scheduleMode === "daily") {
      const m = TIME_RE.exec(dailyTime.trim())
      const h = m ? Number(m[1]) : email.sendHour
      const min = m ? Number(m[2]) : email.sendMinute
      return h !== serverStatus.sendHour || min !== serverStatus.sendMinute
    }
    return (email.sendAt ?? null) !== (serverStatus.sendAt ?? null)
  }

  // 顶部「当前定时任务」徽标文案
  function statusLabel(): string {
    if (statusLoading) {
      return "正在读取服务器定时状态…"
    }
    if (!serverStatus) {
      return "无法读取服务器状态，请刷新重试"
    }
    if (!serverStatus.enabled) {
      return "当前未开启定时任务"
    }
    const n = serverStatus.toEmails.length
    if (serverStatus.scheduleMode === "daily") {
      return `当前定时任务：每天 ${pad(serverStatus.sendHour)}:${pad(serverStatus.sendMinute)} → ${n} 个邮箱`
    }
    const at = serverStatus.sendAt ? sendAtToLocalInput(serverStatus.sendAt).replace("T", " ") : "未设时间"
    return `当前定时任务：一次性 ${at} → ${n} 个邮箱`
  }

  // 左栏：立即分析全部今日素材（仅生成，不发送）
  async function onAnalyze() {
    setAnalyzeErr("")
    const apiKey = cfg.apiKey.trim()
    if (!apiKey) {
      setAnalyzeErr("请先填写 DeepSeek API Key")
      return
    }
    setAnalyzing(true)
    try {
      const data = await requestAnalyze(apiKey, cfg.model)
      setResult(data)
      setSendMsg(null)
      setResultOpen(true)
    } catch (e: any) {
      setAnalyzeErr(e?.data?.message || e?.message || "分析失败，请重试")
    } finally {
      setAnalyzing(false)
    }
  }

  // 拉取汇总弹框分析完成：收下结果，关弹框、开结果框（复用复制 / 发送邮件）
  function handleArchiveResult(r: AnalyzeResult) {
    setResult(r)
    setSendMsg(null)
    setArchiveOpen(false)
    setResultOpen(true)
  }

  // 弹框：手动发送当前分析结果（独立于定时任务）
  async function onSendEmail() {
    if (!result) {
      return
    }
    setSendMsg(null)
    let recipients: string[]
    try {
      recipients = requireValidEmails()
    } catch (e: any) {
      setSendMsg({ ok: false, text: e.message })
      return
    }
    setSending(true)
    try {
      await apiFetch("send", {
        method: "POST",
        body: { text: result.text, toEmails: recipients },
      })
      setSendMsg({ ok: true, text: `已发送到 ${recipients.length} 个邮箱` })
    } catch (e: any) {
      setSendMsg({ ok: false, text: e?.data?.message || e?.message || "发送失败，请重试" })
    } finally {
      setSending(false)
    }
  }

  // 右栏：开启 / 停用定时发送（单行表，覆盖式，保证唯一任务）
  async function onSaveSchedule() {
    setScheduleMsg(null)

    if (!email.enabled) {
      setSavingSchedule(true)
      try {
        await apiFetch("settings", { method: "PUT", body: { enabled: 0 } })
        await refreshStatus()
        setScheduleMsg({ ok: true, text: "已停用定时发送，服务器上的定时任务已清除" })
      } catch (e: any) {
        setScheduleMsg({ ok: false, text: e?.message || "保存失败，请重试" })
      } finally {
        setSavingSchedule(false)
      }
      return
    }

    const apiKey = cfg.apiKey.trim()
    if (!apiKey) {
      setScheduleMsg({ ok: false, text: "请先在左侧填写 DeepSeek API Key" })
      return
    }
    let recipients: string[]
    try {
      recipients = requireValidEmails()
    } catch (e: any) {
      setScheduleMsg({ ok: false, text: e.message })
      return
    }

    let sendHour = email.sendHour
    let sendMinute = email.sendMinute
    if (email.scheduleMode === "daily") {
      const m = TIME_RE.exec(dailyTime.trim())
      if (!m) {
        setScheduleMsg({ ok: false, text: "每天发送时间格式不正确，请输入 00:00 ~ 23:59" })
        return
      }
      sendHour = Number(m[1])
      sendMinute = Number(m[2])
    } else {
      if (!email.sendAt) {
        setScheduleMsg({ ok: false, text: "请选择一次性发送的时间" })
        return
      }
      if (email.sendAt <= Date.now()) {
        setScheduleMsg({ ok: false, text: "一次性发送时间必须晚于当前时间" })
        return
      }
    }

    setSavingSchedule(true)
    try {
      // 真实校验 key 有效性，避免定时任务凌晨用错 key 静默失败
      try {
        await llmFetch("validate-key", apiKey, {
          method: "POST",
          body: { baseUrl: DEEPSEEK_BASE_URL },
        })
      } catch (e: any) {
        setScheduleMsg({ ok: false, text: e?.data?.message || e?.message || "API Key 校验失败，请检查后重试" })
        return
      }

      await apiFetch<{ ok: boolean }>("settings", {
        method: "PUT",
        body: {
          enabled: 1,
          toEmails: recipients,
          scheduleMode: email.scheduleMode,
          sendHour,
          sendMinute,
          sendAt: email.scheduleMode === "once" ? email.sendAt : null,
          llmApiKey: apiKey,
          llmBaseUrl: DEEPSEEK_BASE_URL,
          llmModel: cfg.model,
        },
      })
      setSettings({ ...settings, email: { ...email, toEmails: recipients, sendHour, sendMinute } })
      await refreshStatus()
      setScheduleMsg({
        ok: true,
        text:
          email.scheduleMode === "daily"
            ? `已开启定时发送：每天 ${pad(sendHour)}:${pad(sendMinute)}`
            : "已开启定时发送：到点发送一次",
      })
    } catch (e: any) {
      setScheduleMsg({ ok: false, text: e?.message || "保存失败，请重试" })
    } finally {
      setSavingSchedule(false)
    }
  }

  return (
    <div className="max-w-3xl mx-auto p-4 flex flex-col gap-4">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h2 className="text-xl font-bold flex items-center gap-2">
          <span className="i-ph:robot" />
          新闻抓取分析 · 口播稿
        </h2>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setArchiveOpen(true)}
            className="text-sm flex items-center gap-1 px-3 py-1.5 rounded bg-primary/10 hover:bg-primary/20 transition-colors"
          >
            <span className="i-ph:database" />
            拉取汇总
          </button>
          <button
            type="button"
            onClick={() => setPromptOpen(true)}
            className="text-sm flex items-center gap-1 px-3 py-1.5 rounded bg-primary/10 hover:bg-primary/20 transition-colors"
          >
            <span className="i-ph:scroll" />
            编辑 prompt
          </button>
        </div>
      </div>

      <div className="grid gap-4 md:grid-cols-2 items-start">
        {/* 左栏：内容生成 */}
        <section className="border border-primary/15 rounded-lg p-4 flex flex-col gap-3">
          <h3 className="text-sm font-bold op-80 flex items-center gap-1">
            <span className="i-ph:sparkle" />
            内容生成
          </h3>

          <div>
            <label className={labelCls}>DeepSeek API Key</label>
            <input
              type="password"
              className={inputCls}
              value={cfg.apiKey}
              onChange={(e) => setCfg("apiKey", e.target.value)}
              placeholder="sk-..."
            />
          </div>

          <div>
            <label className={labelCls}>Model</label>
            <select className={inputCls} value={cfg.model} onChange={(e) => setCfg("model", e.target.value)}>
              {DEEPSEEK_MODELS.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
              {!DEEPSEEK_MODELS.includes(cfg.model) && (
                <option value={cfg.model}>
                  {cfg.model}
                  {" (custom)"}
                </option>
              )}
            </select>
          </div>

          <button type="button" onClick={onAnalyze} disabled={analyzing || !cfg.apiKey.trim()} className={btnCls}>
            <span className={analyzing ? "i-ph:circle-dashed animate-spin" : "i-ph:magic-wand"} />
            {analyzing ? "分析中…" : "立即分析"}
          </button>

          {analyzeErr && (
            <div className="p-2 text-sm text-red-500 bg-red-500/10 rounded">
              <span className="i-ph:warning-circle inline-block align-middle mr-1" />
              {analyzeErr}
            </div>
          )}

          {result && !analyzing && (
            <button
              type="button"
              onClick={() => setResultOpen(true)}
              className="self-start text-sm flex items-center gap-1 px-3 py-1.5 rounded bg-primary/10 hover:bg-primary/20 transition-colors"
            >
              <span className="i-ph:eye" />
              查看结果
            </button>
          )}

          <div className="text-xs op-50">
            点「立即分析」对今日全部素材生成口播稿；或点右上「拉取汇总」——会先用 DeepSeek 把今日新闻精简去重为最多 50
            条，你再勾选分析。结果均可复制 / 发送邮件。
          </div>
        </section>

        {/* 右栏：邮件投递 */}
        <section className="border border-primary/15 rounded-lg p-4 flex flex-col gap-3">
          <h3 className="text-sm font-bold op-80 flex items-center gap-1">
            <span className="i-ph:envelope-simple" />
            邮件投递（定时）
          </h3>

          {/* 服务器真实状态：只反映已保存生效的定时任务，与下方草稿区分 */}
          <div className="text-xs rounded-md px-3 py-2 bg-primary/5 flex items-start gap-2">
            <span
              className={$([
                "mt-0.5 shrink-0",
                statusLoading
                  ? "i-ph:circle-dashed animate-spin"
                  : serverStatus?.enabled
                    ? "i-ph:check-circle text-green-600 dark:text-green-400"
                    : "i-ph:moon op-60",
              ])}
            />
            <div className="flex flex-col gap-0.5">
              <span className="font-medium">{statusLabel()}</span>
              {serverStatus && serverStatus.enabled === 1 && serverStatus.lastSentDate && (
                <span className="op-50">
                  上次发送日期：
                  {serverStatus.lastSentDate}
                </span>
              )}
            </div>
          </div>

          <div>
            <label className={labelCls}>收件邮箱（最多 {MAX_RECIPIENTS} 个 · 手动 / 定时共用）</label>
            <div className="flex flex-col gap-2">
              {email.toEmails.map((addr, i) => {
                // 简单的可增删字符串列表，按 index 操作即可
                return (
                  // eslint-disable-next-line react/no-array-index-key
                  <div key={i} className="flex gap-2 items-center">
                    <input
                      type="email"
                      className={inputCls}
                      value={addr}
                      onChange={(e) => {
                        const next = [...email.toEmails]
                        next[i] = e.target.value
                        setEmail("toEmails", next)
                      }}
                      placeholder="your@email.com"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        setEmail(
                          "toEmails",
                          email.toEmails.filter((_, j) => j !== i),
                        )
                      }
                      className="shrink-0 w-8 h-8 flex items-center justify-center rounded op-50 hover:op-100 hover:text-red-500 hover:bg-red-500/10 transition-colors"
                      aria-label="删除该邮箱"
                    >
                      <span className="i-ph:trash" />
                    </button>
                  </div>
                )
              })}
              {email.toEmails.length < MAX_RECIPIENTS && (
                <button
                  type="button"
                  onClick={() => setEmail("toEmails", [...email.toEmails, ""])}
                  className="self-start flex items-center gap-1 text-xs px-2 py-1 rounded bg-primary/10 hover:bg-primary/20 transition-colors"
                >
                  <span className="i-ph:plus" />
                  添加邮箱
                </button>
              )}
            </div>
          </div>

          <label
            className={$([
              "flex items-center gap-2 p-3 rounded-lg cursor-pointer transition-colors",
              email.enabled ? "bg-primary/15" : "bg-primary/5 hover:bg-primary/10",
            ])}
          >
            <input type="checkbox" checked={email.enabled} onChange={(e) => setEmail("enabled", e.target.checked)} />
            <span className="text-sm font-medium flex items-center gap-1">
              <span className="i-ph:clock" />
              开启定时发送
            </span>
            <span className="ml-auto text-xs op-50">{email.enabled ? "草稿：开" : "草稿：关"}</span>
          </label>

          {email.enabled && (
            <>
              <div className="flex gap-2">
                {(
                  [
                    { id: "daily", label: "每天", icon: "i-ph:repeat" },
                    { id: "once", label: "一次", icon: "i-ph:calendar-check" },
                  ] as const
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => setEmail("scheduleMode", m.id)}
                    className={$([
                      "flex-1 flex items-center justify-center gap-1 px-3 py-1.5 rounded-md text-sm transition-all border",
                      email.scheduleMode === m.id
                        ? "bg-primary/15 border-primary/40 color-primary font-bold"
                        : "border-transparent bg-primary/5 op-70 hover:op-100",
                    ])}
                  >
                    <span className={m.icon} />
                    {m.label}
                  </button>
                ))}
              </div>

              {email.scheduleMode === "daily" ? (
                <div>
                  <label className={labelCls}>每天发送时间（24 小时制，如 09:00）</label>
                  <input
                    type="text"
                    className={inputCls}
                    value={dailyTime}
                    onChange={(e) => {
                      setScheduleMsg(null)
                      setDailyTime(e.target.value)
                    }}
                    placeholder="09:00"
                    maxLength={5}
                    inputMode="numeric"
                  />
                </div>
              ) : (
                <div>
                  <label className={labelCls}>发送时间（北京时间，发完自动关闭）</label>
                  <input
                    type="datetime-local"
                    className={inputCls}
                    value={sendAtToLocalInput(email.sendAt)}
                    min={sendAtToLocalInput(Date.now())}
                    onChange={(e) => setEmail("sendAt", localInputToSendAt(e.target.value))}
                  />
                </div>
              )}

              <div className="text-xs op-50">
                服务器到点用 DeepSeek 自动生成并发送，实际由 GitHub Actions 调度，可能延迟最多 30 分钟。
              </div>
            </>
          )}

          {!statusLoading && scheduleDirty() && (
            <div className="text-xs flex items-center gap-1 text-amber-600 dark:text-amber-400">
              <span className="i-ph:warning shrink-0" />
              有未保存的修改，点下方按钮后才会生效
            </div>
          )}

          <button type="button" onClick={onSaveSchedule} disabled={savingSchedule} className={btnCls}>
            <span className="i-ph:clock" />
            {savingSchedule ? "处理中…" : email.enabled ? "开启定时发送" : "停用定时发送"}
          </button>

          {scheduleMsg && (
            <div
              className={`p-2 text-sm rounded flex items-center gap-1 ${scheduleMsg.ok ? "text-green-600 dark:text-green-400 bg-green-500/10" : "text-red-500 bg-red-500/10"}`}
            >
              <span className={scheduleMsg.ok ? "i-ph:check-circle" : "i-ph:warning-circle"} />
              {scheduleMsg.text}
            </div>
          )}
        </section>
      </div>

      {resultOpen && result && (
        <ResultDialog
          result={result}
          recipientCount={cleanEmails().length}
          onClose={() => setResultOpen(false)}
          onSend={onSendEmail}
          sending={sending}
          sendMsg={sendMsg}
        />
      )}

      {archiveOpen && (
        <ArchiveDialog
          apiKey={cfg.apiKey}
          model={cfg.model}
          onResult={handleArchiveResult}
          onClose={() => setArchiveOpen(false)}
        />
      )}
      {promptOpen && <PromptDialog onClose={() => setPromptOpen(false)} />}
    </div>
  )
}
