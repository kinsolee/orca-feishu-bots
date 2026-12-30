// Feishu/Lark OpenAPI REST client (tenant token cache, bot info, IM messages/cards/reactions)
// and BotInfoTracker with exponential backoff + jitter + coalesced lazy refresh.
import { errText, redactSecrets, unrefTimer } from '../core/utils'
import type { BotInfoStatus } from '../types'
import { parseRawMessageItems } from './context'
import {
  ATTACHMENT_DOWNLOAD_TIMEOUT_MS,
  coalesceWithSignal,
  MAX_ATTACHMENT_BYTES,
  type AttachmentRef,
  type CoalescedEntry
} from './attachments'
import { retryOutboundRequest, threadUnsupported } from './outbound-policy'
import {
  BOT_INFO_TIMEOUT_MS,
  FEISHU_HTTP_TIMEOUT_MS,
  fallbackReplyUuid,
  MessageNotStarted,
  type FeishuBotInfo,
  type FeishuMessageItem,
  type FeishuReceiveTarget,
  type FeishuReplyResult
} from './types'

export interface BotInfoSnapshot {
  botOpenId?: string; botName?: string; botInfoStatus: BotInfoStatus
  botInfoError?: string; botInfoLastAttemptAt?: number; botInfoRetryCount: number
}
export interface BotInfoTrackerOptions {
  fetchBotInfo: () => Promise<FeishuBotInfo>; onUpdate: (state: BotInfoSnapshot) => void
  log?: (msg: string) => void; redactValues?: readonly (string | undefined)[]
  initialDelayMs?: number; maxDelayMs?: number; jitterRatio?: number
  errorThreshold?: number; lazyThrottleMs?: number; now?: () => number; random?: () => number
}
export interface WsEndpointResult {
  url: string
  config?: { ReconnectCount?: number; ReconnectInterval?: number; ReconnectNonce?: number; PingInterval?: number }
}
export interface FeishuOpenApiOptions {
  appId: string; appSecret: string; domain: string; fetchImpl?: typeof fetch; log?: (msg: string) => void; sleep?: (ms: number) => Promise<void>
  memberNameCacheTtlMs?: number; memberNameCacheMaxEntries?: number; now?: () => number
}

const DEFAULT_MEMBER_NAME_TTL_MS = 5 * 60_000
const DEFAULT_MEMBER_NAME_MAX_ENTRIES = 1_000

const withDeadline = (signal: AbortSignal | undefined, ms = FEISHU_HTTP_TIMEOUT_MS): AbortSignal => {
  const timeout = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

const redactErrorText = (err: unknown, redactValues: readonly (string | undefined)[]): string =>
  redactSecrets(
    errText(err)
      .replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]')
      .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]')
      .replace(/\b[tu]-[A-Za-z0-9_-]{16,}/g, '[redacted-token]'),
    redactValues
  ).trim().slice(0, 240) || 'bot/v3/info failed'

export class FeishuOpenApiClient {
  private readonly appId: string
  private readonly appSecret: string
  private readonly domain: string
  private readonly fetchImpl: typeof fetch
  protected readonly log: (msg: string) => void
  private readonly sleep?: (ms: number) => Promise<void>
  private tokenCache: { token: string; expiresAt: number } | null = null
  private tokenInFlight: Promise<string> | null = null
  private readonly memberNameCacheTtlMs: number
  private readonly memberNameCacheMaxEntries: number
  private readonly now: () => number
  private readonly memberNameCache = new Map<string, { name: string; expiresAt: number }>()
  private readonly memberNameInFlight = new Map<string, CoalescedEntry<string | undefined>>()
  private readonly messageInFlight = new Map<string, CoalescedEntry<FeishuMessageItem[]>>()

