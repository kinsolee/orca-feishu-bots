// Feishu/Lark OpenAPI REST client (tenant token cache, bot info, IM messages/cards/reactions)
// and BotInfoTracker with exponential backoff + jitter + coalesced lazy refresh.
import type { BotInfoStatus } from '../types'
import { parseRawMessageItems } from './context'
import {
  BOT_INFO_TIMEOUT_MS,
  FEISHU_HTTP_TIMEOUT_MS,
  fallbackReplyUuid,
  type FeishuBotInfo,
  type FeishuMessageItem,
  type FeishuReceiveTarget,
  type FeishuReplyResult
} from './types'

export interface BotInfoSnapshot {
  botOpenId?: string
  botName?: string
  botInfoStatus: BotInfoStatus
  botInfoError?: string
  botInfoLastAttemptAt?: number
  botInfoRetryCount: number
}

export interface BotInfoTrackerOptions {
  fetchBotInfo: () => Promise<FeishuBotInfo>
  onUpdate: (state: BotInfoSnapshot) => void
  log?: (msg: string) => void
  redactValues?: readonly (string | undefined)[]
  initialDelayMs?: number
  maxDelayMs?: number
  jitterRatio?: number
  errorThreshold?: number
  lazyThrottleMs?: number
  now?: () => number
  random?: () => number
}

export interface WsEndpointResult {
  url: string
  config?: {
    ReconnectCount?: number
    ReconnectInterval?: number
    ReconnectNonce?: number
    PingInterval?: number
  }
}

export interface FeishuOpenApiOptions {
  appId: string
  appSecret: string
  domain: string
  fetchImpl?: typeof fetch
  log?: (msg: string) => void
}

interface TenantTokenCache {
  token: string
  expiresAt: number
}

function withDeadline(signal: AbortSignal | undefined, ms = FEISHU_HTTP_TIMEOUT_MS): AbortSignal {
  const timeout = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function redactErrorText(err: unknown, redactValues: readonly (string | undefined)[]): string {
  const raw = err instanceof Error ? err.message : String(err)
  let out = raw
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]')
    .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]')
    .replace(/\b[tu]-[A-Za-z0-9_-]{16,}/g, '[redacted-token]')
  for (const secret of redactValues) {
    if (secret && secret.length >= 4) out = out.split(secret).join('[redacted]')
  }
  return out.trim().slice(0, 240) || 'bot/v3/info failed'
}

export class FeishuOpenApiClient {
  private readonly appId: string
  private readonly appSecret: string
  private readonly domain: string
  private readonly fetchImpl: typeof fetch
  private readonly log: (msg: string) => void
  private tokenCache: TenantTokenCache | null = null
  private tokenInFlight: Promise<string> | null = null

  constructor(options: FeishuOpenApiOptions) {
    this.appId = options.appId
    this.appSecret = options.appSecret
    this.domain = options.domain.replace(/\/+$/, '')
    this.fetchImpl = options.fetchImpl ?? fetch
    this.log = options.log ?? (() => undefined)
  }

