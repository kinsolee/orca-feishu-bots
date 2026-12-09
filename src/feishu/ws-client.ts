// Zero-dependency Feishu persistent WebSocket client (`pbbp2.Frame`), heartbeat,
// exponential backoff + jitter reconnect, composing FeishuOpenApiClient + BotInfoTracker.
import type { BotConnectionSnapshot } from '../types'
import { describeMessageContent } from './context'
import {
  BotInfoTracker,
  FeishuOpenApiClient,
  type BotInfoSnapshot,
  type BotInfoTrackerOptions
} from './openapi'
import {
  FRAME_METHOD_CONTROL,
  FRAME_METHOD_DATA,
  FrameFragmentAssembler,
  getFrameHeader,
  marshalPbbp2Frame,
  unmarshalPbbp2Frame,
  type Pbbp2Frame
} from './pbbp2'
import type {
  FeishuBotInfo,
  FeishuClient,
  FeishuIncomingMessage,
  FeishuMention,
  FeishuMessageHandler,
  FeishuMessageItem,
  FeishuReceiveTarget,
  FeishuReplyResult,
  FeishuStatusHandler
} from './types'

export interface FeishuWsClientOptions {
  appId: string
  appSecret: string
  domain: string
  log?: (msg: string) => void
  fetchImpl?: typeof fetch
  minBackoffMs?: number
  maxBackoffMs?: number
  jitterMaxMs?: number
  random?: () => number
  botInfoTrackerOptions?: Partial<
    Pick<
      BotInfoTrackerOptions,
      'initialDelayMs' | 'maxDelayMs' | 'jitterRatio' | 'errorThreshold' | 'lazyThrottleMs' | 'now' | 'random'
    >
  >
}

interface FeishuEventEnvelope {
  schema?: string
  header?: {
    event_id?: string
    event_type?: string
    create_time?: string
    tenant_key?: string
    app_id?: string
  }
  event?: {
    sender?: {
      sender_id?: { open_id?: string; union_id?: string; user_id?: string }
      sender_type?: string
    }
    message?: {
      message_id?: string
      root_id?: string
      parent_id?: string
      thread_id?: string
      create_time?: string
      chat_id?: string
      chat_type?: string
      message_type?: string
      content?: string
      mentions?: Array<{ key?: string; id?: { open_id?: string }; name?: string }>
    }
  }
}

const DEFAULT_PING_INTERVAL_MS = 120_000
const DEFAULT_MIN_BACKOFF_MS = 2_000
const DEFAULT_MAX_BACKOFF_MS = 60_000
const DEFAULT_JITTER_MAX_MS = 1_000

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

export function parseFeishuReceiveEvent(rawPayload: Uint8Array | string): FeishuIncomingMessage | null {
  const jsonText = typeof rawPayload === 'string' ? rawPayload : textDecoder.decode(rawPayload)
  let envelope: FeishuEventEnvelope
  try {
    envelope = JSON.parse(jsonText) as FeishuEventEnvelope
  } catch {
    return null
  }
  if (envelope.header?.event_type !== 'im.message.receive_v1') return null
  const msg = envelope.event?.message
  const sender = envelope.event?.sender
  if (!msg?.message_id || !msg.chat_id) return null

  const chatType = msg.chat_type === 'p2p' ? 'p2p' : 'group'
  const rawContent = msg.content ?? ''
  const messageType = msg.message_type ?? 'text'
  const mentions: FeishuMention[] = (msg.mentions ?? []).map((m) => ({
    key: m.key ?? '',
    openId: m.id?.open_id,
    name: m.name
  }))
  const parsedTime = Number(msg.create_time ?? envelope.header?.create_time ?? Date.now())
  return {
    eventId: envelope.header?.event_id,
    messageId: msg.message_id,
    chatId: msg.chat_id,
    chatType,
    rootId: msg.root_id || undefined,
    parentId: msg.parent_id || undefined,
    threadId: msg.thread_id || undefined,
    senderOpenId: sender?.sender_id?.open_id ?? '',
    senderUnionId: sender?.sender_id?.union_id || undefined,
    senderType: sender?.sender_type ?? 'user',
    messageType,
    rawContent,
    text: describeMessageContent(messageType, rawContent),
    mentions,
    createTimeMs: Number.isFinite(parsedTime) ? parsedTime : Date.now()
  }
}

export class FeishuWsClient implements FeishuClient {
  private readonly api: FeishuOpenApiClient
  private readonly botInfoTracker: BotInfoTracker
  private readonly log: (msg: string) => void
  private readonly minBackoffMs: number
  private readonly maxBackoffMs: number
  private readonly jitterMaxMs: number
  private readonly random: () => number

  private status: BotConnectionSnapshot
  private onMessage?: FeishuMessageHandler
  private onStatus?: FeishuStatusHandler
  private running = false
  private ws: WebSocket | null = null
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private pingIntervalMs = DEFAULT_PING_INTERVAL_MS
  private backoffMs: number
  private readonly assembler = new FrameFragmentAssembler()