  constructor(opts: FeishuOpenApiOptions) {
    this.appId = opts.appId; this.appSecret = opts.appSecret
    this.domain = opts.domain.replace(/\/+$/, '')
    this.fetchImpl = opts.fetchImpl ?? fetch; this.log = opts.log ?? (() => undefined)
    this.sleep = opts.sleep
    this.memberNameCacheTtlMs = opts.memberNameCacheTtlMs ?? DEFAULT_MEMBER_NAME_TTL_MS
    this.memberNameCacheMaxEntries = opts.memberNameCacheMaxEntries ?? DEFAULT_MEMBER_NAME_MAX_ENTRIES
    this.now = opts.now ?? Date.now
  }

  async fetchWsEndpoint(): Promise<WsEndpointResult> {
    const res = await this.fetchImpl(`${this.domain}/callback/ws/endpoint`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', locale: 'zh' },
      body: JSON.stringify({ AppID: this.appId, AppSecret: this.appSecret }), signal: withDeadline(undefined)
    })
    const body = (await res.json()) as { code?: number; msg?: string; data?: { URL?: string; ClientConfig?: WsEndpointResult['config'] } }
    if (!res.ok || body.code !== 0 || !body.data?.URL) {
      throw new Error(`Feishu ws/endpoint failed (HTTP ${res.status}, code=${body.code}): ${body.msg ?? 'unknown'}`)
    }
    return { url: body.data.URL, config: body.data.ClientConfig }
  }

  private async fetchTenantAccessToken(): Promise<string> {
    const now = Date.now()
    const res = await this.fetchImpl(`${this.domain}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }), signal: withDeadline(undefined)
    })
    const body = (await res.json()) as { code?: number; msg?: string; tenant_access_token?: string; expire?: number }
    if (!res.ok || body.code !== 0 || !body.tenant_access_token) {
      throw new Error(`Feishu tenant_access_token failed (HTTP ${res.status}, code=${body.code}): ${body.msg ?? 'unknown'}`)
    }
    this.tokenCache = { token: body.tenant_access_token, expiresAt: now + (body.expire ?? 7200) * 1000 }
    return this.tokenCache.token
  }

  private async getTenantAccessToken(signal: AbortSignal): Promise<string> {
    signal.throwIfAborted()
    if (this.tokenCache && Date.now() < this.tokenCache.expiresAt - 60_000) return this.tokenCache.token
    if (!this.tokenInFlight) {
      const pending = this.fetchTenantAccessToken().finally(() => { if (this.tokenInFlight === pending) this.tokenInFlight = null })
      this.tokenInFlight = pending
    }
    const inFlight = this.tokenInFlight
    return new Promise<string>((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      if (signal.aborted) return onAbort()
      signal.addEventListener('abort', onAbort, { once: true })
      inFlight.then(
        (token) => { signal.removeEventListener('abort', onAbort); resolve(token) },
        (err) => { signal.removeEventListener('abort', onAbort); reject(err) }
      )
    })
  }

  private async apiRequest<T>(method: string, path: string, payload?: Record<string, unknown> | FormData, signal?: AbortSignal, check?: () => void, mode?: 'active'): Promise<T> {
    const deadline = withDeadline(signal)
    for (let attempt = 0; attempt < 2; attempt++) {
      let token: string
      try {
        deadline.throwIfAborted()
        token = await this.getTenantAccessToken(deadline)
        deadline.throwIfAborted()
      } catch (error) {
        if (mode === 'active') throw new MessageNotStarted()
        throw error
      }
      check?.()
      const res = await this.fetchImpl(`${this.domain}${path}`, {
        method, headers: { Authorization: `Bearer ${token}`, ...(payload instanceof FormData ? {} : { 'Content-Type': 'application/json; charset=utf-8' }) },
        body: payload instanceof FormData ? payload : payload ? JSON.stringify(payload) : undefined, signal: deadline
      })
      const body = (await res.json()) as { code?: number; msg?: string; data?: T } & T
      if (attempt === 0 && (mode !== 'active' || (res.status < 500 && res.status !== 408)) && (body?.code === 99991663 || body?.code === 99991661)) {
        if (this.tokenCache?.token === token) this.tokenCache = null
        continue
      }
      if (!res.ok || typeof body?.code !== 'number' || body.code !== 0) {
        const err = new Error(`Feishu API ${method} ${path} failed (HTTP ${res.status}, code=${body?.code}): ${body?.msg ?? 'unknown'}`) as Error & { feishuCode?: number; feishuStatus?: number }
        err.feishuCode = body?.code
        err.feishuStatus = res.status
        throw err
      }
      return (body.data ?? body) as T
    }
    throw new Error(`Feishu API ${method} ${path} failed after token refresh retry`)
  }

  async fetchBotInfo(): Promise<FeishuBotInfo> {
    const data = await this.apiRequest<{ bot?: { open_id?: string; app_name?: string } }>('GET', '/open-apis/bot/v3/info', undefined, AbortSignal.timeout(BOT_INFO_TIMEOUT_MS))
    return { openId: data.bot?.open_id, appName: data.bot?.app_name }
  }

  async addReaction(messageId: string, emojiType: string): Promise<string | null> {
    try {
      const data = await this.apiRequest<{ reaction_id?: string }>('POST', `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`, { reaction_type: { emoji_type: emojiType } })
      return data.reaction_id ?? null
    } catch (err) { this.log(`addReaction(${emojiType}) warning: ${errText(err)}`); return null }
  }

  async deleteReaction(messageId: string, reactionId: string): Promise<void> {
    try { await this.apiRequest('DELETE', `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(reactionId)}`) }
    catch (err) { this.log(`deleteReaction warning: ${errText(err)}`) }
  }

  private async sendReplyInternal(p: { messageId: string; msgType: 'interactive' | 'text'; content: string; replyInThread: boolean; strictThread?: boolean; uuid?: string }): Promise<FeishuReplyResult> {
    const endpoint = `/open-apis/im/v1/messages/${encodeURIComponent(p.messageId)}/reply`
    const attempt = async (inThread: boolean, uuid?: string): Promise<FeishuReplyResult> => {
      const data = await this.apiRequest<{ message_id?: string; thread_id?: string }>('POST', endpoint, {
        msg_type: p.msgType, content: p.content, reply_in_thread: inThread, ...(uuid ? { uuid } : {})
      })
      if (!data.message_id) throw new Error('Feishu reply returned no message_id')
      return { messageId: data.message_id, threadId: data.thread_id, repliedInThread: inThread }
    }
    if (!p.replyInThread) return attempt(false, p.uuid)
    try { return await attempt(true, p.uuid) }
    catch (err) {
      if (p.strictThread && !threadUnsupported(err)) throw err
      this.log(`reply_in_thread rejected, falling back to quoted reply: ${errText(err)}`)
      return attempt(false, fallbackReplyUuid(p.uuid))
    }
  }

  replyCard = (p: { messageId: string; card: Record<string, unknown>; replyInThread: boolean; strictThread?: boolean; uuid?: string }) =>
    this.sendReplyInternal({ messageId: p.messageId, msgType: 'interactive', content: JSON.stringify(p.card), replyInThread: p.replyInThread, strictThread: p.strictThread, uuid: p.uuid })

  async patchCard(messageId: string, card: Record<string, unknown>, check?: () => void, mode?: 'active'): Promise<void> {
    await this.apiRequest('PATCH', `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, { content: JSON.stringify(card) }, undefined, check, mode)
  }

  replyText = (p: { messageId: string; text: string; replyInThread: boolean; strictThread?: boolean; uuid?: string }) =>
    this.sendReplyInternal({ messageId: p.messageId, msgType: 'text', content: JSON.stringify({ text: p.text }), replyInThread: p.replyInThread, strictThread: p.strictThread, uuid: p.uuid })

  async sendCard(p: { target: FeishuReceiveTarget; card: Record<string, unknown>; uuid?: string }, check?: () => void): Promise<{ messageId: string }> {
    const data = await this.apiRequest<{ message_id?: string }>(
      'POST', `/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(p.target.receiveIdType)}`,
      { receive_id: p.target.receiveId, msg_type: 'interactive', content: JSON.stringify(p.card), ...(p.uuid ? { uuid: p.uuid } : {}) }, undefined, check
    )
    if (!data.message_id) throw new Error('Feishu message create returned no message_id')
    return { messageId: data.message_id }
  }

  async getMessage(messageId: string, signal?: AbortSignal, cardContent?: 'user_card_content'): Promise<FeishuMessageItem[]> {
    signal?.throwIfAborted()
    const path = `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}` +
      (cardContent ? '?card_msg_content_type=' + cardContent : '')
    return coalesceWithSignal(this.messageInFlight, path, signal, async (upstreamSignal) => {
      const data = await this.apiRequest<{ items?: unknown }>(
        'GET', path, undefined, upstreamSignal
      )
      return parseRawMessageItems(data.items)
    })
  }

  async getGroupName(chatId: string, signal: AbortSignal): Promise<string> {
    const data = await this.apiRequest<{ name?: string; chat_mode?: string }>(
      'GET', `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`, undefined, signal)
    if (!data.name || (data.chat_mode !== 'group' && data.chat_mode !== 'topic')) throw new Error('Group unavailable')
    return data.name
  }

  async recentMessages(containerId: string, thread: boolean, limit: number, signal: AbortSignal, order?: 'asc', cardContent?: 'user_card_content'): Promise<FeishuMessageItem[]> {
    const query = new URLSearchParams({ container_id_type: thread ? 'thread' : 'chat', container_id: containerId,
      sort_type: order === 'asc' ? 'ByCreateTimeAsc' : 'ByCreateTimeDesc', page_size: String(limit) })
    if (cardContent) query.set('card_msg_content_type', cardContent)
    const data = await this.apiRequest<{ items?: unknown }>('GET', `/open-apis/im/v1/messages?${query}`, undefined, signal)
    if (!Array.isArray(data.items)) throw new Error('Missing history')
    const items = parseRawMessageItems(data.items)
    if (items.length !== data.items.length) throw new Error('Incomplete history')
    return items.slice(0, limit)
  }

  async listAttachmentMessages(params: { containerId: string; thread: boolean; after: number; before: number }, signal?: AbortSignal): Promise<{ items: FeishuMessageItem[]; incomplete: boolean }> {
    const items: FeishuMessageItem[] = [], seenTokens = new Set<string>()
    let pageToken: string | undefined
    for (let page = 0; page < 20; page++) {
      const query = new URLSearchParams({ container_id_type: params.thread ? 'thread' : 'chat', container_id: params.containerId,
        page_size: '50', sort_type: 'ByCreateTimeAsc' })
      if (!params.thread) {
        query.set('start_time', String(Math.floor(params.after / 1000)))
        query.set('end_time', String(Math.ceil(params.before / 1000)))
      }
      if (pageToken) query.set('page_token', pageToken)
      const data = await this.apiRequest<{ items?: unknown; has_more?: boolean; page_token?: string }>('GET', `/open-apis/im/v1/messages?${query}`, undefined, signal)
      if (!Array.isArray(data.items) || typeof data.has_more !== 'boolean') return { items, incomplete: true }
      items.push(...parseRawMessageItems(data.items))
      if (!data.has_more) return { items, incomplete: false }
      if (!data.page_token || seenTokens.has(data.page_token)) return { items, incomplete: true }
      seenTokens.add(data.page_token)
      pageToken = data.page_token
    }
    return { items, incomplete: true }
  }

  async downloadAttachment(ref: AttachmentRef, signal?: AbortSignal): Promise<Uint8Array> {
    if (ref.size !== undefined && ref.size > MAX_ATTACHMENT_BYTES) throw new Error('附件超过 100MB 上限')
    const deadline = withDeadline(signal, ATTACHMENT_DOWNLOAD_TIMEOUT_MS)
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.getTenantAccessToken(deadline)
      const response = await this.fetchImpl(`${this.domain}/open-apis/im/v1/messages/${encodeURIComponent(ref.messageId)}/resources/${encodeURIComponent(ref.key)}?type=${ref.resourceType}`, {
        method: 'GET', headers: { Authorization: `Bearer ${token}` }, signal: deadline, redirect: 'error'
      })
      const limit = response.ok ? MAX_ATTACHMENT_BYTES : 64 * 1024
      if (Number(response.headers.get('content-length')) > limit) {
        await response.body?.cancel()
        throw new Error('附件超过 100MB 上限')
      }
      if (!response.body) throw new Error('附件下载无内容')
      const reader = response.body.getReader(), chunks: Uint8Array[] = []
      let size = 0
      try {
        while (true) {
          deadline.throwIfAborted()
          const next = await reader.read()
          if (next.done) break
          size += next.value.byteLength
          if (size > limit) throw new Error('附件响应超过大小上限')
          chunks.push(next.value)
        }
      } finally { await reader.cancel().catch(() => undefined); reader.releaseLock() }
      const bytes = new Uint8Array(size)
      let offset = 0
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
      let errorCode: number | undefined
      if (response.headers.get('content-type')?.includes('application/json') && !response.headers.has('content-disposition') && size <= 64 * 1024) {
        try {
          const body = JSON.parse(new TextDecoder().decode(bytes)) as { code?: number; msg?: string }
          if (body && typeof body.code === 'number' && (typeof body.msg === 'string' || body.code === 99991663 || body.code === 99991661)) errorCode = body.code || undefined
        } catch {}
      }
      if (attempt === 0 && (errorCode === 99991663 || errorCode === 99991661)) {
        if (this.tokenCache?.token === token) this.tokenCache = null
        continue
      }
      if (!response.ok || errorCode !== undefined) {
        const error = new Error(`附件下载失败 (HTTP ${response.status}, code=${errorCode ?? 'unknown'})`) as Error & { feishuCode?: number; feishuStatus?: number }
        error.feishuCode = errorCode
        error.feishuStatus = response.status
        throw error
      }
      if (!bytes.byteLength) throw new Error('附件下载无内容')
      return bytes
    }
    throw new Error('附件下载 token 刷新后仍失败')
  }

  private getCachedMemberName(key: string): string | undefined {
    const entry = this.memberNameCache.get(key)
    if (!entry) return undefined
    if (entry.expiresAt <= this.now()) {
      this.memberNameCache.delete(key)
      return undefined
    }
    this.memberNameCache.delete(key)
    this.memberNameCache.set(key, entry)
    return entry.name
  }

  private setCachedMemberName(key: string, name: string): void {
    if (this.memberNameCacheMaxEntries <= 0 || this.memberNameCacheTtlMs <= 0) return
    if (this.memberNameCache.has(key)) this.memberNameCache.delete(key)
    else {
      while (this.memberNameCache.size >= this.memberNameCacheMaxEntries) {
        const oldest = this.memberNameCache.keys().next().value
        if (oldest === undefined) break
        this.memberNameCache.delete(oldest)
      }
    }
    this.memberNameCache.set(key, { name, expiresAt: this.now() + this.memberNameCacheTtlMs })
  }

  async getChatMemberName(chatId: string, openId: string, signal?: AbortSignal): Promise<string | undefined> {
    signal?.throwIfAborted()
    const key = `${chatId}\0${openId}`
    const cached = this.getCachedMemberName(key)
    if (cached !== undefined) return cached
    return coalesceWithSignal(this.memberNameInFlight, key, signal, async (upstreamSignal) => {
      const recheck = this.getCachedMemberName(key)
      if (recheck !== undefined) return recheck
      let pageToken: string | undefined
      for (let page = 0; page < 3; page++) {
        const query = new URLSearchParams({ member_id_type: 'open_id', page_size: '100' })
        if (pageToken) query.set('page_token', pageToken)
        const data = await this.apiRequest<{ items?: Array<{ member_id?: string; name?: string }>; has_more?: boolean; page_token?: string }>(
          'GET', `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members?${query}`, undefined, upstreamSignal
        )
        const member = data.items?.find((entry) => entry.member_id === openId)
        const trimmed = typeof member?.name === 'string' ? member.name.trim() : ''
        if (trimmed) {
          this.setCachedMemberName(key, trimmed)
          return trimmed
        }
        if (!data.has_more || !data.page_token || data.page_token === pageToken) return undefined
        pageToken = data.page_token
      }
      return undefined
    })
  }

  async sendMessage(p: { target: FeishuReceiveTarget; msgType: string; content: string; uuid: string }, check?: () => void, mode?: 'active'): Promise<FeishuReplyResult> {
    const data = await retryOutboundRequest(() => this.apiRequest<{ message_id?: string }>('POST', `/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(p.target.receiveIdType)}`, {
      receive_id: p.target.receiveId, msg_type: p.msgType, content: p.content, uuid: p.uuid
    }, undefined, check, mode), this.sleep)
    if (!data.message_id) throw new Error('Feishu message create returned no message_id')
    return { messageId: data.message_id, repliedInThread: false }
  }

  async replyMessage(p: { messageId: string; msgType: string; content: string; replyInThread: boolean; uuid: string }, check?: () => void, mode?: 'active'): Promise<FeishuReplyResult> {
    const data = await retryOutboundRequest(() => this.apiRequest<{ message_id?: string; thread_id?: string }>('POST', `/open-apis/im/v1/messages/${encodeURIComponent(p.messageId)}/reply`, {
      msg_type: p.msgType, content: p.content, reply_in_thread: p.replyInThread, uuid: p.uuid
    }, undefined, check, mode), this.sleep)
    if (!data.message_id) throw new Error('Feishu reply returned no message_id')
    return { messageId: data.message_id, threadId: data.thread_id, repliedInThread: p.replyInThread }
  }

  async uploadMessageFile(p: { name: string; bytes: Uint8Array; image: boolean }, check?: () => void, mode?: 'active'): Promise<string> {
    const form = new FormData()
    if (p.image) form.set('image_type', 'message')
    else {
      const extension = p.name.split('.').pop()?.toLowerCase() ?? ''
      const types: Record<string, string> = { pdf: 'pdf', doc: 'doc', docx: 'doc', xls: 'xls', xlsx: 'xls', ppt: 'ppt', pptx: 'ppt', mp4: 'mp4', opus: 'opus' }
      form.set('file_type', types[extension] ?? 'stream')
      form.set('file_name', p.name)
    }
    form.set(p.image ? 'image' : 'file', new Blob([new Uint8Array(p.bytes)]), p.name)
    const data = await this.apiRequest<{ file_key?: string; image_key?: string }>('POST', `/open-apis/im/v1/${p.image ? 'images' : 'files'}`, form, undefined, check, mode)
    const key = p.image ? data.image_key : data.file_key
    if (!key) throw new Error('Feishu upload returned no resource key')
    return key
  }
}