  async fetchWsEndpoint(): Promise<WsEndpointResult> {
    const res = await this.fetchImpl(`${this.domain}/callback/ws/endpoint`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', locale: 'zh' },
      body: JSON.stringify({ AppID: this.appId, AppSecret: this.appSecret }),
      signal: withDeadline(undefined)
    })
    const body = (await res.json()) as {
      code?: number
      msg?: string
      data?: { URL?: string; ClientConfig?: WsEndpointResult['config'] }
    }
    if (!res.ok || body.code !== 0 || !body.data?.URL) {
      throw new Error(`Feishu ws/endpoint failed (HTTP ${res.status}, code=${body.code}): ${body.msg ?? 'unknown'}`)
    }
    return { url: body.data.URL, config: body.data.ClientConfig }
  }

  private async fetchTenantAccessToken(): Promise<string> {
    const now = Date.now()
    const res = await this.fetchImpl(`${this.domain}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
      signal: withDeadline(undefined)
    })
    const body = (await res.json()) as {
      code?: number
      msg?: string
      tenant_access_token?: string
      expire?: number
    }
    if (!res.ok || body.code !== 0 || !body.tenant_access_token) {
      throw new Error(
        `Feishu tenant_access_token failed (HTTP ${res.status}, code=${body.code}): ${body.msg ?? 'unknown'}`
      )
    }
    this.tokenCache = {
      token: body.tenant_access_token,
      expiresAt: now + (body.expire ?? 7200) * 1000
    }
    return this.tokenCache.token
  }

  private async getTenantAccessToken(signal: AbortSignal): Promise<string> {
    signal.throwIfAborted()
    const now = Date.now()
    if (this.tokenCache && now < this.tokenCache.expiresAt - 60_000) {
      return this.tokenCache.token
    }
    if (!this.tokenInFlight) {
      const pending = this.fetchTenantAccessToken().finally(() => {
        if (this.tokenInFlight === pending) this.tokenInFlight = null
      })
      this.tokenInFlight = pending
    }
    const inFlight = this.tokenInFlight
    return new Promise<string>((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      inFlight.then(
        (token) => {
          signal.removeEventListener('abort', onAbort)
          resolve(token)
        },
        (err) => {
          signal.removeEventListener('abort', onAbort)
          reject(err)
        }
      )
    })
  }

  private async apiRequest<T>(
    method: string,
    path: string,
    payload?: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<T> {
    const deadline = withDeadline(signal)
    for (let attempt = 0; attempt < 2; attempt++) {
      deadline.throwIfAborted()
      const token = await this.getTenantAccessToken(deadline)
      deadline.throwIfAborted()
      const res = await this.fetchImpl(`${this.domain}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json; charset=utf-8'
        },
        body: payload ? JSON.stringify(payload) : undefined,
        signal: deadline
      })
      const body = (await res.json()) as { code?: number; msg?: string; data?: T } & T
      if (attempt === 0 && (body?.code === 99991663 || body?.code === 99991661)) {
        if (this.tokenCache?.token === token) {
          this.tokenCache = null
        }
        continue
      }
      if (!res.ok || typeof body?.code !== 'number' || body.code !== 0) {
        const err = new Error(
          `Feishu API ${method} ${path} failed (HTTP ${res.status}, code=${body?.code}): ${body?.msg ?? 'unknown'}`
        ) as Error & { feishuCode?: number }
        err.feishuCode = body?.code
        throw err
      }
      return (body.data ?? body) as T
    }
    throw new Error(`Feishu API ${method} ${path} failed after token refresh retry`)
  }

  async fetchBotInfo(): Promise<FeishuBotInfo> {
    const data = await this.apiRequest<{ bot?: { open_id?: string; app_name?: string } }>(
      'GET',
      '/open-apis/bot/v3/info',
      undefined,
      AbortSignal.timeout(BOT_INFO_TIMEOUT_MS)
    )
    return { openId: data.bot?.open_id, appName: data.bot?.app_name }
  }

  async addReaction(messageId: string, emojiType: string): Promise<string | null> {
    try {
      const data = await this.apiRequest<{ reaction_id?: string }>(
        'POST',
        `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
        { reaction_type: { emoji_type: emojiType } }
      )
      return data.reaction_id ?? null
    } catch (err) {
      this.log(`addReaction(${emojiType}) warning: ${err instanceof Error ? err.message : String(err)}`)
      return null
    }
  }

  async deleteReaction(messageId: string, reactionId: string): Promise<void> {
    try {
      await this.apiRequest(
        'DELETE',
        `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(reactionId)}`
      )
    } catch (err) {
      this.log(`deleteReaction warning: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  private async sendReplyInternal(params: {
    messageId: string
    msgType: 'interactive' | 'text'
    content: string
    replyInThread: boolean
    uuid?: string
  }): Promise<FeishuReplyResult> {
    const endpoint = `/open-apis/im/v1/messages/${encodeURIComponent(params.messageId)}/reply`
    const attempt = async (inThread: boolean, uuid?: string): Promise<FeishuReplyResult> => {
      const data = await this.apiRequest<{ message_id?: string; thread_id?: string }>('POST', endpoint, {
        msg_type: params.msgType,
        content: params.content,
        reply_in_thread: inThread,
        ...(uuid ? { uuid } : {})
      })
      if (!data.message_id) throw new Error('Feishu reply returned no message_id')
      return { messageId: data.message_id, threadId: data.thread_id, repliedInThread: inThread }
    }

    if (!params.replyInThread) return attempt(false, params.uuid)

    try {
      return await attempt(true, params.uuid)
    } catch (err) {
      this.log(`reply_in_thread rejected, falling back to quoted reply: ${err instanceof Error ? err.message : String(err)}`)
      return attempt(false, fallbackReplyUuid(params.uuid))
    }
  }

  async replyCard(params: {
    messageId: string
    card: Record<string, unknown>
    replyInThread: boolean
    uuid?: string
  }): Promise<FeishuReplyResult> {
    return this.sendReplyInternal({
      messageId: params.messageId,
      msgType: 'interactive',
      content: JSON.stringify(params.card),
      replyInThread: params.replyInThread,
      uuid: params.uuid
    })
  }

  async patchCard(messageId: string, card: Record<string, unknown>): Promise<void> {
    await this.apiRequest('PATCH', `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, {
      content: JSON.stringify(card)
    })
  }

  async replyText(params: {
    messageId: string
    text: string
    replyInThread: boolean
    uuid?: string
  }): Promise<FeishuReplyResult> {
    return this.sendReplyInternal({
      messageId: params.messageId,
      msgType: 'text',
      content: JSON.stringify({ text: params.text }),
      replyInThread: params.replyInThread,
      uuid: params.uuid
    })
  }

  async sendCard(params: {
    target: FeishuReceiveTarget
    card: Record<string, unknown>
    uuid?: string
  }): Promise<{ messageId: string }> {
    const data = await this.apiRequest<{ message_id?: string }>(
      'POST',
      `/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(params.target.receiveIdType)}`,
      {
        receive_id: params.target.receiveId,
        msg_type: 'interactive',
        content: JSON.stringify(params.card),
        ...(params.uuid ? { uuid: params.uuid } : {})
      }
    )
    if (!data.message_id) throw new Error('Feishu message create returned no message_id')
    return { messageId: data.message_id }
  }

  async getMessage(messageId: string, signal?: AbortSignal): Promise<FeishuMessageItem[]> {
    const data = await this.apiRequest<{ items?: unknown }>(
      'GET',
      `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
      undefined,
      signal
    )
    return parseRawMessageItems(data.items)
  }
}