  constructor(options: FeishuWsClientOptions) {
    const rawLog = options.log ?? (() => undefined)
    this.log = (msg) => rawLog(`[${options.appId}] ${msg}`)
    this.minBackoffMs = options.minBackoffMs ?? DEFAULT_MIN_BACKOFF_MS
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS
    this.jitterMaxMs = options.jitterMaxMs ?? DEFAULT_JITTER_MAX_MS
    this.random = options.random ?? Math.random
    this.backoffMs = this.minBackoffMs

    this.api = new FeishuOpenApiClient({
      appId: options.appId,
      appSecret: options.appSecret,
      domain: options.domain,
      fetchImpl: options.fetchImpl,
      log: this.log
    })

    this.botInfoTracker = new BotInfoTracker({
      fetchBotInfo: () => this.api.fetchBotInfo(),
      onUpdate: (info) => this.applyBotInfoSnapshot(info),
      log: this.log,
      redactValues: [options.appSecret],
      ...options.botInfoTrackerOptions
    })

    this.status = {
      state: 'offline',
      since: Date.now(),
      botInfoStatus: 'idle',
      botInfoRetryCount: 0
    }
  }

  getStatus(): BotConnectionSnapshot {
    return { ...this.status }
  }

  async refreshBotInfo(options?: { force?: boolean }): Promise<FeishuBotInfo> {
    return this.botInfoTracker.refresh(options)
  }

  private applyBotInfoSnapshot(info: BotInfoSnapshot): void {
    this.setStatus({
      botOpenId: info.botOpenId,
      botName: info.botName,
      botInfoStatus: info.botInfoStatus,
      botInfoError: info.botInfoError,
      botInfoLastAttemptAt: info.botInfoLastAttemptAt,
      botInfoRetryCount: info.botInfoRetryCount
    })
  }

  private setStatus(next: Partial<BotConnectionSnapshot>): void {
    const bot = this.botInfoTracker.getSnapshot()
    this.status = {
      ...this.status,
      ...next,
      botOpenId: next.botOpenId ?? bot.botOpenId ?? this.status.botOpenId,
      botName: next.botName ?? bot.botName ?? this.status.botName,
      botInfoStatus: next.botInfoStatus ?? bot.botInfoStatus,
      botInfoError: 'botInfoError' in next ? next.botInfoError : bot.botInfoError,
      botInfoLastAttemptAt: next.botInfoLastAttemptAt ?? bot.botInfoLastAttemptAt,
      botInfoRetryCount: next.botInfoRetryCount ?? bot.botInfoRetryCount
    }
    this.onStatus?.(this.getStatus())
  }

  async start(onMessage: FeishuMessageHandler, onStatus?: FeishuStatusHandler): Promise<void> {
    this.onMessage = onMessage
    this.onStatus = onStatus
    if (this.running) return
    this.running = true
    this.backoffMs = this.minBackoffMs
    this.setStatus({ state: 'connecting', since: Date.now(), error: undefined })

    void this.botInfoTracker.start().catch(() => undefined)
    if (!this.running) return

    await this.connectOnce()
  }

  async stop(): Promise<void> {
    this.running = false
    this.botInfoTracker.stop()
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    if (this.ws) {
      try {
        this.ws.close(1000, 'shutdown')
      } catch {
        // Ignore close errors during shutdown.
      }
      this.ws = null
    }
    this.setStatus({ state: 'offline', since: Date.now(), error: undefined })
  }

  private async connectOnce(): Promise<void> {
    if (!this.running) return
    try {
      const { url, config } = await this.api.fetchWsEndpoint()
      if (!this.running) return
      if (config?.PingInterval && config.PingInterval > 0) {
        this.pingIntervalMs = config.PingInterval * 1000
      }
      const parsed = new URL(url)
      const serviceId = Number(parsed.searchParams.get('service_id') ?? '0') || 0

      if (typeof WebSocket !== 'function') {
        throw new Error('Global WebSocket is unavailable in this runtime')
      }

      const ws = new WebSocket(url)
      ws.binaryType = 'arraybuffer'
      this.ws = ws

      ws.addEventListener('open', () => {
        if (!this.running || this.ws !== ws) return
        this.backoffMs = this.minBackoffMs
        this.setStatus({ state: 'connected', since: Date.now(), error: undefined })
        this.log('feishu ws connected')
        this.botInfoTracker.triggerOnConnect()
        this.startPingLoop(ws, serviceId)
      })

      ws.addEventListener('message', (event) => {
        if (!this.running || this.ws !== ws) return
        void this.handleWsMessage(ws, event.data)
      })

      ws.addEventListener('close', () => {
        if (this.ws === ws) this.ws = null
        if (this.pingTimer) {
          clearInterval(this.pingTimer)
          this.pingTimer = null
        }
        if (this.running) {
          this.scheduleReconnect('WebSocket connection closed')
        }
      })

      ws.addEventListener('error', () => {
        if (this.running) {
          this.setStatus({ state: 'error', since: Date.now(), error: 'WebSocket transport error' })
        }
      })
    } catch (err) {
      this.scheduleReconnect(err instanceof Error ? err.message : String(err))
    }
  }

