// Request state machine: Phase 1 durable acceptance, Phase 2 context & webhook dispatch,
// Bot progress/complete/fail/notify callbacks, timeout sweeping, and reconnect delivery flush.
import { randomUUID } from 'node:crypto'
import { ATTACHMENT_DOWNLOAD_TIMEOUT_MS, ATTACHMENT_RETENTION_MS, attachmentManifest, asksAboutAttachments, collectAttachments } from '../feishu/attachments'
import { botDirectory, cleanupAttachments, downloadAttachments } from './attachment-files'
import type { CallerIdentity } from './caller-identity'
import { MemberNoticeThrottle, MemberRateLimiter, memberPayload, neutralizeMemberText, rosterLabels, safeMemberLabel, senderHeader, resolveMemberIdentity } from './member-access'
import type { CallbackOutcome, RelayCallbackResult } from '../bridge/callback-server'
import { activeRef } from './active-scope'
import { retryDone, uncertainMessage, type RelayDelivery } from './active-delivery'
import { deliverOutboundMessage, type OutboundMessageInput } from './outbound-message'
import { buildLocalCommandCard, buildNoticeCard } from '../feishu/cards'
import { buildMessageContext, CONTEXT_LIMITS, preparePromptWithContext } from '../feishu/context'
import type { FeishuClient, FeishuIncomingMessage, FeishuReplyResult } from '../feishu/types'
import {
  DEFAULT_SESSION_MODE,
  maskFeishuId,
  type BotConnectionSnapshot,
  type BotProfile,
  type BridgeRequestRecord,
  type GlobalSettings,
  topicReply,
  type OwnerPairingState
} from '../types'
import {
  attachGroupRelayPromptContext,
  buildRelayHandoffPrompt,
  neutralizeRelayText,
  validateGroupRelayRequest,
  type RelayBotLookupEnv
} from './group-relay'
import { buildConversationKey, evaluateIncomingMessage, parseAllowedChatIds, type LocalCommandName } from './guard'
import {
  alreadySettledOutcome,
  authorizeRecordDelivery,
  buildRecordCard,
  deliverBotNotify,
  deliverLateResult,
  deliverTerminalCard,
  ownerDmTargetFor,
  postNewCard,
  sendOwnerDmCard,
  type DeliveryEnv
} from './request-flow'
import { TopicSessions, topicPrompt } from './topic-sessions'
import type { TopicSeat } from './relay-ledger'
import { ReliableRelay } from './reliable-relay'
import type { NeedsYou } from './needs-you'
import type { DecisionRef } from './relay-ledger'
import { resolveBotRoutes } from './routes'
import { displaySenderName, offlineStatus } from './snapshot'
import type { BridgeStore } from './store'
import { createKeyedSerialQueue, errText, unrefTimer } from './utils'
import type { BotDispatcher } from './webhook'

const TIMEOUT_RETRY_MS = 30_000, PREPARING_TIMEOUT_RETRY_MS = 5_000, LAZY_BOT_INFO_WAIT_MS = 1_500
export const MAX_LAZY_CONTEXTS = 200
/** Light text only takes the fast route when the conversation has been idle this long (keeps follow-ups like "可以" on the main session). */
export const FAST_ROUTE_IDLE_MS = 30 * 60_000

// Allowlist-first: after stripping punctuation / particles, the WHOLE message must be greetings / thanks / acks /
// presence checks. Anything else — including short real tasks like "跑下测试" — stays on the main route.
// ReDoS-safe: one flat alternation under a single `+` (no nested quantifiers, alternatives never overlap) + length cap.
export const FAST_ROUTE_MAX_TEXT_LENGTH = 24
const LIGHT_SEPARATOR_RE = /[\s,，.。!！?？~～呀啊呢嘛啦哦喔喽👍🙏]/gu
const LIGHT_TEXT_RE =
  /^(?:你好|您好|哈|嗨|hi|hello|hey|早上好|早安|早|上午好|中午好|下午好|晚上好|晚安|午安|谢谢|多谢|感谢|谢啦|辛苦了|辛苦|好的|好|收到|了解|明白|知道了|okay|ok|嗯|在吗|在不在|在线吗|thanks|thankyou|thx|goodmorning|goodnight)+$/u

/** Only an owner DM (never group: no @others / relay context) whose entire text is allowlisted small talk. */
export function isLightweightTextMessage(
  msg: Pick<FeishuIncomingMessage, 'chatType' | 'messageType' | 'parentId' | 'mentions'>,
  promptText: string
): boolean {
  if (msg.chatType !== 'p2p' || msg.messageType !== 'text' || msg.parentId || msg.mentions?.length) return false
  const text = promptText.trim()
  return text.length <= FAST_ROUTE_MAX_TEXT_LENGTH && LIGHT_TEXT_RE.test(text.toLowerCase().replace(LIGHT_SEPARATOR_RE, ''))
}

function formatUptime(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m ${sec % 60}s`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr}h ${min % 60}m`
  return `${Math.floor(hr / 24)}d ${hr % 24}h`
}

export interface IncomingResult { handled: boolean; reason?: string; requestId?: string }
export interface RequestEngineEnv {
  store: BridgeStore
  dispatcher: BotDispatcher
  getSettings: () => GlobalSettings
  getClient: (botId: string) => FeishuClient | null
  updateClientStatus: (botId: string, status: BotConnectionSnapshot) => void
  serializeGuard: <T>(botId: string, fn: () => Promise<T>) => Promise<T>
  emitSnapshot: () => void
  onRequestSettled?: (requestId: string) => void
  onNotify?: (title: string, body: string) => void
  now: () => number
  log: (msg: string) => void
  decisionCards?: () => Pick<NeedsYou, 'verifyRegistration' | 'registered'> | undefined
  checkDecision?: (id: string, ref: DecisionRef) => Promise<boolean>
  attachmentDirectory?: string
  /** Random per-installation key behind the opaque attachment directory names. */
  attachmentKey: () => Promise<string>
  identity: CallerIdentity
}
type DispatchDecision = Extract<ReturnType<typeof evaluateIncomingMessage>, { action: 'dispatch' }>
type LocalCommandDecision = Extract<ReturnType<typeof evaluateIncomingMessage>, { action: 'local_command' }>

// Decided before any request lookup, so it reveals nothing about the request.
const callerUnverified = (): CallbackOutcome => ({ ok: false, code: 'forbidden', error: 'caller_unverified',
  message: '无法确认调用方机器人。请在机器人自己的会话中通过 feishu 工具调用；插件刚升级时请新开会话后重试；有机器人配置暂时读不到时所有机器人都会被拒绝，恢复后重试即可。' })
// Identical for missing, notify, foreign and ownerless requests.
const requestUnavailable = (): CallbackOutcome => ({ ok: false, code: 'not_found', error: 'request_unavailable', message: '请求不可用。如是升级前的旧请求，或创建时未能确认归属，请让用户重新发送附件或引用内容' })

const FOLLOWUP_TTL = 5000
const MAX_FOLLOWUPS = 64
interface FollowupCopy {
  botId: string
  msg: FeishuIncomingMessage
  client: FeishuClient
  binding: string
  seat: TopicSeat
  expires: number
  timer: ReturnType<typeof setTimeout>
}

export class RequestEngine {
  private readonly copies = new Set<FollowupCopy>()
  private readonly memberRateLimiter = new MemberRateLimiter()
  private readonly memberNoticeThrottle = new MemberNoticeThrottle()
  private readonly memberNames = new Map<string, { name?: string; expiresAt: number }>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly lazyContexts = new Map<string, string>()
  private readonly withRequestLock = createKeyedSerialQueue()
  private readonly withFollowupLock = createKeyedSerialQueue()
  private readonly withAttachmentLock = createKeyedSerialQueue()
  private readonly withAttachmentThreadLock = createKeyedSerialQueue()
  /** From the last cleanup scan: when each old-layout directory (owner unknown) expires. */
  oldAttachments?: { scannedAt: number; expiresAt: number[] }
  private attachmentCleanupTimer?: ReturnType<typeof setInterval>
  private readonly preparingRequestIds = new Set<string>()
  private readonly lateDeliveries = new Set<string>()
  private readonly pendingReactions = new Map<string, Promise<string | null>>()
  private readonly backgroundTasks = new Set<Promise<unknown>>()
  private disposed = false

  private readonly topics: TopicSessions
  readonly reliable: ReliableRelay
  constructor(private readonly env: RequestEngineEnv) {
    this.reliable = new ReliableRelay(env, {
      handoff: (previous, next) => this.replayFollowups(previous, next),
      pruneFollowups: () => this.pruneFollowups(),
      lookup: () => this.relayLookupEnv(),
      probeTopic: (bot, row, client) => this.topics.readable(bot, row, client),
      checkDecision: (id, ref) => env.checkDecision?.(id, ref) ?? Promise.resolve(false),
      answer: (source, mode, relay) => this.withRequestLock(source.requestId, async () => {
        const id = source.requestId
        let current = env.store.getRequest(id)
        if (current?.relayCancelled) return alreadySettledOutcome(current)
        const bot = env.store.getBot(source.botId)
        if (!bot || !this.reliable.ledger.sourceAuthorized(source, bot)) return { ok: false, code: 'forbidden' }
        if (!current) current = await env.store.saveRequest(source)
        if (mode === 'delivered') {
          this.clearTimer(id)
          this.lazyContexts.delete(id)
          const at = env.now()
          await env.store.updateRequest(id, r => ({ ...r, status: 'posted', outcome: 'completed',
            finalAnswer: source.finalAnswer, finalReplyType: source.finalReplyType, deliveryError: undefined, deliveryBlocked: undefined,
            deliveredLate: r.outcome === 'timeout' || r.deliveredLate, completedAt: at, postedAt: at, updatedAt: at }), { flush: true })
          return { ok: true }
        }
        // The group is still authorized. A switch change while waiting for
        // this lock only invalidates the transport selected for this attempt.
        if (relay?.ref && relay.ref !== activeRef(bot, env.store.getOwnerState(bot.id))) return retryDone
        if (mode === 'new') {
          current = await env.store.updateRequest(id, r => ({ ...r, progressMessageId: undefined }), { flush: true }) ?? undefined
        }
        if (current?.outcome === 'completed' && (current.status !== 'posted' || current.deliveryBlocked)) {
          return deliverTerminalCard(this.deliveryEnv(relay), current, relay?.ref ? {
            answer: source.finalAnswer ?? '', canPatch: mode !== 'new', ref: relay.ref, relay
          } : undefined)
        }
        return this.transitionTerminalLocked(source.requestId, 'completed', () => ({
          finalAnswer: source.finalAnswer, finalReplyType: source.finalReplyType
        }), relay)
      }),
      retire: id => this.withRequestLock(id, async () => {
        const row = env.store.getRequest(id)
        if (!row || row.outcome) return
        this.clearTimer(id)
        const at = env.now()
        await env.store.updateRequest(id, r => ({ ...r, status: 'posted', outcome: 'completed',
          completedAt: at, postedAt: at, updatedAt: at, finalAnswer: '已由主人决定，另建请求继续。' }))
      }),
      dispatched: child => this.withRequestLock(child.requestId, async () => {
        if (!this.isSettled(child.requestId)) await this.markDispatchedLocked(child.requestId, this.reliable.timeout(child.botId), env.now())
      })
    })
    this.topics = new TopicSessions(env, this.reliable.ledger)
  }

