// Zero-dependency Feishu persistent WebSocket client (`pbbp2.Frame`), heartbeat,
// exponential backoff + jitter reconnect, extending FeishuOpenApiClient with BotInfoTracker.
import { errText, unrefTimer } from '../core/utils'
import type { BotConnectionSnapshot } from '../types'
import { parseQuestionAction, type QuestionHandler } from './needs-you'
import { describeMessageContent } from './context'
import { BotInfoTracker, FeishuOpenApiClient, type BotInfoTrackerOptions } from './openapi'
import { FRAME_METHOD_CONTROL, FRAME_METHOD_DATA, FrameFragmentAssembler, getFrameHeader, marshalPbbp2Frame, unmarshalPbbp2Frame } from './pbbp2'
import type { FeishuBotInfo, FeishuClient, FeishuIncomingMessage, FeishuMessageHandler, FeishuStatusHandler } from './types'

export interface FeishuWsClientOptions {
  appId: string; appSecret: string; domain: string; log?: (msg: string) => void; fetchImpl?: typeof fetch
  minBackoffMs?: number; maxBackoffMs?: number; jitterMaxMs?: number; random?: () => number
  handshakeTimeoutMs?: number; pongTimeoutMs?: number
  botInfoTrackerOptions?: Partial<Pick<BotInfoTrackerOptions, 'initialDelayMs' | 'maxDelayMs' | 'jitterRatio' | 'errorThreshold' | 'lazyThrottleMs' | 'now' | 'random'>>
}

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000
const DEFAULT_MAX_PONG_TIMEOUT_MS = 30_000
const MAX_MISSED_PONGS = 2

interface FeishuEventEnvelope {
  header?: { event_id?: string; event_type?: string; create_time?: string }
  event?: {
    sender?: { sender_id?: { open_id?: string; union_id?: string }; sender_type?: string }
    message?: {
      message_id?: string; root_id?: string; parent_id?: string; thread_id?: string; create_time?: string
      chat_id?: string; chat_type?: string; message_type?: string; content?: string
      mentions?: Array<{ key?: string; id?: { open_id?: string }; name?: string }>
    }
  }
}

const textEncoder = new TextEncoder(), textDecoder = new TextDecoder()

export function parseFeishuReceiveEvent(rawPayload: Uint8Array | string): FeishuIncomingMessage | null {
  let envelope: FeishuEventEnvelope
  try { envelope = JSON.parse(typeof rawPayload === 'string' ? rawPayload : textDecoder.decode(rawPayload)) as FeishuEventEnvelope }
  catch { return null }
  if (envelope.header?.event_type !== 'im.message.receive_v1') return null
  const msg = envelope.event?.message, sender = envelope.event?.sender
  if (!msg?.message_id || !msg.chat_id) return null
  const rawContent = msg.content ?? '', messageType = msg.message_type ?? 'text'
  const parsedTime = Number(msg.create_time ?? envelope.header?.create_time ?? Date.now())
  return {
    eventId: envelope.header?.event_id, messageId: msg.message_id, chatId: msg.chat_id,
    chatType: msg.chat_type === 'p2p' ? 'p2p' : 'group',
    rootId: msg.root_id || undefined, parentId: msg.parent_id || undefined, threadId: msg.thread_id || undefined,
    senderOpenId: sender?.sender_id?.open_id ?? '', senderUnionId: sender?.sender_id?.union_id || undefined,
    ...(!sender?.sender_type ? { inferredSender: true } : {}),
    senderType: sender?.sender_type ?? 'user', messageType, rawContent,
    text: describeMessageContent(messageType, rawContent),
    mentions: (msg.mentions ?? []).map((m) => ({ key: m.key ?? '', openId: m.id?.open_id, name: m.name })),
    ...(!msg.create_time || !Number.isFinite(parsedTime) ? { inferredTime: true } : {}),
    createTimeMs: Number.isFinite(parsedTime) ? parsedTime : Date.now()
  }
}

