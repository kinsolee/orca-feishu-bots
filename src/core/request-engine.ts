// Request state machine: Phase 1 durable acceptance, Phase 2 context & webhook dispatch,
// Bot progress/complete/fail/notify callbacks, timeout sweeping, and reconnect delivery flush.
import { randomUUID } from 'node:crypto'
import type { CallbackOutcome } from '../bridge/callback-server'
import { buildNoticeCard } from '../feishu/cards'
import { buildMessageContext, composePromptWithContext, CONTEXT_LIMITS } from '../feishu/context'
import type { FeishuClient, FeishuIncomingMessage } from '../feishu/types'
import { maskFeishuId, type BotConnectionSnapshot, type BotProfile, type BridgeRequestRecord, type GlobalSettings, type OwnerPairingState } from '../types'
import { buildConversationKey, evaluateIncomingMessage, parseAllowedChatIds } from './guard'
import {
  alreadySettledOutcome,
  authorizeRecordDelivery,
  buildRecordCard,
  deliverBotNotify,
  deliverLateResult,
  deliverTerminalCard,
  ownerDmTargetFor,
  sendOwnerDmCard,
  type DeliveryEnv
} from './request-flow'
import { resolveBotRoutes } from './routes'
import { displaySenderName, offlineStatus } from './snapshot'
import type { BridgeStore } from './store'
import { createKeyedSerialQueue, errText, unrefTimer } from './utils'
import type { BotDispatcher } from './webhook'

const TIMEOUT_RETRY_MS = 30_000, PREPARING_TIMEOUT_RETRY_MS = 5_000, LAZY_BOT_INFO_WAIT_MS = 1_500

export interface IncomingResult { handled: boolean; reason?: string; requestId?: string }
export interface RequestEngineEnv {
  store: BridgeStore
  dispatcher: BotDispatcher
  getSettings: () => GlobalSettings
  getClient: (botId: string) => FeishuClient | null
  updateClientStatus: (botId: string, status: BotConnectionSnapshot) => void
  serializeGuard: <T>(fn: () => Promise<T>) => Promise<T>
  emitSnapshot: () => void
  onNotify?: (title: string, body: string) => void
  now: () => number
  log: (msg: string) => void
}
type DispatchDecision = Extract<ReturnType<typeof evaluateIncomingMessage>, { action: 'dispatch' }>

export class RequestEngine {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly withRequestLock = createKeyedSerialQueue()
  private readonly preparingRequestIds = new Set<string>()
  private readonly lateDeliveries = new Set<string>()
  private readonly pendingReactions = new Map<string, Promise<string | null>>()
  private readonly backgroundTasks = new Set<Promise<unknown>>()
  private disposed = false

  constructor(private readonly env: RequestEngineEnv) {}

  private trackBackground(task: Promise<unknown>): void {
    this.backgroundTasks.add(task)
    void task.finally(() => this.backgroundTasks.delete(task))
  }

  hasActiveTimer = (requestId: string): boolean => this.timers.has(requestId)

  private deliveryEnv(): DeliveryEnv {
    return {
      store: this.env.store, getBot: (id) => this.env.store.getBot(id), getClient: this.env.getClient,
      emitSnapshot: this.env.emitSnapshot, now: this.env.now, log: this.env.log,
      trackBackground: (t) => this.trackBackground(t), getPendingReaction: (id) => this.pendingReactions.get(id)
    }
  }

  async reconcileTimers(): Promise<void> {
    const now = this.env.now()
    for (const req of this.env.store.listAllRequests()) {
      if (req.status !== 'dispatched' && req.status !== 'received') continue
      if (req.deadlineAt <= now) await this.handleTimeout(req.requestId)
      else this.scheduleTimeout(req.requestId, req.deadlineAt - now)
    }
  }

  dispose(): void {
    this.disposed = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.pendingReactions.clear()
  }