  private trackBackground(task: Promise<unknown>): void {
    this.backgroundTasks.add(task)
    void task.finally(() => this.backgroundTasks.delete(task))
  }

  private storeLazyContext(requestId: string, text: string): void {
    this.lazyContexts.delete(requestId)
    this.lazyContexts.set(requestId, text)
    while (this.lazyContexts.size > MAX_LAZY_CONTEXTS) {
      const oldest = this.lazyContexts.keys().next().value
      if (oldest === undefined || oldest === requestId) break
      this.lazyContexts.delete(oldest)
    }
  }

  hasActiveTimer = (requestId: string): boolean => this.timers.has(requestId)
  hasLazyContext = (requestId: string): boolean => this.lazyContexts.has(requestId)
  lazyContextCount = (): number => this.lazyContexts.size

  private deliveryEnv(relay?: RelayDelivery): DeliveryEnv {
    return {
      relay,
      managedRelay: id => this.reliable.ledger.owns(id),
      store: this.env.store, getBot: (id) => this.env.store.getBot(id), getClient: this.env.getClient,
      emitSnapshot: this.env.emitSnapshot, now: this.env.now, log: this.env.log,
      trackBackground: (t) => this.trackBackground(t), getPendingReaction: (id) => this.pendingReactions.get(id)
    }
  }

  private relayLookupEnv(): RelayBotLookupEnv {
    return {
      policy: (r, bot) => this.reliable.ledger.policy(r, bot),
      bots: this.env.store.listBots(),
      getOwnerState: (botId) => this.env.store.getOwnerState(botId),
      isBotOnline: (botId) => {
        const client = this.env.getClient(botId)
        return Boolean(client && client.getStatus().state === 'connected')
      }
    }
  }

  async reconcileTimers(): Promise<void> {
    await this.reliable.recover()
    if (!this.attachmentCleanupTimer && !this.disposed) {
      const cleanup = () => this.trackBackground(this.cleanupAttachments())
      cleanup()
      this.attachmentCleanupTimer = setInterval(cleanup, 24 * 60 * 60 * 1000)
      unrefTimer(this.attachmentCleanupTimer)
    }
    const now = this.env.now()
    for (const req of this.env.store.peekActiveRequests()) {
      if (this.reliable.ledger.owns(req.requestId)) continue
      if (req.status !== 'dispatched' && req.status !== 'received') continue
      if (req.deadlineAt <= now) await this.handleTimeout(req.requestId)
      else this.scheduleTimeout(req.requestId, req.deadlineAt - now)
    }
  }

  /** Any read failure keeps the files: without the history nobody can tell whether a request still needs them. */
  private async cleanupAttachments(): Promise<void> {
    const scannedAt = this.env.now()
    try {
      const expiresAt = await cleanupAttachments(this.env.attachmentDirectory, scannedAt, (requestId, expire) =>
        this.withAttachmentLock(requestId, async () => {
          await this.env.store.load()
          await this.reliable.ledger.load()
          const record = this.env.store.peekRequest(requestId)
          const settled = !record || (record.outcome && record.status === 'posted' && !record.deliveryBlocked && (record.outcome !== 'timeout' || record.deliveredLate))
          if (settled && !this.reliable.ledger.owns(requestId)) await expire(record?.attachments)
        }).catch(() => this.env.log('一项附件临时目录清理失败，已保留')))
      this.oldAttachments = { scannedAt, expiresAt }
    } catch { this.env.log('附件临时目录清理失败') }
  }

  dispose(): void {
    this.disposed = true
    this.pruneFollowups()
    if (this.attachmentCleanupTimer) clearInterval(this.attachmentCleanupTimer)
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.lazyContexts.clear()
    this.pendingReactions.clear()
  }

  private forget(copy: FollowupCopy) {
    clearTimeout(copy.timer)
    this.copies.delete(copy)
  }

  private validCopy(copy: FollowupCopy) {
    const { botId, client, msg } = copy
    const bot = this.env.store.getBot(botId)
    const session = bot && this.reliable.ledger.session(bot, msg.chatId)
    return !this.disposed && this.env.now() < copy.expires && this.env.getClient(botId) === client &&
      client.getStatus().state === 'connected' && session?.epoch === copy.seat.epoch && session.binding === copy.binding &&
      this.env.store.peekOwnerState(botId).ownerOpenId === msg.senderOpenId
  }

  pruneFollowups(disconnected?: string) {
    for (const copy of this.copies) if (copy.botId === disconnected || !this.validCopy(copy)) this.forget(copy)
  }

  private remember(botId: string, msg: FeishuIncomingMessage, client: FeishuClient, binding: string, seat: TopicSeat) {
    for (const copy of this.copies) if (copy.botId === botId && copy.msg.messageId === msg.messageId) return
    const copy: FollowupCopy = { botId, msg, client, binding, seat, expires: this.env.now() + FOLLOWUP_TTL,
      timer: unrefTimer(setTimeout(() => this.forget(copy), FOLLOWUP_TTL)) }
    if (!this.validCopy(copy)) return this.forget(copy)
    if (this.copies.size >= MAX_FOLLOWUPS) this.forget(this.copies.values().next().value!)
    this.copies.add(copy)
  }

  private async replayFollowups(previous: TopicSeat, next: TopicSeat) {
    // Session object identity ties each copy to one particular tenure, even
    // when the same bot later returns to this thread via an explicit mention.
    const pending = [...this.copies].filter(copy => copy.seat === previous)
    await Promise.all(pending.map(async copy => {
      if (copy.binding !== next.binding || !this.validCopy(copy)) return this.forget(copy)
      // The deadline applies to the handoff, not to the ensuing permission probe.
      // Keep the copy cancellable until admission has committed.
      clearTimeout(copy.timer)
      copy.expires = Infinity
      copy.seat = next
      try {
        const result = await this.acceptIncomingMessage(copy.botId, copy.msg, copy)
        this.forget(copy)
        await result.completion
      } catch {
        this.forget(copy)
        this.env.log('Topic follow-up replay failed')
      }
    }))
  }