  private scheduleReconnect(reason: string): void {
    if (!this.running) return
    this.setStatus({ state: 'error', since: Date.now(), error: reason })
    this.log(`feishu ws reconnecting in ${this.backoffMs}ms: ${reason}`)
    const jitter = Math.floor(this.random() * this.jitterMaxMs)
    const delay = this.backoffMs + jitter
    this.backoffMs = Math.min(this.backoffMs * 2, this.maxBackoffMs)
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.setStatus({ state: 'connecting', since: Date.now() })
      void this.connectOnce()
    }, delay)
    const maybeUnref = this.reconnectTimer as unknown as { unref?: () => void }
    maybeUnref.unref?.()
  }

  private startPingLoop(ws: WebSocket, serviceId: number): void {
    if (this.pingTimer) clearInterval(this.pingTimer)
    const sendPing = (): void => {
      if (ws.readyState !== WebSocket.OPEN) return
      ws.send(
        marshalPbbp2Frame({
          seqId: 0n,
          logId: 0n,
          service: serviceId,
          method: FRAME_METHOD_CONTROL,
          headers: [{ key: 'type', value: 'ping' }],
          payloadEncoding: '',
          payloadType: '',
          logIdNew: ''
        })
      )
      this.assembler.sweep(Date.now())
    }
    sendPing()
    this.pingTimer = setInterval(sendPing, this.pingIntervalMs)
    const maybeUnref = this.pingTimer as unknown as { unref?: () => void }
    maybeUnref.unref?.()
  }

  private async handleWsMessage(ws: WebSocket, data: unknown): Promise<void> {
    let bytes: Uint8Array
    if (data instanceof ArrayBuffer) bytes = new Uint8Array(data)
    else if (data instanceof Uint8Array) bytes = data
    else return

    const frame = unmarshalPbbp2Frame(bytes)
    if (!frame) return

    if (frame.method === FRAME_METHOD_CONTROL) {
      if (getFrameHeader(frame, 'type') === 'pong' && frame.payload && frame.payload.length > 0) {
        try {
          const cfg = JSON.parse(textDecoder.decode(frame.payload)) as { PingInterval?: number }
          if (cfg.PingInterval && cfg.PingInterval > 0) {
            this.pingIntervalMs = cfg.PingInterval * 1000
          }
        } catch {
          // Ignore malformed pong config.
        }
      }
      return
    }

    if (frame.method !== FRAME_METHOD_DATA) return

    const sum = Number(getFrameHeader(frame, 'sum') || '1') || 1
    const seq = Number(getFrameHeader(frame, 'seq') || '0') || 0
    const frameMsgId = getFrameHeader(frame, 'message_id')
    const rawPayload = frame.payload ?? new Uint8Array()
    const payload = sum > 1 ? this.assembler.push(frameMsgId, sum, seq, rawPayload, Date.now()) : rawPayload
    if (!payload) return

    const frameType = getFrameHeader(frame, 'type')
    if (frameType !== 'event' && frameType !== 'card') return

    const startMs = Date.now()
    this.status.lastEventAt = startMs

    const sendAck = (code: number): void => {
      const ackBytes = textEncoder.encode(JSON.stringify({ code, headers: null, data: null }))
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(
          marshalPbbp2Frame({
            ...frame,
            headers: [...frame.headers, { key: 'biz_rt', value: String(Date.now() - startMs) }],
            payload: ackBytes
          })
        )
      }
    }

    let accepted: void | { completion?: Promise<unknown> } = undefined
    if (frameType === 'event' && this.onMessage) {
      const parsed = parseFeishuReceiveEvent(payload)
      if (parsed) {
        try {
          accepted = await this.onMessage(parsed)
        } catch (err) {
          this.log(`message not accepted, requesting redelivery: ${err instanceof Error ? err.message : String(err)}`)
          sendAck(500)
          return
        }
      }
    }
    sendAck(200)
    void accepted?.completion?.catch((err: unknown) => {
      this.log(`message processing error: ${err instanceof Error ? err.message : String(err)}`)
    })
  }

  addReaction(messageId: string, emojiType: string): Promise<string | null> {
    return this.api.addReaction(messageId, emojiType)
  }

  deleteReaction(messageId: string, reactionId: string): Promise<void> {
    return this.api.deleteReaction(messageId, reactionId)
  }

  replyCard(params: {
    messageId: string
    card: Record<string, unknown>
    replyInThread: boolean
    uuid?: string
  }): Promise<FeishuReplyResult> {
    return this.api.replyCard(params)
  }

  patchCard(messageId: string, card: Record<string, unknown>): Promise<void> {
    return this.api.patchCard(messageId, card)
  }

  replyText(params: {
    messageId: string
    text: string
    replyInThread: boolean
    uuid?: string
  }): Promise<FeishuReplyResult> {
    return this.api.replyText(params)
  }

  sendCard(params: {
    target: FeishuReceiveTarget
    card: Record<string, unknown>
    uuid?: string
  }): Promise<{ messageId: string }> {
    return this.api.sendCard(params)
  }

  getMessage(messageId: string, signal?: AbortSignal): Promise<FeishuMessageItem[]> {
    return this.api.getMessage(messageId, signal)
  }
}