export class FeishuWsClient extends FeishuOpenApiClient implements FeishuClient {
  private readonly botInfoTracker: BotInfoTracker
  private readonly minBackoffMs: number
  private readonly maxBackoffMs: number
  private readonly jitterMaxMs: number
  private readonly random: () => number
  private readonly handshakeTimeoutMs: number
  private readonly pongTimeoutMs?: number
  private status: BotConnectionSnapshot = { state: 'offline', since: Date.now(), botInfoStatus: 'idle', botInfoRetryCount: 0 }
  private onQuestion?: QuestionHandler
  private onMessage?: FeishuMessageHandler
  private onStatus?: FeishuStatusHandler
  private running = false
  private ws: WebSocket | null = null
  private connectTimer: ReturnType<typeof setTimeout> | null = null
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private pongTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private pingIntervalMs = 120_000
  private lastPongAt = 0
  private awaitingPong = false
  private missedPongs = 0
  private activeServiceId = 0
  private backoffMs: number
  private readonly assembler = new FrameFragmentAssembler()

  constructor(o: FeishuWsClientOptions) {
    const rawLog = o.log ?? (() => undefined)
    super({ appId: o.appId, appSecret: o.appSecret, domain: o.domain, fetchImpl: o.fetchImpl, log: (m) => rawLog(`[${o.appId}] ${m}`) })
    this.minBackoffMs = o.minBackoffMs ?? 2_000; this.maxBackoffMs = o.maxBackoffMs ?? 60_000
    this.jitterMaxMs = o.jitterMaxMs ?? 1_000; this.random = o.random ?? Math.random; this.backoffMs = this.minBackoffMs
    this.handshakeTimeoutMs = o.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
    this.pongTimeoutMs = o.pongTimeoutMs
    this.botInfoTracker = new BotInfoTracker({
      fetchBotInfo: () => this.fetchBotInfo(), onUpdate: (info) => this.setStatus({ ...info }),
      log: this.log, redactValues: [o.appSecret], ...o.botInfoTrackerOptions
    })
  }

  getStatus = (): BotConnectionSnapshot => ({ ...this.status })
  refreshBotInfo = (options?: { force?: boolean }): Promise<FeishuBotInfo> => this.botInfoTracker.refresh(options)

  private setStatus(next: Partial<BotConnectionSnapshot>): void {
    const bot = this.botInfoTracker.getSnapshot()
    this.status = {
      ...this.status, ...next,
      botOpenId: next.botOpenId ?? bot.botOpenId ?? this.status.botOpenId,
      botName: next.botName ?? bot.botName ?? this.status.botName,
      botInfoStatus: next.botInfoStatus ?? bot.botInfoStatus,
      botInfoError: 'botInfoError' in next ? next.botInfoError : bot.botInfoError,
      botInfoLastAttemptAt: next.botInfoLastAttemptAt ?? bot.botInfoLastAttemptAt,
      botInfoRetryCount: next.botInfoRetryCount ?? bot.botInfoRetryCount
    }
    this.onStatus?.(this.getStatus())
  }

  async start(onMessage: FeishuMessageHandler, onStatus?: FeishuStatusHandler, onQuestion?: QuestionHandler): Promise<void> {
    this.onQuestion = onQuestion
    this.onMessage = onMessage; this.onStatus = onStatus
    if (this.running) return
    this.running = true; this.backoffMs = this.minBackoffMs
    this.setStatus({ state: 'connecting', since: Date.now(), error: undefined })
    void this.botInfoTracker.start().catch(() => undefined)
    if (this.running) await this.connectOnce()
  }