  async acceptIncomingMessage(botId: string, msg: FeishuIncomingMessage): Promise<{ completion: Promise<IncomingResult> }> {
    await this.env.store.load()
    const currentNow = this.env.now(), bot = this.env.store.getBot(botId)
    const done = (result: IncomingResult) => ({ completion: Promise.resolve(result) })
    if (!bot) return done({ handled: false, reason: 'bot_not_found' })

    const { defaultRoute, routes } = resolveBotRoutes(bot)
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

    const gate = await this.env.serializeGuard(async () => {
      const ownerState = this.env.store.getOwnerState(botId)
      const decision = evaluateIncomingMessage(msg, {
        ownerState, allowedChatIds, defaultRoute, routes, botOpenId: conn.botOpenId,
        allowGroupPrefixWithoutMention: bot.allowGroupPrefixWithoutMention, appId: bot.appId, now: currentNow
      })
      if (decision.action === 'ignore' || this.env.store.hasMessageId(botId, msg.messageId) || this.env.store.hasRequestForMessage(botId, msg.messageId)) {
        return { decision, ownerState, claimed: false }
      }
      if (!(await this.env.store.claimMessageId(botId, msg.messageId, currentNow))) return { decision, ownerState, claimed: false }

      if (decision.action === 'dispatch') {
        const accepted = this.buildRequestRecord(msg, decision, bot, ownerState, currentNow)
        this.preparingRequestIds.add(accepted.record.requestId)
        try {
          await this.env.store.saveRequest(accepted.record)
        } catch (err) {
          this.preparingRequestIds.delete(accepted.record.requestId)
          await this.env.store.releaseMessageId(botId, msg.messageId).catch(() => undefined)
          throw err
        }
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

    const { decision, ownerState } = gate
    if (decision.action === 'ignore') return done({ handled: false, reason: decision.reason })
    if (!gate.claimed) return done({ handled: false, reason: 'duplicate_message' })

    if (decision.action === 'pair_success' || decision.action === 'reply_only') {
      this.env.emitSnapshot()
      return {
        completion: (async (): Promise<IncomingResult> => {
          const uuid = `${decision.action === 'pair_success' ? 'pair' : 'guard'}-${msg.messageId}`.slice(0, 50)
          const privateTarget = decision.action === 'reply_only' ? ownerDmTargetFor(msg, bot.groupReplyMode, ownerState) : undefined
          if (client && privateTarget) {
            await sendOwnerDmCard(client, privateTarget, buildNoticeCard(decision.replyText, { chatId: msg.chatId, domain: bot.domain }), uuid, this.env.log)
              .catch((err) => this.env.log(`owner DM notice failed: ${errText(err)}`))
          } else if (decision.action === 'reply_only' && msg.chatType === 'group' && bot.groupReplyMode === 'owner-dm') {
            this.env.log(`owner-dm mode: suppressed group reply (${decision.reason})`)
          } else if (client) {
            await client.replyText({ messageId: msg.messageId, text: decision.replyText, replyInThread: false, uuid })
          }
          if (decision.action === 'pair_success') {
            this.env.onNotify?.(`Feishu Bots (${bot.name}) 已完成 Owner 认主`, `已绑定 Owner: ${maskFeishuId(msg.senderOpenId) ?? 'Owner'}`)
          }
          return { handled: true, reason: decision.action === 'pair_success' ? 'pair_success' : decision.reason }
        })()
      }
    }

    const { record, conv, timeoutMs } = gate.accepted!
    const existingBinding = this.env.store.getBinding(conv.conversationKey)
    await this.env.store.upsertBinding({
      conversationKey: conv.conversationKey, botId: bot.id, appId: bot.appId, tenantAppScope: conv.tenantAppScope,
      chatId: msg.chatId, chatType: msg.chatType, threadOrRootId: conv.threadOrRootId, targetBot: record.targetBot,
      lastRequestId: record.requestId, lastMessageId: msg.messageId, createdAt: existingBinding?.createdAt ?? currentNow, updatedAt: currentNow
    }).catch((err) => this.env.log(`binding update failed for ${record.requestId}: ${errText(err)}`))
    this.env.emitSnapshot()

    return {
      completion: this.prepareAndDispatch({ msg, decision, record, bot, client, timeoutMs, currentNow }).finally(() =>
        this.preparingRequestIds.delete(record.requestId)
      )
    }
  }

  private buildRequestRecord(
    msg: FeishuIncomingMessage, decision: DispatchDecision, bot: BotProfile, ownerState: OwnerPairingState, currentNow: number
  ) {
    const timeoutMs = Math.max(5, this.env.getSettings().requestTimeoutSec) * 1000
    const conv = buildConversationKey({
      domain: bot.domain, botId: bot.id, appId: bot.appId, targetBot: decision.targetBot,
      chatId: msg.chatId, chatType: msg.chatType, threadId: msg.threadId, rootId: msg.rootId, messageId: msg.messageId
    })
    return {
      conv, timeoutMs,
      record: {
        requestId: `req_${randomUUID()}`, botId: bot.id, appId: bot.appId, tenantAppScope: conv.tenantAppScope,
        messageId: msg.messageId, chatId: msg.chatId, chatType: msg.chatType, rootId: msg.rootId, parentId: msg.parentId,
        threadId: msg.threadId, conversationKey: conv.conversationKey, senderOpenId: msg.senderOpenId,
        senderName: msg.senderName?.trim() || ownerState.ownerName || 'Owner', rawText: msg.text,
        promptText: decision.promptText, targetBot: decision.targetBot, status: 'received' as const,
        ownerDm: ownerDmTargetFor(msg, bot.groupReplyMode, ownerState), progressHistory: [],
        createdAt: currentNow, updatedAt: currentNow, deadlineAt: currentNow + CONTEXT_LIMITS.timeoutMs + timeoutMs
      }
    }
  }

  private async markDispatchedLocked(requestId: string, timeoutMs: number, dispatchedAt: number): Promise<void> {
    await this.env.store.updateRequest(requestId, (cur) => ({
      ...cur, status: 'dispatched', dispatchedAt: cur.dispatchedAt ?? dispatchedAt,
      deadlineAt: (cur.dispatchedAt ?? dispatchedAt) + timeoutMs, updatedAt: this.env.now()
    }))
    this.scheduleTimeout(requestId, timeoutMs)
    this.preparingRequestIds.delete(requestId)
  }

  private async prepareAndDispatch(input: {
    msg: FeishuIncomingMessage; decision: DispatchDecision; record: BridgeRequestRecord
    bot: BotProfile; client: FeishuClient | null; timeoutMs: number; currentNow: number
  }): Promise<IncomingResult> {
    const { msg, decision, record, bot, client, timeoutMs, currentNow } = input
    const { requestId, targetBot, ownerDm } = record

    let promptForBot = decision.promptText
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
            const reply = await client.replyCard({ messageId: msg.messageId, card, replyInThread: decision.replyInThreadPreferred, uuid: requestId })
            await this.env.store.updateRequest(requestId, (cur) => ({
              ...cur, progressMessageId: reply.messageId || cur.progressMessageId,
              threadId: reply.threadId ?? cur.threadId, repliedInThread: reply.repliedInThread, updatedAt: this.env.now()
            }))
          }
        } catch (err) { this.env.log(`initial card failed for ${requestId}: ${errText(err)}`) }
      })