/** Resilient `bot/v3/info` tracker with exponential backoff + jitter + coalesced lazy refresh. */
export class BotInfoTracker {
  private readonly opts: Required<Omit<BotInfoTrackerOptions, 'redactValues'>> & { redactValues: readonly (string | undefined)[] }
  private state: BotInfoSnapshot = { botInfoStatus: 'idle', botInfoRetryCount: 0 }
  private active = false
  private generation = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private inFlight: Promise<FeishuBotInfo> | null = null

  constructor(o: BotInfoTrackerOptions) {
    this.opts = {
      fetchBotInfo: o.fetchBotInfo, onUpdate: o.onUpdate, log: o.log ?? (() => undefined),
      redactValues: o.redactValues ?? [], initialDelayMs: o.initialDelayMs ?? 2_000, maxDelayMs: o.maxDelayMs ?? 60_000,
      jitterRatio: o.jitterRatio ?? 0.25, errorThreshold: o.errorThreshold ?? 5, lazyThrottleMs: o.lazyThrottleMs ?? 5_000,
      now: o.now ?? Date.now, random: o.random ?? Math.random
    }
  }

  getSnapshot = (): BotInfoSnapshot => ({ ...this.state })

  start(): Promise<FeishuBotInfo> { this.active = true; this.clearRetryTimer(); return this.runAttempt() }