  async acceptIncomingMessage(botId: string, msg: FeishuIncomingMessage, replay?: FollowupCopy): Promise<{ completion: Promise<IncomingResult> }> {
    await this.env.store.load()
    await this.reliable.ledger.load()
    const currentNow = this.env.now(), bot = this.env.store.getBot(botId)
    const done = (result: IncomingResult) => ({ completion: Promise.resolve(result) })
    if (!bot) return done({ handled: false, reason: 'bot_not_found' })
    const replayValid = () => !replay || (this.copies.has(replay) && this.validCopy(replay) && this.reliable.ledger.currentSeat(msg, bot) === replay.seat)
    if (!replayValid()) return done({ handled: false, reason: 'expired_followup' })

    const { defaultRoute, routes } = resolveBotRoutes(bot, msg.chatType)
    const allowedChatIds = parseAllowedChatIds(bot.allowedChatIds)
    const client = this.env.getClient(botId)
    let conn = client ? client.getStatus() : offlineStatus(currentNow)

    if (msg.chatType === 'group' && !conn.botOpenId && msg.mentions.length > 0 && allowedChatIds.includes(msg.chatId) && client) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        client.refreshBotInfo().catch(() => undefined),
        new Promise<void>((resolve) => { timer = unrefTimer(setTimeout(resolve, LAZY_BOT_INFO_WAIT_MS)) })
      ])
      if (timer) clearTimeout(timer)
      conn = client.getStatus()
      this.env.updateClientStatus(botId, conn)
    }

    const ownerStateBeforeGate = this.env.store.peekOwnerState(botId)
    const rosterLabel = bot.groupAccess?.[msg.chatId]?.roster?.find((entry) => entry.openId === msg.senderOpenId)?.label
    const wantsMemberName = Boolean(
      bot.enableMemberAccess && ownerStateBeforeGate.ownerOpenId && client?.getChatMemberName && msg.chatType === 'group' && !msg.senderName && !rosterLabel
      && msg.senderOpenId !== ownerStateBeforeGate.ownerOpenId && !this.env.store.hasMessageId(botId, msg.messageId)
      && this.memberNoticeThrottle.peek(botId, msg.senderOpenId, currentNow)
    )
    if (wantsMemberName) {
      const preview = evaluateIncomingMessage(msg, { ownerState: ownerStateBeforeGate, allowedChatIds, defaultRoute, routes, botOpenId: conn.botOpenId, enableMemberAccess: true, groupAccess: bot.groupAccess, appId: bot.appId, now: currentNow })
      const lookupName = client?.getChatMemberName?.bind(client)
      if (lookupName && preview.action !== 'ignore') {
        const key = JSON.stringify([botId, bot.appId, bot.domain, msg.chatId, msg.senderOpenId])
        let cached = this.memberNames.get(key)
        if (!cached || cached.expiresAt <= currentNow) {
          const controller = new AbortController()
          let timer: ReturnType<typeof setTimeout> | undefined
          const name = await Promise.race([
            lookupName(msg.chatId, msg.senderOpenId, controller.signal).catch(() => undefined),
            new Promise<undefined>((resolve) => { timer = setTimeout(() => { controller.abort(); resolve(undefined) }, 2_000) })
          ])
          if (timer) clearTimeout(timer)
          cached = { name, expiresAt: currentNow + 60_000 }
          if (this.memberNames.size >= 1_000) this.memberNames.delete(this.memberNames.keys().next().value!)
          this.memberNames.set(key, cached)
        }
        if (cached.name) msg = { ...msg, senderName: cached.name }
      }
    }

    const ledger = this.reliable.ledger
    const groupSession = msg.chatType === 'group' ? ledger.session(bot, msg.chatId) : undefined
    const session = msg.senderType === 'user' && !msg.inferredSender &&
      msg.senderOpenId && ownerStateBeforeGate.ownerOpenId === msg.senderOpenId ? groupSession : undefined
    const admit = (followup?: typeof defaultRoute) => this.env.serializeGuard(botId, async () => {
      const ownerState = this.env.store.peekOwnerState(botId)
      let decision = evaluateIncomingMessage(msg, {
        topicFollowupRoute: followup && ledger.currentRoute(msg, bot) === followup.name ? followup : undefined,
        ownerState, allowedChatIds, defaultRoute, routes, botOpenId: conn.botOpenId,
        enableMemberAccess: bot.enableMemberAccess, groupAccess: bot.groupAccess, memberRejectionText: bot.memberRejectionText,
        allowGroupPrefixWithoutMention: bot.allowGroupPrefixWithoutMention, appId: bot.appId, now: currentNow
      })
      if (decision.action === 'ignore' || this.env.store.hasMessageId(botId, msg.messageId) || this.env.store.hasRequestForMessage(botId, msg.messageId)) {
        return { decision, ownerState, claimed: false }
      }
      if (decision.action === 'dispatch' && decision.identity && decision.identity.role !== 'owner' && !this.memberRateLimiter.allows(botId, msg.senderOpenId, currentNow)) {
        decision = { action: 'reply_only', reason: 'member_rate_limited', replyText: '请求太频繁，请稍后再试（每分钟最多 5 次）。' }
      }

      if (session && (decision.action === 'dispatch' || decision.action === 'local_command')) decision.replyInThreadPreferred = true
      const accepted = decision.action === 'dispatch' ? this.buildRequestRecord(msg, decision, bot, ownerState, currentNow) : undefined
      if (accepted) {
        accepted.record.targetBotId = await this.env.identity.idOf(accepted.record.targetBot)
        if (typeof accepted.record.targetBotId === 'object') this.env.log(accepted.record.targetBotId ? '有机器人配置暂时读不到，本请求的归属待确认' : '未能唯一确认目标机器人（名称对不上、重名或机器人目录读取失败），本请求将无法使用 att / ctx')
      }
      if (accepted && session) {
        accepted.record.topicSession = session
        if (!msg.threadId) accepted.record.rootId = msg.messageId
      }
      const emptyMention = session && msg.threadId && decision.action === 'reply_only' && decision.reason === 'empty_prompt'
      const mention = emptyMention ? { ...this.buildRequestRecord(msg, { action: 'dispatch', targetBot: defaultRoute.name,
        webhookUrl: defaultRoute.webhookUrl, promptText: '', replyInThreadPreferred: true }, bot, ownerState, currentNow).record,
        topicSession: session } : session && msg.threadId && !followup ? accepted?.record : undefined

      const persist = async () => {
        try {
          if (!await this.env.store.claimMessageId(botId, msg.messageId, currentNow)) return false
          if (accepted) {
            this.preparingRequestIds.add(accepted.record.requestId)
            await this.env.store.saveRequest(accepted.record)
          }
          return true
        } catch (err) {
          if (accepted) this.preparingRequestIds.delete(accepted.record.requestId)
          await this.env.store.releaseMessageId(botId, msg.messageId).catch(() => undefined)
          throw err
        }
      }
      const claimed = groupSession && (session || accepted)
        ? await this.topics.claim(bot, msg, () => {
          const current = this.env.store.getBot(botId)
          const active = current && ledger.session(current, msg.chatId)
          return replayValid() && !!current && active?.epoch === groupSession.epoch && active.binding === groupSession.binding &&
            this.env.getClient(botId) === client && (!followup || ledger.currentRoute(msg, current) === followup.name)
        }, persist, mention, accepted?.record.relayBinding)
        : await persist()
      if (!claimed) return { decision, ownerState, claimed: false }

      if (decision.action === 'reply_only' && decision.reason.startsWith('member_') && !this.memberNoticeThrottle.consume(botId, msg.senderOpenId, currentNow, decision.reason)) {
        decision = { action: 'reply_only', reason: 'member_notice_throttled', replyText: '' }
      }

      if (decision.action === 'reply_only' && decision.reason === 'member_denied') {
        const identity = resolveMemberIdentity({ senderOpenId: msg.senderOpenId, senderName: msg.senderName, ownerOpenId: ownerState.ownerOpenId, ownerName: ownerState.ownerName, access: bot.groupAccess?.[msg.chatId] })
        const denied = this.buildRequestRecord(msg, { action: 'dispatch', targetBot: defaultRoute.name, webhookUrl: defaultRoute.webhookUrl, promptText: '', replyInThreadPreferred: false, routeExplicit: false }, bot, ownerState, currentNow).record
        const label = safeMemberLabel(identity?.label || msg.senderName?.trim() || '未命名成员')
        try {
          await this.env.store.saveRequest({ ...denied, senderName: label, senderLabel: label, denialReason: decision.reason, status: 'failed', outcome: 'failed', errorMessage: decision.replyText })
        } catch (err) {
          await this.env.store.releaseMessageId(botId, msg.messageId).catch(() => undefined)
          throw err
        }
        await this.env.store.saveMemberRejection({ botId, appId: bot.appId, chatId: msg.chatId, openId: msg.senderOpenId, label, messageId: msg.messageId, at: currentNow, reason: decision.reason }).catch((err) => this.env.log(`member rejection history failed: ${errText(err)}`))
      }

      if (decision.action === 'dispatch' && accepted) {
        if (decision.identity && decision.identity.role !== 'owner') this.memberRateLimiter.consume(botId, msg.senderOpenId, currentNow)
        this.scheduleTimeout(accepted.record.requestId, CONTEXT_LIMITS.timeoutMs + accepted.timeoutMs)
        if (msg.senderUnionId && !ownerState.ownerUnionId && msg.senderOpenId === ownerState.ownerOpenId) {
          await this.env.store.saveOwnerState(botId, { ...ownerState, ownerUnionId: msg.senderUnionId }).catch(() => undefined)
        }
        return { decision, ownerState, claimed: true, accepted }
      }

      if ((decision.action === 'pair_success' || decision.action === 'reply_only') && decision.nextOwnerState) {
        try { await this.env.store.saveOwnerState(botId, decision.nextOwnerState) }
        catch (err) { await this.env.store.releaseMessageId(botId, msg.messageId).catch(() => undefined); throw err }
      }
      return { decision, ownerState, claimed: true }
    })

    // An old handler may still be probing. A handoff replay must not wait
    // for that probe. Both paths share the same atomic claim in the ledger.
    const followup = async () => {
      if (!session || !client) return admit()
      const seat = ledger.currentSeat(msg, bot)
      if (seat && seat.binding !== session.binding && !replay) this.remember(botId, msg, client, session.binding, seat)
      const route = seat?.binding === session.binding && seat.targetBot
      return admit(route && await this.topics.readable(bot, msg, client) ? routes.find(r => r.name === route) : undefined)
    }
    const gate = session && msg.threadId && !msg.mentions.length && client
      ? replay ? await followup() : await this.withFollowupLock(JSON.stringify([session.epoch, msg.threadId, msg.createTimeMs]), followup)
      : await admit()
    const { decision, ownerState } = gate
    if (decision.action === 'ignore') return done({ handled: false, reason: decision.reason })
    if (!gate.claimed) return done({ handled: false, reason: 'duplicate_message' })
    if (decision.action === 'reply_only' && decision.reason === 'member_notice_throttled') return done({ handled: true, reason: decision.reason })

    if (decision.action === 'pair_success' || decision.action === 'reply_only') {
      this.env.emitSnapshot()
      return {
        completion: (async (): Promise<IncomingResult> => {
          const uuid = `${decision.action === 'pair_success' ? 'pair' : 'guard'}-${msg.messageId}`.slice(0, 50)
          const memberDenied = decision.action === 'reply_only' && decision.reason.startsWith('member_')
          const privateTarget = decision.action === 'reply_only' && !memberDenied ? ownerDmTargetFor(msg, bot.groupReplyMode, ownerState) : undefined
          if (client && privateTarget) {
            await sendOwnerDmCard(client, privateTarget, buildNoticeCard(decision.replyText, { chatId: msg.chatId, domain: bot.domain }), uuid, this.env.log)
              .catch((err) => this.env.log(`owner DM notice failed: ${errText(err)}`))
          } else if (!memberDenied && decision.action === 'reply_only' && msg.chatType === 'group' && bot.groupReplyMode === 'owner-dm') {
            this.env.log(`owner-dm mode: suppressed group reply (${decision.reason})`)
          } else if (client) {
            await client.replyText({ messageId: msg.messageId, text: decision.replyText, replyInThread: !!session, ...(session ? { strictThread: true } : {}), uuid })
          }
          if (decision.action === 'pair_success') {
            this.env.onNotify?.(`Feishu Bots (${bot.name}) 已完成 Owner 认主`, `已绑定 Owner: ${maskFeishuId(msg.senderOpenId) ?? 'Owner'}`)
          }
          return { handled: true, reason: decision.action === 'pair_success' ? 'pair_success' : decision.reason }
        })()
      }
    }

    if (decision.action === 'local_command') {
      return {
        completion: this.handleLocalCommand({ bot, msg, decision, ownerState, client, conn, currentNow })
      }
    }

    const { record, conv, timeoutMs } = gate.accepted!
    const existingBinding = this.env.store.getBinding(conv.conversationKey)
    await this.env.store.upsertBinding({
      conversationKey: conv.conversationKey, botId: bot.id, appId: bot.appId, tenantAppScope: conv.tenantAppScope,
      chatId: msg.chatId, chatType: msg.chatType, threadOrRootId: conv.threadOrRootId, targetBot: record.targetBot,
      ...(record.topicSession ? { topicSession: true } : {}),
      lastRequestId: record.requestId, lastMessageId: msg.messageId, createdAt: existingBinding?.createdAt ?? currentNow, updatedAt: currentNow
    }).catch((err) => this.env.log(`binding update failed for ${record.requestId}: ${errText(err)}`))
    this.env.emitSnapshot()

    return {
      completion: this.prepareAndDispatch({
        msg, decision, record, bot, client, timeoutMs, currentNow,
        conversationIdle: !existingBinding || currentNow - existingBinding.updatedAt > FAST_ROUTE_IDLE_MS
      }).finally(() =>
        this.preparingRequestIds.delete(record.requestId)
      )
    }
  }

  private buildRequestRecord(
    msg: FeishuIncomingMessage, decision: DispatchDecision, bot: BotProfile, ownerState: OwnerPairingState, currentNow: number
  ): { conv: ReturnType<typeof buildConversationKey>; timeoutMs: number; record: BridgeRequestRecord } {
    const timeoutMs = this.reliable.timeout(bot.id)
    const conv = buildConversationKey({
      domain: bot.domain, botId: bot.id, appId: bot.appId, targetBot: decision.targetBot,
      chatId: msg.chatId, chatType: msg.chatType, threadId: msg.threadId, rootId: msg.rootId, messageId: msg.messageId
    })
    const ownerDm = ownerDmTargetFor(msg, bot.groupReplyMode, ownerState)
    return {
      conv, timeoutMs,
      record: {
        requestId: `req_${randomUUID()}`, botId: bot.id, appId: bot.appId, tenantAppScope: conv.tenantAppScope,
        messageId: msg.messageId, chatId: msg.chatId, chatType: msg.chatType,
        ...(msg.rootId !== undefined ? { rootId: msg.rootId } : {}),
        ...(msg.parentId !== undefined ? { parentId: msg.parentId } : {}),
        ...(msg.threadId !== undefined ? { threadId: msg.threadId } : {}),
        conversationKey: conv.conversationKey, senderOpenId: msg.senderOpenId,
        senderName: decision.identity?.label || msg.senderName?.trim() || ownerState.ownerName || 'Owner', rawText: msg.text,
        ...(decision.identity ? { senderRole: decision.identity.role, senderLabel: decision.identity.label } : {}),
        promptText: decision.promptText, targetBot: decision.targetBot, status: 'received' as const,
        ...(ownerDm !== undefined ? { ownerDm } : {}), progressHistory: [],
        ...(msg.chatType === 'group' && msg.senderType === 'user' && !msg.inferredSender && msg.senderOpenId === ownerState.ownerOpenId &&
          bot.groupReplyMode !== 'owner-dm' && this.reliable.ledger.limit(bot, msg.chatId) && this.env.getSettings().enableGroupRelay !== false
          ? { relayBinding: this.reliable.ledger.binding(bot), relayPath: [bot.appId], relayDepth: 0,
              ...(bot.enableNeedsYou && decision.targetBot === bot.targetBot
                ? { decisionSince: bot.needsYouSince, ...this.reliable.topicDecisions.initial(bot, msg.chatId) } : {}) } : {}),
        createdAt: currentNow, updatedAt: currentNow, deadlineAt: currentNow + CONTEXT_LIMITS.timeoutMs + timeoutMs
      }
    }
  }

  private async markDispatchedLocked(requestId: string, timeoutMs: number, dispatchedAt: number): Promise<void> {
    const reliable = this.env.store.peekRequest(requestId)?.relayBinding
    const row = await this.env.store.updateRequest(requestId, (cur) => ({
      ...cur, status: 'dispatched', dispatchedAt: cur.dispatchedAt ?? dispatchedAt,
      deadlineAt: Math.max(cur.dispatchedAt ?? dispatchedAt, (reliable || this.reliable.ledger.timeout(cur.botId))
        ? cur.progressHistory.at(-1)?.at ?? 0 : 0) + timeoutMs, updatedAt: this.env.now()
    }), { flush: !!reliable })
    this.scheduleTimeout(requestId, row ? row.deadlineAt - this.env.now() : timeoutMs)
    this.preparingRequestIds.delete(requestId)
    await this.advanceAttachmentCursor(this.env.store.peekRequest(requestId))
  }

  private attachmentCursorScope(record: BridgeRequestRecord, threadId: string): string {
    return JSON.stringify([record.botId, record.tenantAppScope, record.chatId, threadId])
  }

  private async advanceAttachmentCursor(record?: Readonly<BridgeRequestRecord>): Promise<void> {
    if (record?.attachmentSourceThreadId && record.attachmentCollectionComplete && record.attachmentSourceTimeMs !== undefined) {
      await this.env.store.advanceAttachmentCursor(this.attachmentCursorScope(record, record.attachmentSourceThreadId), record.attachmentSourceTimeMs)
    }
  }

  private async prepareAndDispatch(input: {
    msg: FeishuIncomingMessage; decision: DispatchDecision; record: BridgeRequestRecord
    bot: BotProfile; client: FeishuClient | null; timeoutMs: number; currentNow: number; conversationIdle: boolean
  }): Promise<IncomingResult> {
    if (input.bot.enableAttachments && input.msg.threadId) {
      return this.withAttachmentThreadLock(JSON.stringify([input.bot.id, input.bot.appId, input.msg.chatId, input.msg.threadId]), () => this.prepareAndDispatchReady(input))
    }
    return this.prepareAndDispatchReady(input)
  }

  private async prepareAndDispatchReady(input: {
    msg: FeishuIncomingMessage; decision: DispatchDecision; record: BridgeRequestRecord
    bot: BotProfile; client: FeishuClient | null; timeoutMs: number; currentNow: number; conversationIdle: boolean
  }): Promise<IncomingResult> {
    const { msg, decision, record, bot, client, timeoutMs, currentNow, conversationIdle } = input
    const { requestId, targetBot, ownerDm } = record

    let promptForBot = decision.identity && decision.identity.role !== 'owner' ? neutralizeMemberText(decision.promptText) : decision.promptText
    if (client) {
      await this.withRequestLock(requestId, async () => {
        if (this.isSettled(requestId)) return
        const card = buildRecordCard(record, bot, { stage: 'received' })
        try {
          if (ownerDm) {
            const sent = await sendOwnerDmCard(client, ownerDm, card, requestId, this.env.log)
            await this.env.store.updateRequest(requestId, (cur) => ({ ...cur, progressMessageId: sent.messageId || cur.progressMessageId, updatedAt: this.env.now() }))
          } else {
            const rxPromise = client.addReaction(msg.messageId, 'OnIt').catch(() => null)
            this.pendingReactions.set(requestId, rxPromise)
            this.trackBackground(
              rxPromise.then((rxId) => rxId ? this.env.store.updateRequest(requestId, (cur) => (cur.reactionId ? cur : { ...cur, reactionId: rxId })).catch(() => undefined) : undefined)
                .finally(() => { if (this.pendingReactions.get(requestId) === rxPromise) this.pendingReactions.delete(requestId) })
            )
            const reply = await client.replyCard({ messageId: msg.messageId, card, replyInThread: decision.replyInThreadPreferred, ...(record.topicSession ? { strictThread: true } : {}), uuid: requestId })
            const threadId = record.topicSession && !msg.threadId && reply.repliedInThread && !reply.threadId && reply.messageId
              ? await this.topics.resolveThread(client, msg.chatId, reply.messageId, AbortSignal.timeout(2000)).catch(() => undefined)
              : reply.threadId
            await this.env.store.updateRequest(requestId, (cur) => ({
              ...cur, progressMessageId: reply.messageId || cur.progressMessageId,
              threadId: cur.topicSession ? cur.threadId ?? threadId : threadId ?? cur.threadId, repliedInThread: reply.repliedInThread, updatedAt: this.env.now()
            }))
          }
        } catch (err) { this.env.log(`initial card failed for ${requestId}: ${errText(err)}`) }
      })

      if (!record.topicSession && record.decisionTopic && !msg.threadId) {
        const updated = this.env.store.getRequest(requestId)
        if (updated) await this.env.store.bindTopic(updated)
      }
      if (record.topicSession) {
        const updated = this.env.store.getRequest(requestId) ?? record
        if (!msg.threadId && updated.repliedInThread !== false) {
          await this.reliable.ledger.takeOver(updated, msg.createTimeMs).catch(() => this.env.log('Topic handler update failed'))
        }
        if (msg.mentions.length && updated.repliedInThread !== false) await this.topics.readable(bot, updated, client)
        await this.env.store.bindTopic(updated).catch(() => this.env.log('Topic binding update failed'))
      }
      const context = await buildMessageContext({ client, msg, verifyTopicQuote: !!record.topicSession && !!msg.threadId,
        ownerOpenId: this.env.store.peekOwnerState(bot.id).ownerOpenId, roster: rosterLabels(bot, msg.chatId), log: this.env.log })
      const prepared = preparePromptWithContext({
        promptText: decision.promptText,
        ctx: context,
        isBareMergeForward: msg.messageType === 'merge_forward',
        requestId,
        identity: decision.identity
      })
      promptForBot = prepared.prompt
      if (prepared.lazyContext) this.storeLazyContext(requestId, prepared.lazyContext)
    }

    if (await this.withRequestLock(requestId, async () => this.isSettled(requestId))) {
      this.lazyContexts.delete(requestId)
      return { handled: true, reason: 'already_settled', requestId }
    }

    let hasAttachments = false
    if (bot.enableAttachments && client) {
      if (!this.authorizeAttachments(record)) {
        await this.transitionTerminal(requestId, 'failed', () => ({ errorMessage: '附件请求授权已失效' }))
        return { handled: true, reason: 'attachment_forbidden', requestId }
      }
      const after = msg.threadId ? this.env.store.getAttachmentCursor(this.attachmentCursorScope(record, msg.threadId)) : 0
      const collected = await collectAttachments({ msg, client, owner: record.senderOpenId === this.env.store.peekOwnerState(bot.id).ownerOpenId, after, lookbackMinutes: bot.attachmentLookbackMinutes, log: this.env.log })
      if (!this.authorizeAttachments(record)) {
        await this.transitionTerminal(requestId, 'failed', () => ({ errorMessage: '附件请求授权已失效' }))
        return { handled: true, reason: 'attachment_forbidden', requestId }
      }
      await this.env.store.updateRequest(requestId, (current) => ({
        ...current, attachments: collected.refs, attachmentSourceThreadId: msg.threadId,
        attachmentSourceTimeMs: msg.createTimeMs, attachmentCollectionComplete: !collected.incomplete
      }))
      hasAttachments = collected.refs.length > 0
      const hint = collected.historyUnavailable ? 'history_unavailable' : !collected.refs.length && !collected.incomplete && asksAboutAttachments(decision.promptText) ? 'missing' : undefined
      const manifest = attachmentManifest(requestId, collected.refs, collected.incomplete, collected.truncated, hint)
      if (manifest) promptForBot += `\n${manifest}`
    }

    if (await this.withRequestLock(requestId, async () => this.isSettled(requestId))) return { handled: true, reason: 'already_settled', requestId }

    const fastUrl = bot.fastWebhookUrl?.trim() ?? ''
    const fastEligible = Boolean(
      !(msg.chatType === 'group' && bot.groupWebhookUrl?.trim()) &&
      // The fast Webhook may belong to another Orca Bot, which could fetch neither attachments nor a long quote.
      !record.topicSession && fastUrl && !hasAttachments && !this.lazyContexts.has(requestId) && !decision.routeExplicit && (msg.messageType === 'merge_forward' || (conversationIdle && isLightweightTextMessage(msg, decision.promptText)))
    )
    // Nobody knows which bot runs the fast route, so the request must stop counting as the main bot's. If that cannot be saved, the main bot runs it.
    const useFastRoute = fastEligible && await this.env.store.updateRequest(requestId, (cur) => ({ ...cur, targetBotId: null }), { flush: true }).then(Boolean, () => false)
    const latest = this.env.store.getRequest(requestId) ?? record
    const registration = latest.decisionSince && !useFastRoute ? await this.reliable.topicDecisions.instruction(latest) : ''
    if (this.isSettled(requestId)) return { handled: true, reason: 'already_settled', requestId }
    if (latest.topicSession) {
      const current = this.env.store.getBot(bot.id)
      if (!current || !this.reliable.ledger.sessionAuthorized(latest, current) || this.env.getClient(bot.id) !== client) {
        await this.transitionTerminal(requestId, 'failed', () => ({ errorMessage: '话题授权已失效' }))
        return { handled: true, reason: 'topic_forbidden', requestId }
      }
    }
    if (latest.relayBinding && !latest.topicSession) await this.reliable.ledger.observe(latest, bot)
    const withRelay = attachGroupRelayPromptContext({
      record: latest,
      sourceBot: bot,
      sourceOwnerState: this.env.store.peekOwnerState(bot.id),
      promptBody: topicPrompt(latest, promptForBot),
      settings: this.env.getSettings(),
      env: this.relayLookupEnv()
    })
    if (registration) withRelay.text = registration + withRelay.text
    const dispatchRes = await this.env.dispatcher.dispatch({
      target_bot: targetBot, chat_type: msg.chatType, sender_name: displaySenderName(record.senderName),
      ...memberPayload(decision.identity),
      thread_id: latest.topicSession || registration ? latest.threadId : msg.threadId, message_id: msg.messageId, received_at: new Date(currentNow).toISOString(),
      ...(withRelay.relay ? { relay: withRelay.relay } : {}),
      conversation_key: record.conversationKey, request_id: requestId, text: decision.identity ? `${senderHeader(decision.identity)}\n${withRelay.text}` : withRelay.text
    }, { webhookUrl: useFastRoute ? fastUrl : decision.webhookUrl, ...(msg.chatType === 'group' && this.reliable.ledger.session(bot, msg.chatId) ? { retryRejectedOnly: true } : {}) })

    if (!dispatchRes.accepted) {
      return this.withRequestLock(requestId, async (): Promise<IncomingResult> => {
        const current = this.env.store.getRequest(requestId)
        if (!current || current.outcome || current.status === 'posted') return { handled: true, reason: 'already_settled', requestId }
        if (current.status === 'dispatched' || current.progressHistory.length > 0) {
          await this.markDispatchedLocked(requestId, timeoutMs, current.dispatchedAt ?? this.env.now())
          this.env.emitSnapshot()
          return { handled: true, reason: 'dispatched', requestId }
        }
        await this.transitionTerminalLocked(requestId, 'failed', () => ({ errorMessage: dispatchRes.error ?? 'Dispatch to Orca Bot failed' }))
        return { handled: true, reason: 'dispatch_failed', requestId }
      })
    }

    const dispatchedAt = this.env.now()
    await this.withRequestLock(requestId, async () => {
      if (!this.isSettled(requestId)) await this.markDispatchedLocked(requestId, timeoutMs, dispatchedAt)
      else await this.advanceAttachmentCursor(this.env.store.peekRequest(requestId))
    })
    this.env.emitSnapshot()
    return { handled: true, reason: 'dispatched', requestId }
  }

  async handleBotProgress(input: { requestId: string; text: string; stage?: string }): Promise<CallbackOutcome> {
    await this.env.store.load()
    await this.reliable.ledger.load()
    const result = await this.withRequestLock(input.requestId, async (): Promise<CallbackOutcome> => {
      const existing = this.env.store.getRequest(input.requestId)
      if (!existing || existing.kind === 'notify') return { ok: false, code: 'not_found', message: `Unknown request_id: ${input.requestId}` }
      if (existing.status === 'posted' || existing.outcome || !this.reliable.ledger.canRespond(input.requestId)) return alreadySettledOutcome(existing)

      const auth = authorizeRecordDelivery(this.deliveryEnv(), existing)
      if (!auth.ok) return { ok: false, code: 'forbidden', message: auth.message }

      const at = this.env.now()
      const extend = !!existing.relayBinding || !!this.reliable.ledger.timeout(existing.botId)
      const updated = await this.env.store.updateRequest(input.requestId, (cur) => ({
        ...cur, ...(extend ? { deadlineAt: at + this.reliable.timeout(existing.botId) } : {}),
        status: 'dispatched', progressHistory: [...cur.progressHistory, { at, stage: input.stage, text: input.text }], updatedAt: at
      }), { flush: extend })
      if (extend && updated) this.scheduleTimeout(input.requestId, updated.deadlineAt - at)
      const client = this.env.getClient(existing.botId)
      const blockedGroupPatch = existing.chatType === 'group' && auth.bot.groupReplyMode === 'owner-dm' && !existing.ownerDm
      if (updated?.progressMessageId && client && !blockedGroupPatch) {
        const card = buildRecordCard(updated, auth.bot, { stage: 'processing', progressHistory: updated.progressHistory })
        await client.patchCard(updated.progressMessageId, card).catch((err) => this.env.log(`patch progress card failed for ${updated.requestId}: ${errText(err)}`))
      }
      return { ok: true }
    })
    if (result.ok) {
      await this.reliable.acknowledge(input.requestId)
      this.env.emitSnapshot()
    }
    return result
  }

  async handleBotComplete(input: {
    requestId: string
    answer: string
    type?: 'text'
    relayTo?: unknown
    relayPrompt?: string
  }): Promise<CallbackOutcome> {
    await this.env.store.load()
    await this.reliable.ledger.load()
    const beforeSettle = this.env.store.peekRequest(input.requestId)
    if (beforeSettle?.relayBinding) {
      const prepared = await this.withRequestLock(input.requestId, async (): Promise<CallbackOutcome> => {
        const row = this.env.store.getRequest(input.requestId)
        const bot = row && this.env.store.getBot(row.botId)
        if (!row || !bot) return { ok: false, code: 'not_found' }
        if (!this.reliable.ledger.canRespond(row.requestId)) return alreadySettledOutcome(row)
        return this.reliable.prepare(row, bot, input)
      })
      if (!prepared.ok) return prepared
      const result = await this.reliable.run(input.requestId)
      await this.reliable.acknowledge(input.requestId)
      if (input.relayTo !== undefined && !prepared.relay) return { ok: true, relay: result }
      if (!result.ok) return { ok: false, code: result.code === 'relay_unauthorized' ? 'forbidden' : 'delivery_failed', message: result.message }
      return { ...prepared, ...('delivery' in result && result.delivery === 'new_message' ? { delivery: 'new_message' as const } : {}) }
    }
    const rootPromptHint = (() => {
      if (!beforeSettle) return undefined
      const rootRec =
        beforeSettle.rootRequestId && beforeSettle.rootRequestId !== beforeSettle.requestId
          ? this.env.store.peekRequest(beforeSettle.rootRequestId)
          : beforeSettle
      return rootRec?.promptText || beforeSettle.promptText
    })()

    const outcome = await this.transitionTerminal(input.requestId, 'completed', () => ({ finalAnswer: input.answer, finalReplyType: input.type }))
    if (!outcome.ok || input.relayTo === undefined) return outcome

    const settled = this.env.store.peekRequest(input.requestId)
    if (settled?.deliveredLate) {
      const relay: RelayCallbackResult = {
        ok: false,
        code: 'relay_skipped_late',
        message: '请求已超时后迟到送达，不自动触发群聊接力。'
      }
      await this.env.store
        .updateRequest(input.requestId, (cur) => ({ ...cur, relayError: relay.message, updatedAt: this.env.now() }))
        .catch(() => undefined)
      this.env.emitSnapshot()
      return { ...outcome, relay }
    }

    const relay = await this.executeGroupRelay({
      sourceRequestId: input.requestId,
      previousAnswer: input.answer,
      rawTo: input.relayTo,
      handoffPrompt: input.relayPrompt,
      rootPromptHint
    })
    return { ...outcome, relay }
  }

  private async executeGroupRelay(input: {
    sourceRequestId: string
    previousAnswer: string
    rawTo: unknown
    handoffPrompt?: string
    rootPromptHint?: string
  }): Promise<RelayCallbackResult> {
    const setup = await this.withRequestLock(input.sourceRequestId, async () => {
      const sourceRecord = this.env.store.getRequest(input.sourceRequestId)
      if (!sourceRecord || sourceRecord.kind === 'notify') {
        return { ok: false as const, result: { ok: false, code: 'not_found', message: `Unknown request_id: ${input.sourceRequestId}` } }
      }
      const sourceBot = this.env.store.getBot(sourceRecord.botId)
      if (!sourceBot) {
        const result: RelayCallbackResult = { ok: false, code: 'relay_unauthorized', message: '来源机器人不存在，无法接力。' }
        return { ok: false as const, result }
      }
      const sourceOwnerState = this.env.store.getOwnerState(sourceBot.id)
      const validation = validateGroupRelayRequest({
        sourceRecord,
        sourceBot,
        sourceOwnerState,
        rawTo: input.rawTo,
        settings: this.env.getSettings(),
        env: this.relayLookupEnv()
      })
      if (!validation.ok) {
        this.env.log(`group relay rejected for ${sourceRecord.requestId} (${validation.code}): ${validation.message}`)
        await this.env.store
          .updateRequest(sourceRecord.requestId, (cur) => ({ ...cur, relayError: validation.message, updatedAt: this.env.now() }))
          .catch(() => undefined)
        this.env.emitSnapshot()
        return { ok: false as const, result: { ok: false, code: validation.code, message: validation.message } }
      }

      const currentNow = this.env.now()
      const timeoutMs = this.reliable.timeout(validation.targetBot.id)
      const anchorMessageId = sourceRecord.replyMessageId || sourceRecord.messageId
      const { targetBot, targetOwnerState, targetRouteName, targetWebhookUrl, nextDepth, maxRounds, rootRequestId, nextChain } = validation
      const conv = buildConversationKey({
        domain: targetBot.domain,
        botId: targetBot.id,
        appId: targetBot.appId,
        targetBot: targetRouteName,
        chatId: sourceRecord.chatId,
        chatType: 'group',
        threadId: sourceRecord.threadId,
        rootId: sourceRecord.rootId ?? sourceRecord.messageId,
        messageId: anchorMessageId
      })
      const handoffSummary = (input.handoffPrompt ?? '').trim() || '请基于上一位机器人的群聊回复继续接力处理。'
      const relayRecord: BridgeRequestRecord = {
        requestId: `req_${randomUUID()}`,
        botId: targetBot.id,
        appId: targetBot.appId,
        tenantAppScope: conv.tenantAppScope,
        messageId: anchorMessageId,
        chatId: sourceRecord.chatId,
        chatType: 'group',
        rootId: sourceRecord.rootId ?? sourceRecord.messageId,
        parentId: anchorMessageId,
        ...(sourceRecord.threadId !== undefined ? { threadId: sourceRecord.threadId } : {}),
        conversationKey: conv.conversationKey,
        senderOpenId: targetOwnerState.ownerOpenId!,
        senderName: displaySenderName(sourceRecord.senderName),
        ...(targetBot.enableMemberAccess ? { senderRole: 'owner' as const, senderLabel: resolveMemberIdentity({ senderOpenId: targetOwnerState.ownerOpenId!, ownerOpenId: targetOwnerState.ownerOpenId, ownerName: targetOwnerState.ownerName })!.label } : {}),
        rawText: handoffSummary,
        promptText: handoffSummary,
        targetBot: targetRouteName,
        targetBotId: await this.env.identity.idOf(targetRouteName),
        status: 'received',
        progressHistory: [],
        rootRequestId,
        ...(sourceRecord.topicSession ? { topicSession: this.reliable.ledger.relaySession(sourceRecord, targetBot) } : {}),
        relayParentRequestId: sourceRecord.requestId,
        relayDepth: nextDepth,
        relayMaxRounds: maxRounds,
        relayChain: nextChain,
        relayFromBotId: sourceBot.id,
        relayFromBotName: sourceBot.name,
        createdAt: currentNow,
        updatedAt: currentNow,
        deadlineAt: currentNow + timeoutMs
      }

      this.preparingRequestIds.add(relayRecord.requestId)
      try {
        await this.env.store.saveRequest(relayRecord)
      } catch (err) {
        this.preparingRequestIds.delete(relayRecord.requestId)
        const msg = `保存接力请求失败：${errText(err)}`
        this.env.log(`group relay saveRequest failed for ${sourceRecord.requestId}: ${errText(err)}`)
        return { ok: false as const, result: { ok: false, code: 'relay_save_failed', message: msg } }
      }

      await this.env.store
        .updateRequest(sourceRecord.requestId, (cur) => ({
          ...cur,
          rootRequestId: cur.rootRequestId ?? rootRequestId,
          relayChain: cur.relayChain ?? [sourceBot.name],
          relayToBotName: targetBot.name,
          relayToRequestId: relayRecord.requestId,
          relayError: undefined,
          updatedAt: currentNow
        }))
        .catch(() => undefined)

      const existingBinding = this.env.store.getBinding(conv.conversationKey)
      await this.env.store
        .upsertBinding({
          conversationKey: conv.conversationKey,
          botId: targetBot.id,
          appId: targetBot.appId,
          tenantAppScope: conv.tenantAppScope,
          chatId: sourceRecord.chatId,
          chatType: 'group',
          threadOrRootId: conv.threadOrRootId,
          targetBot: targetRouteName,
          ...(relayRecord.topicSession ? { topicSession: true } : {}),
          lastRequestId: relayRecord.requestId,
          lastMessageId: anchorMessageId,
          createdAt: existingBinding?.createdAt ?? currentNow,
          updatedAt: currentNow
        })
        .catch((err) => this.env.log(`relay binding update failed for ${relayRecord.requestId}: ${errText(err)}`))

      this.scheduleTimeout(relayRecord.requestId, timeoutMs)
      this.env.emitSnapshot()
      return {
        ok: true as const,
        sourceRecord,
        sourceBot,
        targetBot,
        targetOwnerState,
        targetRouteName,
        targetWebhookUrl,
        relayRecord,
        anchorMessageId,
        timeoutMs,
        currentNow,
        nextDepth,
        maxRounds,
        rootRequestId,
        nextChain
      }
    })

    if (!setup.ok) return setup.result

    const {
      sourceRecord,
      sourceBot,
      targetBot,
      targetOwnerState,
      targetRouteName,
      targetWebhookUrl,
      relayRecord,
      anchorMessageId,
      timeoutMs,
      currentNow,
      nextDepth,
      maxRounds,
      rootRequestId,
      nextChain
    } = setup

    const meta = {
      request_id: relayRecord.requestId,
      root_request_id: rootRequestId,
      target_bot: targetRouteName,
      bot_name: targetBot.name,
      relay_depth: nextDepth,
      max_rounds: maxRounds,
      relay_chain: nextChain
    }

    try {
      const targetClient = this.env.getClient(targetBot.id)
      if (!targetClient || targetClient.getStatus().state !== 'connected') {
        const msg = `目标机器人（${targetBot.name}）已离线，无法向群内发送接力进度卡。`
        await this.abortRelayBeforeDispatch(sourceRecord.requestId, relayRecord.requestId, msg)
        return { ok: false, code: 'relay_target_offline', message: msg, ...meta }
      }

      const initialCard = buildRecordCard(relayRecord, targetBot, { stage: 'received' })
      let sentReply: FeishuReplyResult
      try {
        sentReply = await postNewCard(
          targetClient,
          { chatId: relayRecord.chatId, anchorMessageId, replyInThread: topicReply(sourceRecord), strictThread: !!relayRecord.topicSession },
          initialCard,
          relayRecord.requestId,
          this.env.log
        )
        if (!sentReply.messageId) throw new Error('Feishu returned no message_id')
      } catch (err) {
        const detail = errText(err)
        const msg = `目标机器人（${targetBot.name}）无法向该群发送消息（可能未加入群聊或缺少权限）：${detail}`
        this.env.log(`group relay initial card failed for ${relayRecord.requestId}: ${detail}`)
        await this.abortRelayBeforeDispatch(sourceRecord.requestId, relayRecord.requestId, msg)
        return { ok: false, code: 'relay_feishu_send_failed', message: msg, ...meta }
      }

      await this.withRequestLock(relayRecord.requestId, async () => {
        if (this.isSettled(relayRecord.requestId)) return
        await this.env.store.updateRequest(relayRecord.requestId, (cur) => ({
          ...cur,
          progressMessageId: sentReply.messageId,
          threadId: cur.topicSession ? cur.threadId ?? sentReply.threadId : sentReply.threadId ?? cur.threadId,
          repliedInThread: cur.topicSession && sourceRecord.repliedInThread === false ? false : sentReply.repliedInThread,
          updatedAt: this.env.now()
        }))
      })

      const promptBody = buildRelayHandoffPrompt({
        rootPrompt: targetBot.enableMemberAccess && input.rootPromptHint ? neutralizeMemberText(input.rootPromptHint) : input.rootPromptHint,
        fromBotName: targetBot.enableMemberAccess ? neutralizeMemberText(sourceBot.name) : sourceBot.name,
        previousAnswer: targetBot.enableMemberAccess ? neutralizeMemberText(input.previousAnswer) : input.previousAnswer,
        previousRequestId: sourceRecord.requestId,
        handoffTask: targetBot.enableMemberAccess && input.handoffPrompt ? neutralizeMemberText(input.handoffPrompt) : input.handoffPrompt
      })
      const updated = this.env.store.getRequest(relayRecord.requestId) ?? relayRecord
      if (updated.topicSession) {
        await this.env.store.bindTopic(updated)
        if (updated.repliedInThread !== false) await this.topics.readable(targetBot, updated, targetClient)
        if (this.isSettled(updated.requestId)) return { ok: false, code: 'already_settled', ...meta }
      }
      const withRelay = attachGroupRelayPromptContext({
        record: updated,
        sourceBot: targetBot,
        sourceOwnerState: targetOwnerState,
        promptBody: topicPrompt(updated, promptBody),
        settings: this.env.getSettings(),
        env: this.relayLookupEnv()
      })

      const dispatchRes = await this.env.dispatcher.dispatch(
        {
          target_bot: targetRouteName,
          chat_type: 'group',
          sender_name: displaySenderName(relayRecord.senderName),
          ...memberPayload(relayRecord.senderRole ? { role: relayRecord.senderRole, label: relayRecord.senderLabel! } : undefined),
          thread_id: updated.threadId,
          message_id: anchorMessageId,
          received_at: new Date(currentNow).toISOString(),
          ...(withRelay.relay ? { relay: withRelay.relay } : {}),
          conversation_key: relayRecord.conversationKey,
          request_id: relayRecord.requestId,
          text: relayRecord.senderRole ? `${senderHeader({ role: relayRecord.senderRole, label: relayRecord.senderLabel! })}\n${withRelay.text}` : withRelay.text
        },
        { webhookUrl: targetWebhookUrl, ...(updated.topicSession ? { retryRejectedOnly: true } : {}) }
      )

      if (!dispatchRes.accepted) {
        const failOutcome = await this.withRequestLock(relayRecord.requestId, async () => {
          const current = this.env.store.getRequest(relayRecord.requestId)
          if (!current || current.outcome || current.status === 'posted') return { alreadyDispatched: true as const }
          if (current.status === 'dispatched' || current.progressHistory.length > 0) {
            await this.markDispatchedLocked(relayRecord.requestId, timeoutMs, current.dispatchedAt ?? this.env.now())
            this.env.emitSnapshot()
            return { alreadyDispatched: true as const }
          }
          const errMsg = dispatchRes.error ?? `派发接力任务给 ${targetBot.name} 失败`
          await this.transitionTerminalLocked(relayRecord.requestId, 'failed', () => ({ errorMessage: errMsg }))
          return { alreadyDispatched: false as const, errMsg }
        })
        if (!failOutcome.alreadyDispatched) {
          await this.env.store
            .updateRequest(sourceRecord.requestId, (cur) => ({ ...cur, relayError: failOutcome.errMsg, updatedAt: this.env.now() }))
            .catch(() => undefined)
          this.env.emitSnapshot()
          return { ok: false, code: 'relay_dispatch_failed', message: failOutcome.errMsg, ...meta }
        }
      } else {
        const dispatchedAt = this.env.now()
        await this.withRequestLock(relayRecord.requestId, async () => {
          if (!this.isSettled(relayRecord.requestId)) await this.markDispatchedLocked(relayRecord.requestId, timeoutMs, dispatchedAt)
        })
        this.env.emitSnapshot()
      }

      if (updated.topicSession) {
        await this.reliable.ledger.takeOver(updated).catch(() => this.env.log('Relay handler update skipped'))
      }
      this.env.log(
        `group relay dispatched: ${sourceBot.name} (${sourceRecord.requestId}) -> ${targetBot.name} (${relayRecord.requestId}) ` +
          `[depth=${nextDepth}/${maxRounds}, root=${rootRequestId}, chain=${nextChain.join(' -> ')}]`
      )
      return { ok: true, ...meta }
    } finally {
      this.preparingRequestIds.delete(relayRecord.requestId)
    }
  }

  private async abortRelayBeforeDispatch(sourceRequestId: string, relayRequestId: string, errorMessage: string): Promise<void> {
    await this.withRequestLock(relayRequestId, async () => {
      this.clearTimer(relayRequestId)
      const at = this.env.now()
      await this.env.store
        .updateRequest(relayRequestId, (cur) => ({
          ...cur,
          status: 'posted',
          outcome: 'failed',
          errorMessage,
          deliveryError: errorMessage,
          deliveryBlocked: true,
          completedAt: at,
          postedAt: at,
          updatedAt: at
        }))
        .catch(() => undefined)
    })
    await this.env.store
      .updateRequest(sourceRequestId, (cur) => ({ ...cur, relayError: errorMessage, updatedAt: this.env.now() }))
      .catch(() => undefined)
    this.env.emitSnapshot()
  }

  async handleBotFail(input: { requestId: string; error: string }): Promise<CallbackOutcome> {
    await this.env.store.load()
    await this.reliable.ledger.load()
    if (!this.reliable.ledger.canRespond(input.requestId)) return { ok: false, code: 'already_settled' }
    const result = await this.transitionTerminal(input.requestId, 'failed', () => ({ errorMessage: input.error }))
    if (result.ok) await this.reliable.acknowledge(input.requestId)
    return result
  }

  handleBotNotify = (input: { conversationKey: string; text: string }): Promise<CallbackOutcome> =>
    deliverBotNotify(this.deliveryEnv(), input)

  async handleBotMessage(input: OutboundMessageInput): Promise<CallbackOutcome> {
    await this.env.store.load()
    const deliver = () => deliverOutboundMessage(this.deliveryEnv(), input)
    return input.requestId ? this.withRequestLock(input.requestId, deliver) : deliver()
  }

  /**
   * Full relay answer, cleaned exactly like the inlined head in the handoff prompt. The relay record's own parent link
   * also counts, so the pointer still resolves when saving `relayToRequestId` on the source failed. The policy used at
   * dispatch (recorded as `senderRole`) is a floor: later bot settings may tighten the cleaning, never loosen it.
   */
  private relayAnswerContext(source: Readonly<BridgeRequestRecord>): string | undefined {
    if (!source.finalAnswer) return undefined
    const relay = (source.relayToRequestId ? this.env.store.peekRequest(source.relayToRequestId) : undefined) ??
      this.env.store.peekAllRequests().find((r) => r.relayParentRequestId === source.requestId)
    if (!relay && !source.relayToRequestId) return undefined
    const targetBot = relay && this.env.store.getBot(relay.botId)
    const strict = !relay || !targetBot || Boolean(relay.senderRole) || targetBot.enableMemberAccess === true
    return neutralizeRelayText(strict ? neutralizeMemberText(source.finalAnswer) : source.finalAnswer)
  }

  /** The bot id of a record, settling a pending one for good as soon as the evidence allows it. */
  private async executorOf(record: Readonly<BridgeRequestRecord>): Promise<string | null> {
    const pending = record.targetBotId
    if (!pending || typeof pending === 'string') return pending ?? null
    const id = await this.env.identity.settle(pending)
    if (!id) return null
    const saved = await this.env.store.updateRequest(record.requestId, (cur) => cur.targetBotId && typeof cur.targetBotId === 'object' ? { ...cur, targetBotId: id } : cur)
    return saved?.targetBotId === id ? id : null
  }

  /** The record if the caller's bot executes it, or (`peer`) was handed its answer through a relay. */
  private async ownedRequest(input: { requestId: string; session: string | null }): Promise<{ denied: CallbackOutcome } | { record: Readonly<BridgeRequestRecord>; peer: boolean }> {
    const caller = await this.env.identity.botOf(input.session)
    if (!caller) return { denied: callerUnverified() }
    await this.env.store.load()
    const record = this.env.store.peekRequest(input.requestId)
    // Older records lack the id. Their name or prompt cannot prove who ran them, so nobody owns them.
    if (!record || record.kind === 'notify' || record.targetBotId === undefined) return { denied: requestUnavailable() }
    if (await this.executorOf(record) === caller) return { record, peer: false }
    for (const r of this.env.store.peekAllRequests()) {
      if ((r.relayParentRequestId === record.requestId || r.requestId === record.relayToRequestId) && await this.executorOf(r) === caller) return { record, peer: true }
    }
    return { denied: requestUnavailable() }
  }

  async handleBotContext(input: { requestId: string; session: string | null }): Promise<CallbackOutcome> {
    const owned = await this.ownedRequest(input)
    if ('denied' in owned) return owned.denied
    const { record: req, peer } = owned
    // Relay sources persist their full reply, which the next bot lazily fetches (see buildRelayHandoffPrompt).
    // That bot gets the reply only, never the source request's quotes or topic history.
    let context = (peer ? undefined : this.lazyContexts.get(input.requestId)) ?? this.relayAnswerContext(req)
    if (!peer && req.topicSession && !req.outcome) {
      await this.reliable.ledger.load()
      const auth = authorizeRecordDelivery(this.deliveryEnv(), req)
      if (!auth.ok || !this.reliable.ledger.sessionAuthorized(req, auth.bot)) return { ok: false, code: 'forbidden' }
      const history = await this.topics.history(req, auth.bot)
      if (history === null) return { ok: false, code: 'unavailable', message: '话题历史暂时不可用，请重试 ctx' }
      if (history) context = [context, history].filter(Boolean).join('\n')
    }
    if (!context) {
      return { ok: false, code: 'not_found', error: 'context_not_found', message: `No lazy context found for request_id: ${input.requestId}` }
    }
    const auth = authorizeRecordDelivery(this.deliveryEnv(), req)
    if (!auth.ok) return { ok: false, code: 'forbidden', error: 'forbidden', message: auth.message }
    return { ok: true, request_id: input.requestId, context }
  }

  private authorizeAttachments(record: BridgeRequestRecord): boolean {
    const auth = authorizeRecordDelivery(this.deliveryEnv(), record)
    if (!auth.ok || auth.bot.enableAttachments !== true || auth.bot.appId !== record.appId || this.disposed) return false
    if (record.senderOpenId === auth.ownerState.ownerOpenId) return true
    return record.chatType === 'group' && auth.bot.enableMemberAccess === true && Boolean(resolveMemberIdentity({
      senderOpenId: record.senderOpenId, ownerOpenId: auth.ownerState.ownerOpenId, access: auth.bot.groupAccess?.[record.chatId]
    }))
  }

  async handleBotAttachments(input: { requestId: string; session: string | null }): Promise<CallbackOutcome> {
    const signal = AbortSignal.timeout(ATTACHMENT_DOWNLOAD_TIMEOUT_MS)
    const owned = await this.ownedRequest(input)
    if ('denied' in owned) return owned.denied
    if (owned.peer) return requestUnavailable()
    return this.withAttachmentLock(input.requestId, async () => {
      const record = this.env.store.getRequest(input.requestId)
      if (typeof record?.targetBotId !== 'string') return requestUnavailable()
      if (!this.authorizeAttachments(record)) return { ok: false, code: 'forbidden', message: '附件请求授权已失效或功能未启用' }
      if (record.createdAt <= this.env.now() - ATTACHMENT_RETENTION_MS || !record.attachments?.length) return { ok: false, code: 'not_found', message: '附件请求已过期或没有附件' }
      const client = this.env.getClient(record.botId)
      if (!client) return { ok: false, code: 'unavailable', message: '附件下载连接不可用' }
      try {
        const directory = botDirectory(await this.env.attachmentKey(), record.targetBotId)
        const result = await downloadAttachments({ directory, requestId: record.requestId, refs: record.attachments, client, root: this.env.attachmentDirectory, signal, log: this.env.log,
          authorize: () => this.authorizeAttachments(record) && record.createdAt > this.env.now() - ATTACHMENT_RETENTION_MS })
        return { ok: result.attachments.length > 0, request_id: record.requestId, ...result,
          ...(result.attachments.length ? {} : { code: 'unavailable' as const, message: '附件均未下载成功，请查看 failed 中的逐项原因' }) }
      } catch {
        this.env.log(`attachment download failed for ${record.requestId}: request unavailable`)
        return { ok: false, code: 'unavailable', message: '附件下载失败，请检查文件大小、权限和连接后重试' }
      }
    })
  }

  private findActiveConversationRequests(botId: string, msg: FeishuIncomingMessage): readonly BridgeRequestRecord[] {
    return this.env.store.peekActiveRequests().filter((r) => {
      if (r.botId !== botId || r.kind === 'notify' || r.outcome || r.status === 'posted') return false
      if (r.chatId !== msg.chatId) return false
      if (msg.chatType === 'p2p') return true
      if (r.topicSession && r.repliedInThread !== false && !r.threadId && msg.threadId) return !!msg.rootId && r.rootId === msg.rootId
      return msg.threadId ? r.threadId === msg.threadId : !r.threadId
    })
  }

  private async handleLocalCommand(input: {
    bot: BotProfile
    msg: FeishuIncomingMessage
    decision: LocalCommandDecision
    ownerState: OwnerPairingState
    client: FeishuClient | null
    conn: BotConnectionSnapshot
    currentNow: number
  }): Promise<IncomingResult> {
    const { bot, msg, decision, ownerState, client, conn, currentNow } = input
    const { defaultRoute, routes } = resolveBotRoutes(bot)
    const cmd: LocalCommandName = decision.command
    let title = '指令'
    let markdown = ''

    if (cmd === 'status') {
      title = '运行状态'
      const stateLabel =
        conn.state === 'connected' ? '在线' : conn.state === 'connecting' ? '连接中' : conn.state === 'error' ? '连接异常' : '离线'
      const uptime = conn.state === 'connected' && conn.since > 0 ? formatUptime(currentNow - conn.since) : '-'
      const health = conn.botInfoStatus === 'ok' ? '健康' : conn.botInfoStatus === 'retrying' ? `重试中(${conn.botInfoRetryCount})` : conn.botInfoStatus
      const convActive = this.findActiveConversationRequests(bot.id, msg)
      const botActive = this.env.store.peekActiveRequests().filter((r) => r.botId === bot.id && r.kind !== 'notify' && !r.outcome && r.status !== 'posted')
      const sessionMode = bot.sessionMode === 'new' ? 'new（每次新建会话）' : `${DEFAULT_SESSION_MODE}（热会话复用）`
      markdown = [
        `- **连接状态**：${stateLabel}（在线时长 ${uptime} · 健康度：${health}）`,
        `- **主路由**：\`${defaultRoute.name}\`（Webhook ${defaultRoute.webhookUrl ? '已配置' : '未配置'}）`,
        `- **会话模式**：\`${sessionMode}\``,
        `- **群聊 Webhook**：${bot.groupWebhookUrl?.trim() ? '已配置' : '未配置'}`,
        `- **轻量快路由**：${bot.fastWebhookUrl?.trim() ? '已配置（纯转发摘要、短文本轻消息自动分流）' : '未配置'}`,
        `- **活跃请求**：当前会话 **${convActive.length}** 条 · 本机器人共 **${botActive.length}** 条`
      ].join('\n')
    } else if (cmd === 'bots') {
      title = '可用路由列表'
      const lines = routes.map((r) =>
        `- **\`/${r.name}\`**（${r.isDefault ? '默认主路由' : '次要路由'} · ${r.webhookUrl ? '已配置' : '未配置'}）`
      )
      if (bot.fastWebhookUrl?.trim()) {
        lines.push('- **轻量快模型路由**（`fastWebhookUrl` · 已配置，自动承接纯转发摘要与短文本轻消息）')
      }
      lines.push('', '发送 `/<Bot名> <任务>` 可切换到对应路由（群内需 `@机器人`，含 Owner）。')
      markdown = lines.join('\n')
    } else if (cmd === 'cancel') {
      title = '取消请求'
      const ledger = this.reliable.ledger
      const sameTopic = ledger.topicMatcher(msg, bot)
      const targets = this.findActiveConversationRequests(bot.id, msg).filter(r => !r.relayBinding)
      const seen = new Set(targets.map(r => r.requestId))
      // A new thread can refer to a main-stream request by root alone.
      // The journal may be its only surviving copy after history cleanup.
      for (const r of [...this.env.store.peekAllRequests(), ...ledger.pending().map(e => e.job!.source)]) {
        if (!r.relayBinding || r.relayCancelled || seen.has(r.requestId) || !sameTopic(r)) continue
        if ((r.outcome || r.status === 'posted') && r.outcome !== 'timeout' && !ledger.owns(r.requestId)) continue
        seen.add(r.requestId)
        targets.push(r)
      }
      const cancelledIds: string[] = []
      for (const req of targets) {
        const cancelled = await this.withRequestLock(req.requestId, async () => {
          const cur = this.env.store.getRequest(req.requestId)
          if (req.relayBinding) {
            await ledger.cancel(req.requestId)
            if (!cur) return true
          }
          if (cur?.relayBinding && cur.outcome && (cur.outcome === 'timeout' || this.reliable.ledger.owns(req.requestId))) {
            await this.env.store.updateRequest(req.requestId, r => ({ ...r, relayCancelled: true }), { flush: true })
            return true
          }
          if (!cur || cur.outcome || cur.status === 'posted') return false
          const at = this.env.now()
          this.clearTimer(req.requestId)
          this.lazyContexts.delete(req.requestId)
          const staged = await this.env.store.updateRequest(req.requestId, (r) => ({
            ...r, ...(r.relayBinding ? { relayCancelled: true } : {}), status: 'failed', outcome: 'failed', errorMessage: '已由用户取消', completedAt: at, updatedAt: at
          }))
          if (staged) await deliverTerminalCard(this.deliveryEnv(), staged)
          return true
        })
        if (cancelled) cancelledIds.push(req.requestId)
      }
      if (cancelledIds.length > 0) this.env.emitSnapshot()
      markdown = cancelledIds.length > 0
        ? `已取消当前会话的 **${cancelledIds.length}** 条进行中请求：\n${cancelledIds.map((id) => `- \`${id}\``).join('\n')}`
        : '当前会话没有进行中的请求。'
    } else {
      title = '本地指令帮助'
      markdown = [
        '以下指令在本地直接响应（**0 Token**，不唤醒 LLM）：',
        '- `/status` — 查看连接状态、会话模式与当前活跃请求',
        '- `/bots` — 列出主路由、次要 `/Bot名` 路由与轻量路由',
        '- `/cancel` — 取消当前会话所有进行中的请求',
        '- `/help` — 查看本帮助说明',
        '',
        '路由切换：私聊发 `/<Bot名> <任务>`，白名单群内发 `@机器人 /<Bot名> <任务>`。'
      ].join('\n')
    }

    const uuid = `cmd-${cmd}-${msg.messageId}`.slice(0, 50)
    const privateTarget = ownerDmTargetFor(msg, bot.groupReplyMode, ownerState)
    const card = buildLocalCommandCard({
      botName: bot.name,
      title,
      markdown,
      source: privateTarget ? { chatId: msg.chatId, domain: bot.domain } : undefined
    })

    if (msg.chatType === 'group' && bot.groupReplyMode === 'owner-dm') {
      if (client && privateTarget) {
        await sendOwnerDmCard(client, privateTarget, card, uuid, this.env.log).catch((err) =>
          this.env.log(`owner DM local command card failed: ${errText(err)}`)
        )
      } else {
        this.env.log(`owner-dm mode: suppressed group local command reply (${cmd})`)
      }
    } else if (client) {
      await client.replyCard({ messageId: msg.messageId, card, replyInThread: decision.replyInThreadPreferred, strictThread: msg.chatType === 'group' && !!this.reliable.ledger.session(bot, msg.chatId), uuid })
    }
    return { handled: true, reason: `local_${cmd}` }
  }

  async handleTimeout(requestId: string, checkNow = this.env.now()): Promise<boolean> {
    if (this.disposed) return false
    await this.env.store.load()
    if (this.disposed) return false
    if (this.preparingRequestIds.has(requestId)) {
      this.scheduleTimeout(requestId, PREPARING_TIMEOUT_RETRY_MS)
      return false
    }
    return this.withRequestLock(requestId, async () => {
      const row = this.env.store.peekRequest(requestId)
      if (!row || this.reliable.ledger.owns(requestId)) return false
      if ((row.relayBinding || this.reliable.ledger.timeout(row.botId)) && row.deadlineAt > checkNow) {
        this.scheduleTimeout(requestId, row.deadlineAt - checkNow)
        return false
      }
      const res = await this.transitionTerminalLocked(requestId, 'timeout', () => ({
        errorMessage: `等待 ${row.targetBot} 回调超过 ${this.reliable.timeout(row.botId) / 1000} 秒（request_id: ${requestId}）。若 Bot 稍后回传结果，将以新消息送达。`
      }))
      return res.ok || res.code === 'delivery_failed'
    })
  }

  async sweepTimeouts(nowOverride?: number): Promise<string[]> {
    await this.env.store.load()
    const checkNow = nowOverride ?? this.env.now(), timedOut: string[] = []
    await this.reliable.recover(checkNow)
    for (const req of this.env.store.peekActiveRequests()) {
      if ((req.status === 'received' || req.status === 'dispatched') && req.deadlineAt <= checkNow) {
        if (await this.handleTimeout(req.requestId, checkNow)) timedOut.push(req.requestId)
      }
    }
    return timedOut
  }

  async flushPendingDeliveries(targetBotId?: string): Promise<string[]> {
    await this.env.store.load()
    await this.reliable.recover()
    const delivered: string[] = []
    for (const req of this.env.store.peekActiveRequests()) {
      if (this.reliable.ledger.owns(req.requestId)) continue
      if (!req.outcome || req.denialReason || req.status === 'posted' || req.deliveryBlocked || (targetBotId && req.botId !== targetBotId)) continue
      const res = await this.withRequestLock(req.requestId, async () => {
        const cur = this.env.store.getRequest(req.requestId)
        return cur?.outcome && cur.status !== 'posted' && !cur.deliveryBlocked ? deliverTerminalCard(this.deliveryEnv(), cur) : null
      })
      if (res?.ok) delivered.push(req.requestId)
    }
    if (delivered.length > 0) this.env.emitSnapshot()
    return delivered
  }

  private transitionTerminal(
    requestId: string, outcome: 'completed' | 'failed' | 'timeout',
    detail: (existing: BridgeRequestRecord) => { finalAnswer?: string; finalReplyType?: 'text'; errorMessage?: string }
  ): Promise<CallbackOutcome> {
    return this.withRequestLock(requestId, () => this.transitionTerminalLocked(requestId, outcome, detail))
  }

  private async transitionTerminalLocked(
    requestId: string, outcome: 'completed' | 'failed' | 'timeout',
    detail: (existing: BridgeRequestRecord) => { finalAnswer?: string; finalReplyType?: 'text'; errorMessage?: string },
    relay?: RelayDelivery
  ): Promise<CallbackOutcome> {
    const existing = this.env.store.getRequest(requestId)
    if (!existing || existing.kind === 'notify') return { ok: false, code: 'not_found', message: `Unknown request_id: ${requestId}` }
    const details = detail(existing)
    const bot = this.env.store.getBot(existing.botId)
    if (!bot?.enableOutboundMessages) details.finalReplyType = undefined
    if (relay?.ref && (!bot || relay.ref !== activeRef(bot, this.env.store.getOwnerState(bot.id)))) return retryDone
    // A queued reliable reply must not opt into active delivery on reconnect.
    const active = outcome === 'completed' && bot && (existing.relayBinding ? relay?.ref : bot.enableActiveMessaging) ? {
      answer: details.finalAnswer ?? '', canPatch: existing.status !== 'posted', relay,
      ref: activeRef(bot, this.env.store.getOwnerState(bot.id))
    } : undefined
    const late = existing.outcome === 'timeout' && outcome !== 'timeout' && !existing.deliveredLate
    if (late && !active) {
      return deliverLateResult(this.deliveryEnv(relay), this.lateDeliveries, existing, outcome, details)
    }
    if (!late && (existing.status === 'posted' || existing.outcome)) return alreadySettledOutcome(existing)
    if (active && !this.env.getClient(existing.botId)) return retryDone

    const completedAt = this.env.now(), { finalAnswer, finalReplyType, errorMessage } = details
    const staged = await this.env.store.updateRequest(requestId, (cur) => ({
      ...cur, status: outcome, outcome, finalAnswer: finalAnswer ?? cur.finalAnswer, finalReplyType,
      errorMessage: late ? undefined : errorMessage ?? cur.errorMessage, completedAt, updatedAt: completedAt,
      // Commit the intent before the first network call. Reconnect must never replay a compacted preview.
      ...(active ? { deliveryBlocked: true, deliveryError: uncertainMessage } : {}),
      ...(late ? { deliveredLate: true } : {})
    }))
    if (!staged) return { ok: false, code: 'not_found', message: `Unknown request_id: ${requestId}` }
    const activeResult = active ? await deliverTerminalCard(this.deliveryEnv(relay), staged, active) : undefined
    if (activeResult === retryDone) {
      // Under the request lock, undo only a provably unsent intent. Keep the timer and context.
      await this.env.store.updateRequest(requestId, cur => {
        const restored = { ...cur }
        // Terminal compaction also removes progress. Reaction and usage writes
        // can complete independently while the transport is being acquired.
        for (const key of ['status', 'outcome', 'finalAnswer', 'finalReplyType', 'errorMessage', 'completedAt',
          'updatedAt', 'deliveryBlocked', 'deliveryError', 'progressHistory', ...(late ? ['deliveredLate' as const] : [])] as const) {
          if (key in existing) Object.assign(restored, { [key]: existing[key] })
          else Reflect.deleteProperty(restored, key)
        }
        return restored
      }, { flush: true })
      return retryDone
    }
    this.clearTimer(requestId)
    this.lazyContexts.delete(requestId)
    if (outcome === 'timeout' || outcome === 'failed') {
      this.env.onNotify?.(`Feishu Bots 请求${outcome === 'timeout' ? '超时' : '失败'}`, `${staged.requestId}: ${staged.errorMessage ?? ''}`.slice(0, 140))
    }
    const result = activeResult ?? await deliverTerminalCard(this.deliveryEnv(relay), staged)
    this.env.onRequestSettled?.(requestId)
    this.env.emitSnapshot()
    return result
  }

  private isSettled(requestId: string): boolean {
    const cur = this.env.store.getRequest(requestId)
    return !cur || Boolean(cur.outcome) || cur.status === 'posted'
  }

  private clearTimer(requestId: string): void {
    const t = this.timers.get(requestId)
    if (t) { clearTimeout(t); this.timers.delete(requestId) }
  }

  private scheduleTimeout(requestId: string, delayMs: number): void {
    this.clearTimer(requestId)
    if (this.disposed) return
    this.timers.set(
      requestId,
      unrefTimer(setTimeout(() => {
        this.timers.delete(requestId)
        void this.handleTimeout(requestId).catch((err) => {
          this.env.log(`timeout handling failed for ${requestId}, retrying: ${errText(err)}`)
          if (!this.timers.has(requestId)) this.scheduleTimeout(requestId, TIMEOUT_RETRY_MS)
        })
      }, Math.max(10, delayMs)))
    )
  }
}