/** Resilient `bot/v3/info` tracker with exponential backoff + jitter + coalesced lazy refresh. */
export class BotInfoTracker {
  private readonly fetchBotInfo: () => Promise<FeishuBotInfo>
  private readonly onUpdate: (state: BotInfoSnapshot) => void
  private readonly log: (msg: string) => void
  private readonly redactValues: readonly (string | undefined)[]
  private readonly initialDelayMs: number
  private readonly maxDelayMs: number
  private readonly jitterRatio: number
  private readonly errorThreshold: number
  private readonly lazyThrottleMs: number
  private readonly now: () => number
  private readonly random: () => number

  private state: BotInfoSnapshot = { botInfoStatus: 'idle', botInfoRetryCount: 0 }
  private active = false
  private generation = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private inFlight: Promise<FeishuBotInfo> | null = null

  constructor(options: BotInfoTrackerOptions) {
    this.fetchBotInfo = options.fetchBotInfo
    this.onUpdate = options.onUpdate
    this.log = options.log ?? (() => undefined)
    this.redactValues = options.redactValues ?? []
    this.initialDelayMs = options.initialDelayMs ?? 2_000
    this.maxDelayMs = options.maxDelayMs ?? 60_000
    this.jitterRatio = options.jitterRatio ?? 0.25
    this.errorThreshold = options.errorThreshold ?? 5
    this.lazyThrottleMs = options.lazyThrottleMs ?? 5_000
    this.now = options.now ?? Date.now
    this.random = options.random ?? Math.random
  }

