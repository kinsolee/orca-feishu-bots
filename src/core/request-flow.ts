// Delivery helpers for Feishu cards: in-place quoted reply vs owner-dm private reply,
// terminal card patching/fallback, late post-timeout delivery, and proactive notify delivery.
import { MessageNotStarted } from '../feishu/types'
import { postAnswer, retryDone, uncertainMessage, type RelayDelivery } from './active-delivery'
import { activeRef } from './active-scope'
import { topicReply } from '../types'
import { permissionDenied } from '../feishu/attachments'
import { randomUUID } from 'node:crypto'
import type { CallbackOutcome } from '../bridge/callback-server'
import { buildNotifyCard, buildStageCard, type BuildStageCardParams } from '../feishu/cards'
import { canFallbackReply } from '../feishu/outbound-policy'
import type { FeishuClient, FeishuIncomingMessage, FeishuReplyResult } from '../feishu/types'
import type { BotProfile, BridgeRequestRecord, ConversationBinding, FeishuChatType, OwnerPairingState } from '../types'
import { buildBotScope, evaluateNotifyTarget, parseAllowedChatIds, type NotifyTargetDecision } from './guard'
import { formatRelayCardNote } from './group-relay'
import { deliverFinalText } from './outbound-message'
import type { BridgeStore } from './store'
import { errText } from './utils'

export { errText } from './utils'

export interface DeliveryEnv {
  relay?: RelayDelivery
  managedRelay?: (requestId: string) => boolean
  store: BridgeStore
  getBot: (botId: string) => BotProfile | undefined
  getClient: (botId: string) => FeishuClient | null
  emitSnapshot: () => void
  now: () => number
  log: (msg: string) => void
  trackBackground?: (task: Promise<unknown>) => void
  getPendingReaction?: (requestId: string) => Promise<string | null> | undefined
}

export interface DeliveryAuthorizationTarget {
  chatId: string
  chatType: FeishuChatType
  tenantAppScope: string
  ownerDm?: BridgeRequestRecord['ownerDm']
}

/** Unified outbound delivery authorization shared across progress, terminal, late, and notify paths. */
export function authorizeDeliveryTarget(
  target: DeliveryAuthorizationTarget,
  bot: BotProfile,
  ownerState: OwnerPairingState
): NotifyTargetDecision {
  const base = evaluateNotifyTarget(
    { chatId: target.chatId, chatType: target.chatType, tenantAppScope: target.tenantAppScope },
    { ownerState, allowedChatIds: parseAllowedChatIds(bot.allowedChatIds), botScope: buildBotScope(bot.domain, bot.id, bot.appId) }
  )
  if (!base.allowed) return base
  if (target.ownerDm && ownerState.ownerOpenId !== target.ownerDm.openId) {
    return { allowed: false, reason: 'not_owner_dm', message: 'The Owner this request replied to privately is no longer paired.' }
  }
  return { allowed: true }
}

export const resolveRecordTenantAppScope = (env: DeliveryEnv, record: BridgeRequestRecord, bot: BotProfile): string =>
  env.store.getBinding(record.conversationKey)?.tenantAppScope ?? record.tenantAppScope ?? buildBotScope(bot.domain, record.botId, record.appId)

export function authorizeRecordDelivery(
  env: DeliveryEnv,
  record: BridgeRequestRecord
): { ok: true; bot: BotProfile; ownerState: OwnerPairingState } | { ok: false; reason: string; message: string } {
  const bot = env.getBot(record.botId)
  if (!bot) return { ok: false, reason: 'bot_removed', message: 'This conversation belongs to a removed bot.' }
  const ownerState = env.store.getOwnerState(bot.id)
  const decision = authorizeDeliveryTarget(
    { chatId: record.chatId, chatType: record.chatType, tenantAppScope: resolveRecordTenantAppScope(env, record, bot), ownerDm: record.ownerDm },
    bot,
    ownerState
  )
  return decision.allowed ? { ok: true, bot, ownerState } : { ok: false, reason: decision.reason, message: decision.message }
}

export function resolveEffectiveOwnerDm(
  target: { chatType: FeishuChatType; ownerDm?: BridgeRequestRecord['ownerDm'] },
  bot: BotProfile,
  ownerState: OwnerPairingState
): BridgeRequestRecord['ownerDm'] {
  if (target.ownerDm) return { chatId: ownerState.ownerDmChatId ?? target.ownerDm.chatId, openId: target.ownerDm.openId }
  return target.chatType === 'group' && bot.groupReplyMode === 'owner-dm' && ownerState.ownerOpenId
    ? { chatId: ownerState.ownerDmChatId, openId: ownerState.ownerOpenId }
    : undefined
}

