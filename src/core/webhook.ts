// Orca Bot `webhook.call` dispatcher with exponential backoff retry and strict URL redaction.
import type { FeishuChatType } from '../types'
import { sleepUnref, unrefTimer } from './utils'

export interface BotDispatchRelayContext {
  enabled: boolean
  can_relay: boolean
  relay_depth: number
  max_rounds: number
  root_request_id: string
  relay_chain: string[]
  from_bot?: string
  available_peers: string[]
}

export interface BotDispatchPayload {
  sender_role?: import('../types').SenderRole; sender_label?: string
  target_bot: string; chat_type: FeishuChatType; sender_name: string; thread_id?: string
  message_id: string; received_at: string; relay?: BotDispatchRelayContext
  conversation_key: string; request_id: string; text: string
}

/**
 * Prompt Cache alignment: session-stable fields first (`target_bot` … `conversation_key`), then per-request
 * dynamic fields (`relay`, `message_id`, `received_at`, `request_id`, `text`) strictly last.
 */
export function buildCacheFriendlyPayload(payload: BotDispatchPayload): BotDispatchPayload {
  return {
    target_bot: payload.target_bot,
    chat_type: payload.chat_type,
    sender_name: payload.sender_name,
    ...(payload.sender_role ? { sender_role: payload.sender_role, sender_label: payload.sender_label } : {}),
    ...(payload.thread_id ? { thread_id: payload.thread_id } : {}),
    conversation_key: payload.conversation_key,
    ...(payload.relay ? { relay: payload.relay } : {}),
    message_id: payload.message_id,
    received_at: payload.received_at,
    request_id: payload.request_id,
    text: payload.text
  }
}
export interface BotDispatchOptions { webhookUrl?: string; singleAttempt?: boolean; retryRejectedOnly?: boolean }
export interface BotDispatchResult { accepted: boolean; statusCode?: number; attempts?: number; error?: string }
export interface BotDispatcher { dispatch(payload: BotDispatchPayload, options?: BotDispatchOptions): Promise<BotDispatchResult> }

export const DEFAULT_WEBHOOK_RETRY_DELAYS_MS = [0, 600, 1800] as const

const sanitizeUrl = (text: string): string => text.replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]')

export function formatErrorWithCause(err: unknown): string {
  const parts: string[] = [], seen = new Set<unknown>()
  let cur: unknown = err
  for (let depth = 0; depth < 5 && cur !== undefined && cur !== null && !seen.has(cur); depth++) {
    seen.add(cur)
    if (typeof cur === 'object') {
      const r = cur as { name?: unknown; message?: unknown; code?: unknown; syscall?: unknown; cause?: unknown; errors?: unknown }
      const tokens: string[] = []
      if (typeof r.code === 'string' && r.code) tokens.push(`code=${r.code}`)
      if (typeof r.syscall === 'string' && r.syscall) tokens.push(`syscall=${r.syscall}`)
      if (typeof r.name === 'string' && r.name && r.name !== 'Error' && r.name !== 'TypeError') tokens.push(r.name)
      if (typeof r.message === 'string' && r.message.trim()) tokens.push(sanitizeUrl(r.message.trim()))
      if (Array.isArray(r.errors) && r.errors.length) {
        const inner = r.errors.slice(0, 3).map(formatErrorWithCause).filter(Boolean)
        if (inner.length) tokens.push(`[${inner.join('; ')}]`)
      }
      const label = tokens.join(' ')
      if (label && !parts.includes(label)) parts.push(depth === 0 ? label : `cause: ${label}`)
      cur = r.cause
    } else {
      const text = sanitizeUrl(String(cur).trim())
      if (text && !parts.includes(text)) parts.push(depth === 0 ? text : `cause: ${text}`)
      break
    }
  }
  return parts.join(' | ') || 'unknown error'
}

async function safeErrorCode(res: Response): Promise<string | undefined> {
  try {
    const body = JSON.parse((await res.text().catch(() => '')).slice(0, 4096)) as { code?: unknown; error?: unknown }
    if (!body || typeof body !== 'object') return undefined
    for (const c of [body.code, body.error]) {
      const tok = typeof c === 'number' ? String(c) : c
      if (typeof tok === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(tok)) return tok
    }
  } catch { /* ignore */ }
  return undefined
}