  getSnapshot(): BotInfoSnapshot {
    return { ...this.state }
  }

  async start(): Promise<FeishuBotInfo> {
    this.active = true
    this.clearRetryTimer()
    return this.runAttempt()
  }

  stop(): void {
    this.active = false
    this.generation++
    this.clearRetryTimer()
    this.inFlight = null
    if (this.state.botInfoStatus !== 'ok' && this.state.botInfoStatus !== 'idle') {
      this.state = { ...this.state, botInfoStatus: 'idle' }
      this.onUpdate(this.getSnapshot())
    }
  }

  triggerOnConnect(): void {
    if (!this.active) return
    if (this.state.botInfoStatus === 'ok' && this.state.botOpenId) return
    this.clearRetryTimer()
    void this.runAttempt()
  }

  async refresh(options?: { force?: boolean }): Promise<FeishuBotInfo> {
    if (this.state.botInfoStatus === 'ok' && this.state.botOpenId && !options?.force) {
      return { openId: this.state.botOpenId, appName: this.state.botName }
    }
    if (this.inFlight) return this.inFlight
    if (
      !options?.force &&
      this.state.botInfoLastAttemptAt !== undefined &&
      this.now() - this.state.botInfoLastAttemptAt < this.lazyThrottleMs
    ) {
      return { openId: this.state.botOpenId, appName: this.state.botName }
    }
    if (options?.force) this.clearRetryTimer()
    return this.runAttempt()
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }

  private scheduleRetry(attemptGen: number): void {
    if (!this.active || attemptGen !== this.generation) return
    this.clearRetryTimer()
    const exponent = Math.max(0, this.state.botInfoRetryCount - 1)
    const base = Math.min(this.maxDelayMs, this.initialDelayMs * 2 ** exponent)
    const jitter = Math.floor(base * this.jitterRatio * this.random())
    const delay = Math.max(10, base + jitter)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      if (!this.active || attemptGen !== this.generation) return
      void this.runAttempt()
    }, delay)
    const maybeUnref = this.retryTimer as unknown as { unref?: () => void }
    maybeUnref.unref?.()
  }

  private runAttempt(): Promise<FeishuBotInfo> {
    if (this.inFlight) return this.inFlight
    this.clearRetryTimer()
    const attemptGen = this.generation

    let run: Promise<FeishuBotInfo> | null = null
    run = (async (): Promise<FeishuBotInfo> => {
      const attemptAt = this.now()
      try {
        const info = await this.fetchBotInfo()
        if (attemptGen !== this.generation) return { openId: this.state.botOpenId, appName: this.state.botName }
        const openId = info.openId?.trim() || undefined
        const appName = info.appName?.trim() || undefined
        if (!openId) throw new Error('bot/v3/info returned empty open_id')
        this.state = {
          botOpenId: openId,
          botName: appName ?? this.state.botName,
          botInfoStatus: 'ok',
          botInfoError: undefined,
          botInfoLastAttemptAt: attemptAt,
          botInfoRetryCount: 0
        }
        this.onUpdate(this.getSnapshot())
        return { openId, appName: this.state.botName }
      } catch (err) {
        if (attemptGen !== this.generation) return { openId: this.state.botOpenId, appName: this.state.botName }
        const retryCount = this.state.botInfoRetryCount + 1
        const errorMessage = redactErrorText(err, this.redactValues)
        const nextStatus: BotInfoStatus = retryCount >= this.errorThreshold ? 'error' : 'retrying'
        this.state = {
          ...this.state,
          botInfoStatus: nextStatus,
          botInfoError: errorMessage,
          botInfoLastAttemptAt: attemptAt,
          botInfoRetryCount: retryCount
        }
        this.log(`bot/v3/info warning (attempt=${retryCount}, status=${nextStatus}): ${errorMessage}`)
        this.onUpdate(this.getSnapshot())
        this.scheduleRetry(attemptGen)
        return { openId: this.state.botOpenId, appName: this.state.botName }
      } finally {
        if (this.inFlight === run) this.inFlight = null
      }
    })()

    this.inFlight = run
    return run
  }
}