function dispatchBackgroundReactions(
  env: DeliveryEnv,
  client: FeishuClient,
  p: { requestId: string; messageId: string; reactionId?: string; addDone: boolean }
): void {
  const tasks: Promise<unknown>[] = []
  if (p.reactionId) tasks.push(client.deleteReaction(p.messageId, p.reactionId))
  else {
    const pending = env.getPendingReaction?.(p.requestId)
    if (pending) tasks.push(pending.then((rxId) => (rxId ? client.deleteReaction(p.messageId, rxId) : undefined)))
  }
  if (p.addDone) tasks.push(client.addReaction(p.messageId, 'DONE'))
  if (!tasks.length) return
  env.trackBackground?.(
    Promise.allSettled(tasks).then((rs) => {
      for (const r of rs) if (r.status === 'rejected') env.log(`reaction update failed for ${p.requestId}: ${errText(r.reason)}`)
    })
  )
}

export const summarizeText = (text: string, maxLen: number): string => {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`
}

export const alreadySettledOutcome = (existing: BridgeRequestRecord): CallbackOutcome => ({
  ok: false,
  code: 'already_settled',
  message: `Request ${existing.requestId} is already settled (${existing.outcome ?? existing.status}); use feishu(op="notify", ck, t) for follow-ups.`
})

export function ownerDmTargetFor(
  msg: FeishuIncomingMessage,
  groupReplyMode: BotProfile['groupReplyMode'],
  ownerState: OwnerPairingState
): BridgeRequestRecord['ownerDm'] {
  if (msg.chatType !== 'group' || groupReplyMode !== 'owner-dm') return undefined
  if (!ownerState.ownerOpenId || msg.senderOpenId !== ownerState.ownerOpenId) return undefined
  return { chatId: ownerState.ownerDmChatId, openId: ownerState.ownerOpenId }
}

export const buildRecordCard = (
  record: BridgeRequestRecord,
  bot: BotProfile | undefined,
  params: Omit<BuildStageCardParams, 'botName' | 'requestId' | 'promptPreview' | 'source'>,
  ownerDmOverride?: BridgeRequestRecord['ownerDm']
): Record<string, unknown> => {
  const relayNote = formatRelayCardNote(record)
  const note = relayNote && params.note?.trim() ? `${relayNote}\n${params.note.trim()}` : (params.note ?? relayNote)
  return buildStageCard({
    ...params,
    ...(note ? { note } : {}),
    botName: record.targetBot,
    requestId: record.requestId,
    promptPreview: record.promptText,
    source: (ownerDmOverride ?? record.ownerDm) ? { chatId: record.chatId, domain: bot?.domain ?? 'https://open.feishu.cn' } : undefined
  })
}

export async function sendOwnerDmCard(
  client: FeishuClient,
  ownerDm: NonNullable<BridgeRequestRecord['ownerDm']>,
  card: Record<string, unknown>,
  uuid: string,
  log: (msg: string) => void
): Promise<{ messageId: string }> {
  if (ownerDm.chatId) {
    try {
      return await client.sendCard({ target: { receiveIdType: 'chat_id', receiveId: ownerDm.chatId }, card, uuid })
    } catch (err) {
      log(`owner DM send via chat_id failed, retrying via open_id: ${errText(err)}`)
    }
  }
  return client.sendCard({ target: { receiveIdType: 'open_id', receiveId: ownerDm.openId }, card, uuid })
}

export async function postNewCard(
  client: FeishuClient,
  target: { chatId: string; anchorMessageId?: string; replyInThread: boolean; strictThread?: boolean },
  card: Record<string, unknown>,
  uuid: string,
  log: (msg: string) => void
): Promise<FeishuReplyResult> {
  if (target.anchorMessageId) {
    try {
      return await client.replyCard({ messageId: target.anchorMessageId, card, replyInThread: target.replyInThread, strictThread: target.strictThread, uuid: uuid.slice(0, 50) })
    } catch (err) {
      if (target.strictThread) throw err
      log(`reply for ${uuid} failed, sending as a new chat message instead: ${errText(err)}`)
    }
  }
  const sent = await client.sendCard({ target: { receiveIdType: 'chat_id', receiveId: target.chatId }, card, uuid: `${uuid}-msg`.slice(0, 50) })
  return { messageId: sent.messageId, repliedInThread: false }
}

/** Shared patch-first / new-card-fallback sender for both terminal and late deliveries. */
async function deliverCardPatchOrNew(params: {
  env: DeliveryEnv
  client: FeishuClient
  record: BridgeRequestRecord
  effectiveOwnerDm?: BridgeRequestRecord['ownerDm']
  canPatch: boolean
  patchCard: Record<string, unknown>
  fallbackCard: Record<string, unknown>
  uuid: string
  usePostNewFallback: boolean
}): Promise<{ ok: true; reply: FeishuReplyResult; patched: boolean } | { ok: false; error: string; retryable?: boolean }> {
  const { env, client, record, effectiveOwnerDm, canPatch, patchCard, fallbackCard, uuid, usePostNewFallback } = params
  let lastError = ''
  if (canPatch && record.progressMessageId) {
    await env.relay?.beforePatch(record.progressMessageId)
    // Repeating a PATCH to the same card is idempotent. Switch to POST only
    // after a definite rejection. An ambiguous POST must never be replayed.
    for (let attempt = 0; ; attempt++) {
      try {
        await client.patchCard(record.progressMessageId, patchCard)
        return { ok: true, reply: { messageId: record.progressMessageId, repliedInThread: record.repliedInThread ?? false }, patched: true }
      } catch (err) {
        if (env.relay && !attempt && err instanceof MessageNotStarted) return { ok: false, retryable: true, error: 'not started' }
        lastError = errText(err)
        const status = (err as { feishuStatus?: number } | null)?.feishuStatus
        if (record.relayBinding && !canFallbackReply(err) && status !== 404 && status !== 410) {
          if (!attempt) continue
          return { ok: false, error: lastError }
        }
        env.log(`patch card failed for ${record.requestId}, sending new card: ${lastError}`)
        break
      }
    }
  }
  await env.relay?.beforePost()
  try {
    if (record.relayBinding && !record.topicSession && !effectiveOwnerDm && client.replyMessage) {
      const reply = await client.replyMessage({ messageId: record.rootId || record.messageId, replyInThread: true,
        uuid: uuid.slice(0, 50), msgType: 'interactive', content: JSON.stringify(fallbackCard) })
      return reply.messageId ? { ok: true, reply, patched: false } : { ok: false, error: 'Missing receipt' }
    }
    const reply = effectiveOwnerDm
      ? { ...(await sendOwnerDmCard(client, effectiveOwnerDm, fallbackCard, uuid.slice(0, 50), env.log)), repliedInThread: false }
      : usePostNewFallback
        ? await postNewCard(client, { chatId: record.chatId, anchorMessageId: record.messageId, replyInThread: topicReply(record), strictThread: !!record.topicSession }, fallbackCard, uuid, env.log)
        : await client.replyCard({ messageId: record.messageId, card: fallbackCard, replyInThread: topicReply(record), strictThread: !!record.topicSession, uuid: uuid.slice(0, 50) })
    if (!reply.messageId) return { ok: false, error: 'Feishu returned no message_id' }
    return { ok: true, reply, patched: false }
  } catch (err) {
    return { ok: false, error: errText(err) || lastError, retryable: !!env.relay && err instanceof MessageNotStarted }
  }
}

async function markDeliveryBlocked(env: DeliveryEnv, staged: BridgeRequestRecord, reason: string): Promise<CallbackOutcome> {
  const message = `投递已拦截（权限已变更）：${summarizeText(reason, 200)}`
  env.log(`terminal delivery blocked for ${staged.requestId}: ${reason}`)
  await env.store.updateRequest(staged.requestId, (cur) => ({ ...cur, status: 'posted', deliveryBlocked: true, deliveryError: message, updatedAt: env.now() }))
  return { ok: false, code: 'forbidden', message }
}

async function recordDeliveryFailure(env: DeliveryEnv, staged: BridgeRequestRecord, reason: string): Promise<CallbackOutcome> {
  const next = env.managedRelay?.(staged.requestId) ? '请在可靠交接面板核对' : '重连后自动重试'
  const message = `结果已记录，但投递到飞书失败（${next}）：${summarizeText(reason, 200)}`
  env.log(`terminal delivery failed for ${staged.requestId}: ${reason}`)
  await env.store.updateRequest(staged.requestId, (cur) => ({ ...cur, deliveryError: message, updatedAt: env.now() }))
  return { ok: false, code: 'delivery_failed', message }
}

const lateNote = '该请求此前已等待超时，以下是 Bot 稍后回传的结果。'
interface ActiveCompletion { answer: string; canPatch: boolean; ref?: string; relay?: RelayDelivery }

async function deliverOnce(env: DeliveryEnv, record: BridgeRequestRecord, client: FeishuClient,
  auth: Extract<ReturnType<typeof authorizeRecordDelivery>, { ok: true }>,
  ownerDm: BridgeRequestRecord['ownerDm'], active: ActiveCompletion) {
  const ref = active.ref
  const check = () => {
    const current = authorizeRecordDelivery(env, record)
    if (env.getClient(record.botId) !== client) throw new MessageNotStarted()
    if (!current.ok || !ref ||
      activeRef(current.bot, current.ownerState) !== ref ||
      current.bot.groupReplyMode !== auth.bot.groupReplyMode || current.bot.appId !== record.appId ||
      current.ownerState.ownerDmChatId !== auth.ownerState.ownerDmChatId) throw new Error('Delivery authorization changed')
  }
  // A progress card that fell back outside the topic must never receive the answer.
  const sameDestination = ownerDm ? Boolean(record.ownerDm) : !record.threadId || record.repliedInThread !== false
  const progress = active.canPatch && sameDestination ? record.progressMessageId : undefined
  const destination = ownerDm
    ? { client, check, target: { receiveIdType: 'open_id' as const, receiveId: ownerDm.openId } }
    : { client, check, anchor: record.messageId, inThread: topicReply(record) }
  try {
    const reply = await postAnswer({ ...destination, relay: active.relay }, active.answer,
      record.finalReplyType === 'text' && Boolean(auth.bot.enableOutboundMessages),
      finalAnswer => buildRecordCard(record, auth.bot, { stage: 'completed', finalAnswer, note: record.deliveredLate ? lateNote : undefined }, ownerDm),
      progress, record.repliedInThread)
    return { ok: true as const, reply, patched: reply.messageId === progress }
  } catch (error) {
    if (error instanceof MessageNotStarted) return { ok: false as const, retryable: true as const }
    const message = permissionDenied(error) ? '飞书权限不足，请检查消息发送和文件上传权限，核对已送达部分。' : uncertainMessage
    return { ok: false as const, error: message }
  }
}

export async function deliverTerminalCard(env: DeliveryEnv, staged: BridgeRequestRecord, active?: ActiveCompletion): Promise<CallbackOutcome> {
  const outcome = staged.outcome!
  const auth = authorizeRecordDelivery(env, staged)
  if (!auth.ok) return markDeliveryBlocked(env, staged, auth.message)
  const client = env.getClient(auth.bot.id)
  if (!client) return active || env.relay ? retryDone : recordDeliveryFailure(env, staged, 'Feishu transport not connected')

  const effectiveOwnerDm = resolveEffectiveOwnerDm(staged, auth.bot, auth.ownerState)
  let sent
  if (active) {
    sent = await deliverOnce(env, staged, client, auth, effectiveOwnerDm, active)
    if (!sent.ok && sent.retryable) return retryDone
  } else {
    const card = buildRecordCard(
      staged, auth.bot,
      { stage: outcome, progressHistory: staged.progressHistory, finalAnswer: staged.finalAnswer, errorMessage: staged.errorMessage },
      effectiveOwnerDm
    )
    const uuid = `${staged.requestId}-${outcome}`
    sent = staged.finalReplyType === 'text' && outcome === 'completed' && auth.bot.enableOutboundMessages
      ? await deliverFinalText(env, client, staged, effectiveOwnerDm, staged.finalAnswer ?? '', uuid, card)
      : await deliverCardPatchOrNew({
        env, client, record: staged, effectiveOwnerDm,
        canPatch: Boolean(staged.progressMessageId && (!effectiveOwnerDm || staged.ownerDm)),
        patchCard: card, fallbackCard: card, uuid, usePostNewFallback: false
      })
  }
  if (!sent.ok) {
    if (env.relay && 'retryable' in sent && sent.retryable) return retryDone
    if (!active) return recordDeliveryFailure(env, staged, sent.error)
    await env.store.updateRequest(staged.requestId, cur => ({ ...cur, status: 'posted', deliveryError: sent.error, updatedAt: env.now() }))
    return { ok: false, code: 'delivery_failed', message: sent.error }
  }

  const postedAt = env.now()
  await env.store.updateRequest(staged.requestId, (cur) => ({
    ...cur, status: 'posted', ownerDm: effectiveOwnerDm ?? cur.ownerDm,
    replyMessageId: sent.reply.messageId, repliedInThread: sent.reply.repliedInThread ?? cur.repliedInThread,
    deliveryError: undefined, deliveryBlocked: undefined, postedAt, updatedAt: postedAt
  }), { keepOnWriteFailure: true })
  dispatchBackgroundReactions(env, client, {
    requestId: staged.requestId, messageId: staged.messageId, reactionId: staged.reactionId,
    addDone: outcome === 'completed' && !effectiveOwnerDm
  })
  return { ok: true, ...(active && staged.deliveredLate && !sent.patched ? { delivery: 'new_message' as const } : {}) }
}

export async function deliverLateResult(
  env: DeliveryEnv,
  lateDeliveries: Set<string>,
  existing: BridgeRequestRecord,
  outcome: 'completed' | 'failed',
  detail: { finalAnswer?: string; finalReplyType?: 'text'; errorMessage?: string }
): Promise<CallbackOutcome> {
  const { requestId } = existing
  if (lateDeliveries.has(requestId)) {
    return { ok: false, code: 'already_settled', message: `Late result for ${requestId} is already being delivered.` }
  }
  const auth = authorizeRecordDelivery(env, existing)
  if (!auth.ok) {
    if (auth.reason === 'bot_removed') return { ok: false, code: 'forbidden', message: `Request ${requestId} timed out and its bot was removed.` }
    env.log(`late ${outcome} for ${requestId} rejected (${auth.reason})`)
    return { ok: false, code: 'forbidden', message: `Request ${requestId} timed out and its conversation can no longer receive messages: ${auth.message}` }
  }
  const client = env.getClient(auth.bot.id)
  if (!client) return { ok: false, code: 'unavailable', message: `Request ${requestId} timed out and ${auth.bot.name} is offline; reconnect and retry.` }

  const effectiveOwnerDm = resolveEffectiveOwnerDm(existing, auth.bot, auth.ownerState)
  const base = { stage: outcome, progressHistory: existing.progressHistory, finalAnswer: detail.finalAnswer, errorMessage: detail.errorMessage }

  lateDeliveries.add(requestId)
  try {
    const sent = detail.finalReplyType === 'text' && outcome === 'completed' && auth.bot.enableOutboundMessages
      ? await deliverFinalText(env, client, existing, effectiveOwnerDm, detail.finalAnswer ?? '', `${requestId}-late`, buildRecordCard(existing, auth.bot, base, effectiveOwnerDm))
      : await deliverCardPatchOrNew({
      env, client, record: existing, effectiveOwnerDm,
      canPatch: Boolean(existing.status !== 'posted' && existing.progressMessageId && (!effectiveOwnerDm || existing.ownerDm)),
      patchCard: buildRecordCard(existing, auth.bot, base, effectiveOwnerDm),
      fallbackCard: buildRecordCard(existing, auth.bot, { ...base, note: lateNote }, effectiveOwnerDm),
      uuid: `${requestId}-late`, usePostNewFallback: !existing.relayBinding
    })
    if (!sent.ok) {
      if (env.relay && 'retryable' in sent && sent.retryable) return retryDone
      env.log(`late ${outcome} for ${requestId} could not be posted: ${sent.error}`)
      return { ok: false, code: 'delivery_failed', message: `Request ${requestId} timed out and posting late result failed: ${sent.error}` }
    }

    const at = env.now()
    await env.store.updateRequest(requestId, (cur) => ({
      ...cur, status: 'posted', outcome, ownerDm: effectiveOwnerDm ?? cur.ownerDm,
      finalAnswer: detail.finalAnswer ?? cur.finalAnswer,
      finalReplyType: detail.finalReplyType,
      errorMessage: outcome === 'completed' ? undefined : detail.errorMessage,
      deliveredLate: true, deliveryError: undefined, deliveryBlocked: undefined,
      replyMessageId: sent.reply.messageId || cur.replyMessageId, repliedInThread: sent.reply.repliedInThread,
      completedAt: at, postedAt: at, updatedAt: at
    }), { keepOnWriteFailure: true })
    dispatchBackgroundReactions(env, client, {
      requestId, messageId: existing.messageId, reactionId: existing.reactionId,
      addDone: outcome === 'completed' && !effectiveOwnerDm
    })
    env.log(`late ${outcome} for ${requestId} delivered as ${sent.patched ? 'patched_card' : 'new_message'}`)
    env.emitSnapshot()
    const kindWord = outcome === 'completed' ? 'answer' : 'error'
    return {
      ok: true,
      ...(sent.patched ? {} : { delivery: 'new_message' as const }),
      message: sent.patched
        ? `Request ${requestId} had timed out while offline; the original card was updated with the ${kindWord}.`
        : `Request ${requestId} had already timed out; the ${kindWord} was delivered as a new message.`
    }
  } finally {
    lateDeliveries.delete(requestId)
  }
}

export async function deliverBotNotify(env: DeliveryEnv, input: { conversationKey: string; text: string }): Promise<CallbackOutcome> {
  await env.store.load()
  const binding: ConversationBinding | undefined = env.store.getBinding(input.conversationKey)
  if (!binding) return { ok: false, code: 'not_found', message: 'Unknown conversation_key: use the conversation_key from a Feishu webhook payload.' }
  const bot = env.getBot(binding.botId)
  if (!bot) return { ok: false, code: 'forbidden', message: 'This conversation belongs to a removed bot.' }
  const ownerState = env.store.getOwnerState(bot.id)
  const decision = authorizeDeliveryTarget(binding, bot, ownerState)
  if (!decision.allowed) {
    env.log(`notify rejected (${decision.reason}) for ${binding.targetBot} ${binding.chatType} conversation`)
    return { ok: false, code: 'forbidden', message: decision.message }
  }

  const forceOwnerDm = binding.chatType === 'group' && bot.groupReplyMode === 'owner-dm'
  const ownerDm = forceOwnerDm ? resolveEffectiveOwnerDm({ chatType: binding.chatType }, bot, ownerState) : undefined
  if (forceOwnerDm && !ownerDm) {
    return { ok: false, code: 'forbidden', message: 'No Owner is paired for this bot; private owner-dm notification cannot be delivered.' }
  }
  const client = env.getClient(bot.id)
  if (!client) return { ok: false, code: 'unavailable', message: `Feishu transport for ${bot.name} is offline; reconnect and retry.` }

  const notifyId = `ntf_${randomUUID()}`
  const card = buildNotifyCard({ botName: binding.targetBot, notifyId, text: input.text, source: ownerDm ? { chatId: binding.chatId, domain: bot.domain } : undefined })
  let reply: FeishuReplyResult | undefined, errorMessage: string | undefined
  try {
    reply = ownerDm
      ? { ...(await sendOwnerDmCard(client, ownerDm, card, notifyId, env.log)), repliedInThread: false }
      : await postNewCard(
          client,
          { chatId: binding.chatId, anchorMessageId: binding.chatType === 'group' && !binding.threadOrRootId.startsWith('dm:') ? binding.lastMessageId : undefined, replyInThread: binding.threadOrRootId.startsWith('thread:'), strictThread: binding.topicSession },
          card, notifyId, env.log
        )
  } catch (err) { errorMessage = errText(err) }

  const at = env.now()
  await env.store.saveRequest({
    requestId: notifyId, botId: bot.id, appId: bot.appId, tenantAppScope: binding.tenantAppScope,
    kind: 'notify', messageId: binding.lastMessageId, chatId: binding.chatId, chatType: binding.chatType,
    conversationKey: binding.conversationKey, senderOpenId: '', senderName: binding.targetBot,
    rawText: '', promptText: input.text, targetBot: binding.targetBot, status: 'posted',
    outcome: errorMessage ? 'failed' : 'completed', ownerDm,
    replyMessageId: reply?.messageId, repliedInThread: reply?.repliedInThread,
    progressHistory: [], errorMessage, createdAt: at, updatedAt: at, completedAt: at, postedAt: at, deadlineAt: at
  }).catch(() => env.log(`notify ${notifyId} history write failed`))

  if (!errorMessage) await env.store.touchBinding(binding.conversationKey, at).catch(() => undefined)
  env.emitSnapshot()
  return errorMessage
    ? { ok: false, code: 'delivery_failed', message: `Feishu rejected the message: ${errorMessage}`, notify_id: notifyId }
    : { ok: true, delivery: 'new_message', notify_id: notifyId }
}