function isTimeoutOrAbortError(err: unknown, aborted: boolean): boolean {
  if (aborted) return true
  if (!err || typeof err !== 'object') return false
  const r = err as { name?: unknown; code?: unknown; cause?: unknown }
  if (r.name === 'AbortError' || r.name === 'TimeoutError') return true
  if (r.code === 'ABORT_ERR' || r.code === 'UND_ERR_HEADERS_TIMEOUT' || r.code === 'UND_ERR_BODY_TIMEOUT') return true
  return Boolean(r.cause && r.cause !== err && isTimeoutOrAbortError(r.cause, false))
}

export class OrcaWebhookDispatcher implements BotDispatcher {
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly retryDelaysMs: readonly number[]
  private readonly sleepImpl: (ms: number) => Promise<void>
  private readonly log: (msg: string) => void

  constructor(opts: {
    fetchImpl?: typeof fetch; timeoutMs?: number; retryDelaysMs?: readonly number[]
    sleepImpl?: (ms: number) => Promise<void>; log?: (msg: string) => void
  } = {}) {
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.timeoutMs = opts.timeoutMs ?? 15_000
    this.retryDelaysMs = opts.retryDelaysMs?.length ? opts.retryDelaysMs : DEFAULT_WEBHOOK_RETRY_DELAYS_MS
    this.sleepImpl = opts.sleepImpl ?? sleepUnref
    this.log = opts.log ?? (() => undefined)
  }

  async dispatch(payload: BotDispatchPayload, options?: BotDispatchOptions): Promise<BotDispatchResult> {
    const webhookUrl = (options?.webhookUrl ?? '').trim()
    if (!webhookUrl) {
      return {
        accepted: false, attempts: 0,
        error: `目标 Bot (${payload.target_bot}) 的 Orca Webhook URL 未配置。请在插件面板编辑配置并粘贴对应自动化卡片的 Webhook URL。`
      }
    }

    const total = options?.singleAttempt ? 1 : this.retryDelaysMs.length
    let lastStatusCode: number | undefined, lastError = 'unknown error'
    const tag = (attempt: number) => `(bot=${payload.target_bot}, request_id=${payload.request_id}, attempt=${attempt}/${total})`

    const orderedPayload = buildCacheFriendlyPayload(payload)
    const bodyJson = JSON.stringify(orderedPayload)
    for (let i = 0; i < total; i++) {
      const attempt = i + 1, delayMs = this.retryDelaysMs[i] ?? 0
      if (i > 0 && delayMs > 0) await this.sleepImpl(delayMs)
      const controller = new AbortController()
      const timer = unrefTimer(setTimeout(() => controller.abort(), this.timeoutMs))
      try {
        const res = await this.fetchImpl(webhookUrl, {
          method: 'POST',
          ...(options?.singleAttempt || options?.retryRejectedOnly ? { redirect: 'manual' as const } : {}),
          headers: { 'Content-Type': 'application/json', 'X-Orca-Feishu-Request-Id': payload.request_id, 'X-Orca-Feishu-Attempt': String(attempt) },
          body: bodyJson, signal: controller.signal
        })
        if (res.ok) return { accepted: true, statusCode: res.status, attempts: attempt }
        lastStatusCode = res.status
        const code = await safeErrorCode(res)
        lastError = `Orca Webhook 返回 HTTP ${res.status}${code ? ` (code=${code})` : ''}`
        if (res.status !== 429 && res.status !== 503) {
          this.log(`webhook non-retryable HTTP ${res.status} ${tag(attempt)}`)
          return { accepted: false, statusCode: res.status, attempts: attempt, error: lastError }
        }
        this.log(`webhook retryable HTTP ${res.status} ${tag(attempt)}`)
      } catch (err) {
        lastStatusCode = undefined
        const detail = formatErrorWithCause(err)
        if (isTimeoutOrAbortError(err, controller.signal.aborted)) {
          lastError = `调用 Orca Webhook 响应超时: ${detail}`
          this.log(`webhook timeout without retry ${tag(attempt)}: ${detail}`)
          return { accepted: false, statusCode: undefined, attempts: attempt, error: lastError }
        }
        lastError = `调用 Orca Webhook 失败: ${detail}`
        if (options?.retryRejectedOnly) return { accepted: false, attempts: attempt, error: lastError }
        this.log(`webhook network error ${tag(attempt)}: ${detail}`)
      } finally { clearTimeout(timer) }
    }
    return { accepted: false, statusCode: lastStatusCode, attempts: total, error: `${lastError}（已重试 ${total} 次）` }
  }
}