      const context = await buildMessageContext({ client, msg, ownerOpenId: this.env.store.getOwnerState(bot.id).ownerOpenId, log: this.env.log })
      promptForBot = composePromptWithContext(decision.promptText, context, msg.messageType === 'merge_forward')
    }

    if (await this.withRequestLock(requestId, async () => this.isSettled(requestId))) {
      return { handled: true, reason: 'already_settled', requestId }
    }

    const dispatchRes = await this.env.dispatcher.dispatch({
      request_id: requestId, conversation_key: record.conversationKey, chat_type: msg.chatType,
      message_id: msg.messageId, thread_id: msg.threadId, sender_name: displaySenderName(record.senderName),
      target_bot: targetBot, text: promptForBot, received_at: new Date(currentNow).toISOString()
    }, { webhookUrl: decision.webhookUrl })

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
    })
    this.env.emitSnapshot()
    return { handled: true, reason: 'dispatched', requestId }
  }

  async handleBotProgress(input: { requestId: string; text: string; stage?: string }): Promise<CallbackOutcome> {
    await this.env.store.load()
    const result = await this.withRequestLock(input.requestId, async (): Promise<CallbackOutcome> => {
      const existing = this.env.store.getRequest(input.requestId)
      if (!existing || existing.kind === 'notify') return { ok: false, code: 'not_found', message: `Unknown request_id: ${input.requestId}` }
      if (existing.status === 'posted' || existing.outcome) return alreadySettledOutcome(existing)

      const auth = authorizeRecordDelivery(this.deliveryEnv(), existing)
      if (!auth.ok) return { ok: false, code: 'forbidden', message: auth.message }

      const at = this.env.now()
      const updated = await this.env.store.updateRequest(input.requestId, (cur) => ({
        ...cur, status: 'dispatched', progressHistory: [...cur.progressHistory, { at, stage: input.stage, text: input.text }], updatedAt: at
      }))
      const client = this.env.getClient(existing.botId)
      const blockedGroupPatch = existing.chatType === 'group' && auth.bot.groupReplyMode === 'owner-dm' && !existing.ownerDm
      if (updated?.progressMessageId && client && !blockedGroupPatch) {
        const card = buildRecordCard(updated, auth.bot, { stage: 'processing', progressHistory: updated.progressHistory })
        await client.patchCard(updated.progressMessageId, card).catch((err) => this.env.log(`patch progress card failed for ${updated.requestId}: ${errText(err)}`))
      }
      return { ok: true }
    })
    if (result.ok) this.env.emitSnapshot()
    return result
  }

  async handleBotComplete(input: { requestId: string; answer: string }): Promise<CallbackOutcome> {
    await this.env.store.load()
    return this.transitionTerminal(input.requestId, 'completed', () => ({ finalAnswer: input.answer }))
  }

  async handleBotFail(input: { requestId: string; error: string }): Promise<CallbackOutcome> {
    await this.env.store.load()
    return this.transitionTerminal(input.requestId, 'failed', () => ({ errorMessage: input.error }))
  }

  handleBotNotify = (input: { conversationKey: string; text: string }): Promise<CallbackOutcome> =>
    deliverBotNotify(this.deliveryEnv(), input)

  async handleTimeout(requestId: string): Promise<boolean> {
    if (this.disposed) return false
    await this.env.store.load()
    if (this.disposed) return false
    if (this.preparingRequestIds.has(requestId)) {
      this.scheduleTimeout(requestId, PREPARING_TIMEOUT_RETRY_MS)
      return false
    }
    const res = await this.transitionTerminal(requestId, 'timeout', (existing) => ({
      errorMessage: `等待 ${existing.targetBot} 回调超过 ${this.env.getSettings().requestTimeoutSec} 秒（request_id: ${requestId}）。若 Bot 稍后回传结果，将以新消息送达。`
    }))
    return res.ok || res.code === 'delivery_failed'
  }

  async sweepTimeouts(nowOverride?: number): Promise<string[]> {
    await this.env.store.load()
    const checkNow = nowOverride ?? this.env.now(), timedOut: string[] = []
    for (const req of this.env.store.listAllRequests()) {
      if ((req.status === 'received' || req.status === 'dispatched') && req.deadlineAt <= checkNow) {
        if (await this.handleTimeout(req.requestId)) timedOut.push(req.requestId)
      }
    }
    return timedOut
  }

  async flushPendingDeliveries(targetBotId?: string): Promise<string[]> {
    await this.env.store.load()
    const delivered: string[] = []
    for (const req of this.env.store.listAllRequests()) {
      if (!req.outcome || req.status === 'posted' || req.deliveryBlocked || (targetBotId && req.botId !== targetBotId)) continue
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
    detail: (existing: BridgeRequestRecord) => { finalAnswer?: string; errorMessage?: string }
  ): Promise<CallbackOutcome> {
    return this.withRequestLock(requestId, () => this.transitionTerminalLocked(requestId, outcome, detail))
  }

  private async transitionTerminalLocked(
    requestId: string, outcome: 'completed' | 'failed' | 'timeout',
    detail: (existing: BridgeRequestRecord) => { finalAnswer?: string; errorMessage?: string }
  ): Promise<CallbackOutcome> {
    const existing = this.env.store.getRequest(requestId)
    if (!existing || existing.kind === 'notify') return { ok: false, code: 'not_found', message: `Unknown request_id: ${requestId}` }
    if (existing.outcome === 'timeout' && outcome !== 'timeout' && !existing.deliveredLate) {
      return deliverLateResult(this.deliveryEnv(), this.lateDeliveries, existing, outcome, detail(existing))
    }
    if (existing.status === 'posted' || existing.outcome) return alreadySettledOutcome(existing)

    const completedAt = this.env.now(), { finalAnswer, errorMessage } = detail(existing)
    const staged = await this.env.store.updateRequest(requestId, (cur) => ({
      ...cur, status: outcome, outcome, finalAnswer: finalAnswer ?? cur.finalAnswer,
      errorMessage: errorMessage ?? cur.errorMessage, completedAt, updatedAt: completedAt
    }))
    if (!staged) return { ok: false, code: 'not_found', message: `Unknown request_id: ${requestId}` }
    this.clearTimer(requestId)
    if (outcome === 'timeout' || outcome === 'failed') {
      this.env.onNotify?.(`Feishu Bots 请求${outcome === 'timeout' ? '超时' : '失败'}`, `${staged.requestId}: ${staged.errorMessage ?? ''}`.slice(0, 140))
    }
    const result = await deliverTerminalCard(this.deliveryEnv(), staged)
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