  stop(): void {
    this.active = false; this.generation++; this.clearRetryTimer(); this.inFlight = null
    if (this.state.botInfoStatus !== 'ok' && this.state.botInfoStatus !== 'idle') {
      this.state = { ...this.state, botInfoStatus: 'idle' }
      this.opts.onUpdate(this.getSnapshot())
    }
  }

  triggerOnConnect(): void {
    if (!this.active || (this.state.botInfoStatus === 'ok' && this.state.botOpenId)) return
    this.clearRetryTimer()
    void this.runAttempt()
  }

  refresh(options?: { force?: boolean }): Promise<FeishuBotInfo> {
    const cur = { openId: this.state.botOpenId, appName: this.state.botName }
    if (this.state.botInfoStatus === 'ok' && this.state.botOpenId && !options?.force) return Promise.resolve(cur)
    if (this.inFlight) return this.inFlight
    if (!options?.force && this.state.botInfoLastAttemptAt !== undefined && this.opts.now() - this.state.botInfoLastAttemptAt < this.opts.lazyThrottleMs) {
      return Promise.resolve(cur)
    }
    if (options?.force) this.clearRetryTimer()
    return this.runAttempt()
  }

  private clearRetryTimer(): void { if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null } }

  private scheduleRetry(attemptGen: number): void {
    if (!this.active || attemptGen !== this.generation) return
    this.clearRetryTimer()
    const base = Math.min(this.opts.maxDelayMs, this.opts.initialDelayMs * 2 ** Math.max(0, this.state.botInfoRetryCount - 1))
    const delay = Math.max(10, base + Math.floor(base * this.opts.jitterRatio * this.opts.random()))
    this.retryTimer = unrefTimer(setTimeout(() => {
      this.retryTimer = null
      if (this.active && attemptGen === this.generation) void this.runAttempt()
    }, delay))
  }

  private runAttempt(): Promise<FeishuBotInfo> {
    if (this.inFlight) return this.inFlight
    this.clearRetryTimer()
    const attemptGen = this.generation
    let run: Promise<FeishuBotInfo> | null = null
    run = (async () => {
      const attemptAt = this.opts.now()
      try {
        const info = await this.opts.fetchBotInfo()
        if (attemptGen !== this.generation) return { openId: this.state.botOpenId, appName: this.state.botName }
        const openId = info.openId?.trim() || undefined, appName = info.appName?.trim() || undefined
        if (!openId) throw new Error('bot/v3/info returned empty open_id')
        this.state = { botOpenId: openId, botName: appName ?? this.state.botName, botInfoStatus: 'ok', botInfoError: undefined, botInfoLastAttemptAt: attemptAt, botInfoRetryCount: 0 }
        this.opts.onUpdate(this.getSnapshot())
        return { openId, appName: this.state.botName }
      } catch (err) {
        if (attemptGen !== this.generation) return { openId: this.state.botOpenId, appName: this.state.botName }
        const retryCount = this.state.botInfoRetryCount + 1
        const errorMessage = redactErrorText(err, this.opts.redactValues)
        const nextStatus: BotInfoStatus = retryCount >= this.opts.errorThreshold ? 'error' : 'retrying'
        this.state = { ...this.state, botInfoStatus: nextStatus, botInfoError: errorMessage, botInfoLastAttemptAt: attemptAt, botInfoRetryCount: retryCount }
        this.opts.log(`bot/v3/info warning (attempt=${retryCount}, status=${nextStatus}): ${errorMessage}`)
        this.opts.onUpdate(this.getSnapshot())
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