  async stop(): Promise<void> {
    this.running = false; this.botInfoTracker.stop()
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null }
    this.clearConnectionTimers()
    if (this.ws) {
      const ws = this.ws
      this.ws = null
      try { ws.close(1000, 'shutdown') } catch { /* ignore */ }
    }
    this.setStatus({ state: 'offline', since: Date.now(), error: undefined })
  }

  private clearConnectTimer(): void {
    if (this.connectTimer) { clearTimeout(this.connectTimer); this.connectTimer = null }
  }

  private clearPongTimer(): void {
    if (this.pongTimer) { clearTimeout(this.pongTimer); this.pongTimer = null }
  }

  private clearConnectionTimers(): void {
    this.clearConnectTimer()
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null }
    this.clearPongTimer()
    this.awaitingPong = false
    this.missedPongs = 0
  }

  private effectivePongTimeoutMs(): number {
    if (this.pongTimeoutMs !== undefined && this.pongTimeoutMs > 0) return this.pongTimeoutMs
    return Math.min(Math.max(this.pingIntervalMs * 2, 100), DEFAULT_MAX_PONG_TIMEOUT_MS)
  }

  private forceCloseAndReconnect(ws: WebSocket, reason: string): void {
    if (this.ws !== ws) return
    this.ws = null
    this.clearConnectionTimers()
    try { ws.close() } catch { /* ignore */ }
    if (this.running) this.scheduleReconnect(reason)
  }

  private async connectOnce(): Promise<void> {
    if (!this.running) return
    try {
      const { url, config } = await this.fetchWsEndpoint()
      if (!this.running) return
      if (config?.PingInterval && config.PingInterval > 0) this.pingIntervalMs = config.PingInterval * 1000
      const serviceId = Number(new URL(url).searchParams.get('service_id') ?? '0') || 0
      if (typeof WebSocket !== 'function') throw new Error('Global WebSocket is unavailable in this runtime')

      this.clearConnectionTimers()
      this.activeServiceId = serviceId
      const ws = new WebSocket(url)
      ws.binaryType = 'arraybuffer'
      this.ws = ws

      if (this.handshakeTimeoutMs > 0) {
        this.connectTimer = unrefTimer(setTimeout(() => {
          this.connectTimer = null
          if (!this.running || this.ws !== ws) return
          this.forceCloseAndReconnect(ws, `WebSocket handshake timed out after ${this.handshakeTimeoutMs}ms`)
        }, this.handshakeTimeoutMs))
      }

      ws.addEventListener('open', () => {
        if (!this.running || this.ws !== ws) {
          try { ws.close() } catch { /* ignore */ }
          return
        }
        this.clearConnectTimer()
        this.backoffMs = this.minBackoffMs
        this.lastPongAt = Date.now()
        this.awaitingPong = false
        this.missedPongs = 0
        this.setStatus({ state: 'connected', since: Date.now(), error: undefined })
        this.log('feishu ws connected')
        this.botInfoTracker.triggerOnConnect()
        this.startPingLoop(ws, serviceId)
      })
      ws.addEventListener('message', (e) => { if (this.running && this.ws === ws) void this.handleWsMessage(ws, e.data) })
      ws.addEventListener('close', () => {
        if (this.ws !== ws) return
        this.ws = null
        this.clearConnectionTimers()
        if (this.running) this.scheduleReconnect('WebSocket connection closed')
      })
      ws.addEventListener('error', () => {
        if (this.running && this.ws === ws) this.setStatus({ state: 'error', since: Date.now(), error: 'WebSocket transport error' })
      })
    } catch (err) { this.scheduleReconnect(errText(err)) }
  }

  private scheduleReconnect(reason: string): void {
    if (!this.running) return
    this.setStatus({ state: 'error', since: Date.now(), error: reason })
    this.log(`feishu ws reconnecting in ${this.backoffMs}ms: ${reason}`)
    const delay = this.backoffMs + Math.floor(this.random() * this.jitterMaxMs)
    this.backoffMs = Math.min(this.backoffMs * 2, this.maxBackoffMs)
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = unrefTimer(setTimeout(() => {
      this.reconnectTimer = null; this.setStatus({ state: 'connecting', since: Date.now() }); void this.connectOnce()
    }, delay))
  }

  private sendPingFrame(ws: WebSocket, serviceId: number): void {
    if (!this.running || this.ws !== ws || ws.readyState !== WebSocket.OPEN) return
    if (this.awaitingPong) {
      this.missedPongs++
      if (this.missedPongs >= MAX_MISSED_PONGS) {
        this.forceCloseAndReconnect(ws, `WebSocket heartbeat timeout (${this.missedPongs} missed pongs)`)
        return
      }
    }
    this.awaitingPong = true
    if (!this.pongTimer) {
      const pongTimeout = this.effectivePongTimeoutMs()
      this.pongTimer = unrefTimer(setTimeout(() => {
        this.pongTimer = null
        if (!this.running || this.ws !== ws || !this.awaitingPong) return
        this.forceCloseAndReconnect(ws, `WebSocket pong timeout after ${pongTimeout}ms`)
      }, pongTimeout))
    }
    ws.send(marshalPbbp2Frame({
      seqId: 0n, logId: 0n, service: serviceId, method: FRAME_METHOD_CONTROL,
      headers: [{ key: 'type', value: 'ping' }], payloadEncoding: '', payloadType: '', logIdNew: ''
    }))
    this.assembler.sweep(Date.now())
  }

  private startPingLoop(ws: WebSocket, serviceId: number): void {
    if (this.pingTimer) clearInterval(this.pingTimer)
    this.sendPingFrame(ws, serviceId)
    this.pingTimer = unrefTimer(setInterval(() => this.sendPingFrame(ws, serviceId), this.pingIntervalMs))
  }

  private async handleWsMessage(ws: WebSocket, data: unknown): Promise<void> {
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data instanceof Uint8Array ? data : null
    const frame = bytes ? unmarshalPbbp2Frame(bytes) : null
    if (!frame) return
    if (frame.method === FRAME_METHOD_CONTROL) {
      if (getFrameHeader(frame, 'type') === 'pong') {
        this.lastPongAt = Date.now()
        this.awaitingPong = false
        this.missedPongs = 0
        this.clearPongTimer()
        if (frame.payload?.length) {
          try {
            const cfg = JSON.parse(textDecoder.decode(frame.payload)) as { PingInterval?: number }
            if (cfg.PingInterval && cfg.PingInterval > 0) {
              const nextMs = cfg.PingInterval * 1000
              if (nextMs !== this.pingIntervalMs) {
                this.pingIntervalMs = nextMs
                if (this.pingTimer) {
                  clearInterval(this.pingTimer)
                  this.pingTimer = unrefTimer(setInterval(() => this.sendPingFrame(ws, this.activeServiceId), this.pingIntervalMs))
                }
              }
            }
          } catch { /* ignore */ }
        }
      }
      return
    }
    if (frame.method !== FRAME_METHOD_DATA) return

    const sum = Number(getFrameHeader(frame, 'sum') || '1') || 1
    const seq = Number(getFrameHeader(frame, 'seq') || '0') || 0
    const rawPayload = frame.payload ?? new Uint8Array()
    const payload = sum > 1 ? this.assembler.push(getFrameHeader(frame, 'message_id'), sum, seq, rawPayload, Date.now()) : rawPayload
    const frameType = getFrameHeader(frame, 'type')
    if (!payload || (frameType !== 'event' && frameType !== 'card')) return

    const startMs = Date.now()
    this.status.lastEventAt = startMs
    const sendAck = (code: number, toast?: ReturnType<QuestionHandler>): void => {
      if (ws.readyState !== WebSocket.OPEN) return
      ws.send(marshalPbbp2Frame({
        ...frame, headers: [...frame.headers, { key: 'biz_rt', value: String(Date.now() - startMs) }],
        payload: textEncoder.encode(JSON.stringify({ code, headers: null, data: toast ? Buffer.from(JSON.stringify({ toast })).toString('base64') : null }))
      }))
    }

    if (this.onQuestion && this.running && ws === this.ws) {
      const action = parseQuestionAction(payload)
      if (action) {
        sendAck(200, this.onQuestion(action))
        return
      }
    }
    let accepted: void | { completion?: Promise<unknown> } = undefined
    if (frameType === 'event' && this.onMessage) {
      const parsed = parseFeishuReceiveEvent(payload)
      if (parsed) {
        try { accepted = await this.onMessage(parsed) }
        catch (err) { this.log(`message not accepted, requesting redelivery: ${errText(err)}`); sendAck(500); return }
      }
    }
    sendAck(200)
    void accepted?.completion?.catch((err: unknown) => this.log(`message processing error: ${errText(err)}`))
  }
}
