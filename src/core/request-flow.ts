// Delivery helpers for Feishu cards: in-place quoted reply vs owner-dm private reply,
// terminal card patching/fallback, late post-timeout delivery, and proactive notify delivery.
import { randomUUID } from 'node:crypto'
import type { CallbackOutcome } from '../bridge/callback-server'
import { buildNotifyCard, buildStageCard, type BuildStageCardParams } from '../feishu/cards'
import type { FeishuClient, FeishuIncomingMessage, FeishuReplyResult } from '../feishu/types'
import type {
  BotProfile,
  BridgeRequestRecord,
  ConversationBinding,
  FeishuChatType,
  OwnerPairingState
} from '../types'
import { buildBotScope, evaluateNotifyTarget, parseAllowedChatIds, type NotifyTargetDecision } from './guard'
import type { BridgeStore } from './store'

export interface DeliveryEnv {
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

/**
 * Unified outbound delivery authorization shared by `deliverTerminalCard`, `deliverLateResult`,
 * and `deliverBotNotify`. Re-checks live Owner pairing, bot/app/domain scope, and group allowlist.
 */
export function authorizeDeliveryTarget(
  target: DeliveryAuthorizationTarget,
  bot: BotProfile,
  ownerState: OwnerPairingState
): NotifyTargetDecision {
  const botScope = buildBotScope(bot.domain, bot.id, bot.appId)
  const baseDecision = evaluateNotifyTarget(
    {
      chatId: target.chatId,
      chatType: target.chatType,
      tenantAppScope: target.tenantAppScope
    },
    {
      ownerState,
      allowedChatIds: parseAllowedChatIds(bot.allowedChatIds),
      botScope
    }
  )
  if (!baseDecision.allowed) return baseDecision
  if (target.ownerDm && ownerState.ownerOpenId !== target.ownerDm.openId) {
    return {
      allowed: false,
      reason: 'not_owner_dm',
      message: 'The Owner this request replied to privately is no longer paired.'
    }
  }
  return { allowed: true }
}

export function resolveRecordTenantAppScope(
  env: DeliveryEnv,
  record: BridgeRequestRecord,
  bot: BotProfile
): string {
  return (
    env.store.getBinding(record.conversationKey)?.tenantAppScope ??
    record.tenantAppScope ??
    buildBotScope(bot.domain, record.botId, record.appId)
  )
}

function resolveEffectiveOwnerDm(
  target: { chatType: FeishuChatType; ownerDm?: BridgeRequestRecord['ownerDm'] },
  bot: BotProfile,
  ownerState: OwnerPairingState
): BridgeRequestRecord['ownerDm'] {
  if (target.ownerDm) {
    return {
      chatId: ownerState.ownerDmChatId ?? target.ownerDm.chatId,
      openId: target.ownerDm.openId
    }
  }
  if (target.chatType === 'group' && bot.groupReplyMode === 'owner-dm' && ownerState.ownerOpenId) {
    return {
      chatId: ownerState.ownerDmChatId,
      openId: ownerState.ownerOpenId
    }
  }
  return undefined
}

function dispatchBackgroundReactions(
  env: DeliveryEnv,
  client: FeishuClient,
  params: {
    requestId: string
    messageId: string
    reactionId?: string
    addDone: boolean
  }
): void {
  const tasks: Promise<unknown>[] = []
  if (params.reactionId) {
    tasks.push(client.deleteReaction(params.messageId, params.reactionId))
  } else {
    const pendingReaction = env.getPendingReaction?.(params.requestId)
    if (pendingReaction) {
      tasks.push(
        pendingReaction.then((rxId) => (rxId ? client.deleteReaction(params.messageId, rxId) : undefined))
      )
    }
  }
  if (params.addDone) {
    tasks.push(client.addReaction(params.messageId, 'DONE'))
  }
  if (tasks.length === 0) return
  const settled = Promise.allSettled(tasks).then((results) => {
    for (const r of results) {
      if (r.status === 'rejected') {
        env.log(`reaction update failed for ${params.requestId}: ${errText(r.reason)}`)
      }
    }
  })
  env.trackBackground?.(settled)
}

interface NewMessageTarget {
  chatId: string
  anchorMessageId?: string
  replyInThread: boolean
}

export function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function summarizeText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`
}

export function alreadySettledOutcome(existing: BridgeRequestRecord): CallbackOutcome {
  return {
    ok: false,
    code: 'already_settled',
    message: `Request ${existing.requestId} is already settled (${existing.outcome ?? existing.status}); use feishu_bots_notify(conversation_key, text) for follow-ups.`
  }
}

export function ownerDmTargetFor(
  msg: FeishuIncomingMessage,
  groupReplyMode: BotProfile['groupReplyMode'],
  ownerState: OwnerPairingState
): BridgeRequestRecord['ownerDm'] {
  if (msg.chatType !== 'group' || groupReplyMode !== 'owner-dm') return undefined
  if (!ownerState.ownerOpenId || msg.senderOpenId !== ownerState.ownerOpenId) return undefined
  return { chatId: ownerState.ownerDmChatId, openId: ownerState.ownerOpenId }
}

export function buildRecordCard(
  record: BridgeRequestRecord,
  bot: BotProfile | undefined,
  params: Omit<BuildStageCardParams, 'botName' | 'requestId' | 'promptPreview' | 'source'>,
  ownerDmOverride?: BridgeRequestRecord['ownerDm']
): Record<string, unknown> {
  const effectiveOwnerDm = ownerDmOverride ?? record.ownerDm
  return buildStageCard({
    ...params,
    botName: record.targetBot,
    requestId: record.requestId,
    promptPreview: record.promptText,
    source: effectiveOwnerDm ? { chatId: record.chatId, domain: bot?.domain ?? 'https://open.feishu.cn' } : undefined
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
  target: NewMessageTarget,
  card: Record<string, unknown>,
  uuid: string,
  log: (msg: string) => void
): Promise<FeishuReplyResult> {
  if (target.anchorMessageId) {
    try {
      return await client.replyCard({
        messageId: target.anchorMessageId,
        card,
        replyInThread: target.replyInThread,
        uuid: uuid.slice(0, 50)
      })
    } catch (err) {
      log(`reply for ${uuid} failed, sending as a new chat message instead: ${errText(err)}`)
    }
  }
  const sent = await client.sendCard({
    target: { receiveIdType: 'chat_id', receiveId: target.chatId },
    card,
    uuid: `${uuid}-msg`.slice(0, 50)
  })
  return { messageId: sent.messageId, repliedInThread: false }
}

async function markDeliveryBlocked(
  env: DeliveryEnv,
  staged: BridgeRequestRecord,
  reason: string
): Promise<CallbackOutcome> {
  const message = `投递已拦截（权限已变更）：${summarizeText(reason, 200)}`
  env.log(`terminal delivery blocked for ${staged.requestId}: ${reason}`)
  await env.store.updateRequest(staged.requestId, (cur) => ({
    ...cur,
    status: 'posted',
    deliveryBlocked: true,
    deliveryError: message,
    updatedAt: env.now()
  }))
  return { ok: false, code: 'forbidden', message }
}

export async function deliverTerminalCard(env: DeliveryEnv, staged: BridgeRequestRecord): Promise<CallbackOutcome> {
  const outcome = staged.outcome!
  const bot = env.getBot(staged.botId)
  if (!bot) {
    return markDeliveryBlocked(env, staged, 'This conversation belongs to a removed bot.')
  }
  const ownerState = env.store.getOwnerState(bot.id)
  const tenantAppScope = resolveRecordTenantAppScope(env, staged, bot)
  const auth = authorizeDeliveryTarget(
    {
      chatId: staged.chatId,
      chatType: staged.chatType,
      tenantAppScope,
      ownerDm: staged.ownerDm
    },
    bot,
    ownerState
  )
  if (!auth.allowed) {
    return markDeliveryBlocked(env, staged, auth.message)
  }

  const client = env.getClient(bot.id)
  if (!client) {
    return recordDeliveryFailure(env, staged, 'Feishu transport not connected')
  }

  const effectiveOwnerDm = resolveEffectiveOwnerDm(staged, bot, ownerState)
  const canPatchProgress = Boolean(staged.progressMessageId && (!effectiveOwnerDm || staged.ownerDm))
  const card = buildRecordCard(
    staged,
    bot,
    {
      stage: outcome,
      progressHistory: staged.progressHistory,
      finalAnswer: staged.finalAnswer,
      errorMessage: staged.errorMessage
    },
    effectiveOwnerDm
  )

  let replyMessageId: string | undefined
  let repliedInThread = staged.repliedInThread
  let lastError = ''
  if (canPatchProgress && staged.progressMessageId) {
    try {
      await client.patchCard(staged.progressMessageId, card)
      replyMessageId = staged.progressMessageId
    } catch (err) {
      lastError = errText(err)
      env.log(`patch terminal card failed for ${staged.requestId}, sending new card: ${lastError}`)
    }
  }

  if (!replyMessageId) {
    const terminalUuid = `${staged.requestId}-${outcome}`.slice(0, 50)
    try {
      if (effectiveOwnerDm) {
        replyMessageId = (await sendOwnerDmCard(client, effectiveOwnerDm, card, terminalUuid, env.log)).messageId
        repliedInThread = false
      } else {
        const reply = await client.replyCard({
          messageId: staged.messageId,
          card,
          replyInThread: Boolean(staged.threadId),
          uuid: terminalUuid
        })
        replyMessageId = reply.messageId
        repliedInThread = reply.repliedInThread
      }
    } catch (err) {
      lastError = errText(err)
    }
  }

  if (!replyMessageId) {
    return recordDeliveryFailure(env, staged, lastError || 'Feishu returned no message_id')
  }

  const postedAt = env.now()
  await env.store.updateRequest(staged.requestId, (cur) => ({
    ...cur,
    status: 'posted',
    ownerDm: effectiveOwnerDm ?? cur.ownerDm,
    replyMessageId,
    repliedInThread: repliedInThread ?? cur.repliedInThread,
    deliveryError: undefined,
    deliveryBlocked: undefined,
    postedAt,
    updatedAt: postedAt
  }))

  dispatchBackgroundReactions(env, client, {
    requestId: staged.requestId,
    messageId: staged.messageId,
    reactionId: staged.reactionId,
    addDone: outcome === 'completed' && !effectiveOwnerDm
  })
  return { ok: true }
}

async function recordDeliveryFailure(
  env: DeliveryEnv,
  staged: BridgeRequestRecord,
  reason: string
): Promise<CallbackOutcome> {
  const message = `结果已记录，但投递到飞书失败（重连后自动重试）：${summarizeText(reason, 200)}`
  env.log(`terminal delivery failed for ${staged.requestId}: ${reason}`)
  await env.store.updateRequest(staged.requestId, (cur) => ({
    ...cur,
    deliveryError: message,
    updatedAt: env.now()
  }))
  return { ok: false, code: 'delivery_failed', message }
}

export async function deliverLateResult(
  env: DeliveryEnv,
  lateDeliveries: Set<string>,
  existing: BridgeRequestRecord,
  outcome: 'completed' | 'failed',
  detail: { finalAnswer?: string; errorMessage?: string }
): Promise<CallbackOutcome> {
  const requestId = existing.requestId
  if (lateDeliveries.has(requestId)) {
    return { ok: false, code: 'already_settled', message: `Late result for ${requestId} is already being delivered.` }
  }
  const bot = env.getBot(existing.botId)
  if (!bot) {
    return { ok: false, code: 'forbidden', message: `Request ${requestId} timed out and its bot was removed.` }
  }
  const ownerState = env.store.getOwnerState(bot.id)
  const tenantAppScope = resolveRecordTenantAppScope(env, existing, bot)
  const decision = authorizeDeliveryTarget(
    {
      chatId: existing.chatId,
      chatType: existing.chatType,
      tenantAppScope,
      ownerDm: existing.ownerDm
    },
    bot,
    ownerState
  )
  if (!decision.allowed) {
    env.log(`late ${outcome} for ${requestId} rejected (${decision.reason})`)
    return {
      ok: false,
      code: 'forbidden',
      message: `Request ${requestId} timed out and its conversation can no longer receive messages: ${decision.message}`
    }
  }
  const client = env.getClient(bot.id)
  if (!client) {
    return {
      ok: false,
      code: 'unavailable',
      message: `Request ${requestId} timed out and ${bot.name} is offline; reconnect and retry.`
    }
  }

  const effectiveOwnerDm = resolveEffectiveOwnerDm(existing, bot, ownerState)
  const canPatchUnpostedProgress = Boolean(
    existing.status !== 'posted' && existing.progressMessageId && (!effectiveOwnerDm || existing.ownerDm)
  )

  lateDeliveries.add(requestId)
  try {
    let reply: FeishuReplyResult | undefined
    let patchedInPlace = false

    if (canPatchUnpostedProgress && existing.progressMessageId) {
      const inPlaceCard = buildRecordCard(
        existing,
        bot,
        {
          stage: outcome,
          progressHistory: existing.progressHistory,
          finalAnswer: detail.finalAnswer,
          errorMessage: detail.errorMessage
        },
        effectiveOwnerDm
      )
      try {
        await client.patchCard(existing.progressMessageId, inPlaceCard)
        reply = { messageId: existing.progressMessageId, repliedInThread: existing.repliedInThread ?? false }
        patchedInPlace = true
      } catch (err) {
        env.log(`late patchCard failed for ${requestId}, falling back to new card: ${errText(err)}`)
      }
    }

    if (!reply) {
      const card = buildRecordCard(
        existing,
        bot,
        {
          stage: outcome,
          progressHistory: existing.progressHistory,
          finalAnswer: detail.finalAnswer,
          errorMessage: detail.errorMessage,
          note: '该请求此前已等待超时，以下是 Bot 稍后回传的结果。'
        },
        effectiveOwnerDm
      )
      try {
        reply = effectiveOwnerDm
          ? {
              ...(await sendOwnerDmCard(client, effectiveOwnerDm, card, `${requestId}-late`.slice(0, 50), env.log)),
              repliedInThread: false
            }
          : await postNewCard(
              client,
              { chatId: existing.chatId, anchorMessageId: existing.messageId, replyInThread: Boolean(existing.threadId) },
              card,
              `${requestId}-late`,
              env.log
            )
      } catch (err) {
        env.log(`late ${outcome} for ${requestId} could not be posted: ${errText(err)}`)
        return {
          ok: false,
          code: 'delivery_failed',
          message: `Request ${requestId} timed out and posting late result failed: ${errText(err)}`
        }
      }
    }

    const at = env.now()
    await env.store.updateRequest(requestId, (cur) => ({
      ...cur,
      status: 'posted',
      outcome,
      ownerDm: effectiveOwnerDm ?? cur.ownerDm,
      finalAnswer: detail.finalAnswer ?? cur.finalAnswer,
      errorMessage: outcome === 'completed' ? undefined : detail.errorMessage,
      deliveredLate: true,
      deliveryError: undefined,
      deliveryBlocked: undefined,
      replyMessageId: reply.messageId || cur.replyMessageId,
      repliedInThread: reply.repliedInThread,
      completedAt: at,
      postedAt: at,
      updatedAt: at
    }))

    dispatchBackgroundReactions(env, client, {
      requestId,
      messageId: existing.messageId,
      reactionId: existing.reactionId,
      addDone: outcome === 'completed' && !effectiveOwnerDm
    })

    env.log(`late ${outcome} for ${requestId} delivered as ${patchedInPlace ? 'patched_card' : 'new_message'}`)
    env.emitSnapshot()
    return {
      ok: true,
      ...(patchedInPlace ? {} : { delivery: 'new_message' as const }),
      message: patchedInPlace
        ? `Request ${requestId} had timed out while offline; the original card was updated with the ${outcome === 'completed' ? 'answer' : 'error'}.`
        : `Request ${requestId} had already timed out; the ${outcome === 'completed' ? 'answer' : 'error'} was delivered as a new message.`
    }
  } finally {
    lateDeliveries.delete(requestId)
  }
}

export async function deliverBotNotify(
  env: DeliveryEnv,
  input: { conversationKey: string; text: string }
): Promise<CallbackOutcome> {
  await env.store.load()
  const binding: ConversationBinding | undefined = env.store.getBinding(input.conversationKey)
  if (!binding) {
    return {
      ok: false,
      code: 'not_found',
      message: 'Unknown conversation_key: use the conversation_key from a Feishu webhook payload.'
    }
  }
  const bot = env.getBot(binding.botId)
  if (!bot) {
    return { ok: false, code: 'forbidden', message: 'This conversation belongs to a removed bot.' }
  }
  const ownerState = env.store.getOwnerState(bot.id)
  const decision = authorizeDeliveryTarget(binding, bot, ownerState)
  if (!decision.allowed) {
    env.log(`notify rejected (${decision.reason}) for ${binding.targetBot} ${binding.chatType} conversation`)
    return { ok: false, code: 'forbidden', message: decision.message }
  }
  const forceOwnerDm = binding.chatType === 'group' && bot.groupReplyMode === 'owner-dm'
  const ownerDm = forceOwnerDm
    ? ownerState.ownerOpenId
      ? { chatId: ownerState.ownerDmChatId, openId: ownerState.ownerOpenId }
      : undefined
    : undefined
  if (forceOwnerDm && !ownerDm) {
    return {
      ok: false,
      code: 'forbidden',
      message: 'No Owner is paired for this bot; private owner-dm notification cannot be delivered.'
    }
  }
  const client = env.getClient(bot.id)
  if (!client) {
    return {
      ok: false,
      code: 'unavailable',
      message: `Feishu transport for ${bot.name} is offline; reconnect and retry.`
    }
  }

  const notifyId = `ntf_${randomUUID()}`
  const useAnchor = binding.chatType === 'group' && !binding.threadOrRootId.startsWith('dm:')
  const replyInThread = binding.threadOrRootId.startsWith('thread:')
  const card = buildNotifyCard({
    botName: binding.targetBot,
    notifyId,
    text: input.text,
    source: ownerDm ? { chatId: binding.chatId, domain: bot.domain } : undefined
  })
  let reply: FeishuReplyResult | undefined
  let errorMessage: string | undefined
  try {
    if (ownerDm) {
      const sent = await sendOwnerDmCard(client, ownerDm, card, notifyId, env.log)
      reply = { messageId: sent.messageId, repliedInThread: false }
    } else {
      reply = await postNewCard(
        client,
        { chatId: binding.chatId, anchorMessageId: useAnchor ? binding.lastMessageId : undefined, replyInThread },
        card,
        notifyId,
        env.log
      )
    }
  } catch (err) {
    errorMessage = errText(err)
  }

  const at = env.now()
  await env.store
    .saveRequest({
      requestId: notifyId,
      botId: bot.id,
      appId: bot.appId,
      tenantAppScope: binding.tenantAppScope,
      kind: 'notify',
      messageId: binding.lastMessageId,
      chatId: binding.chatId,
      chatType: binding.chatType,
      conversationKey: binding.conversationKey,
      senderOpenId: '',
      senderName: binding.targetBot,
      rawText: '',
      promptText: input.text,
      targetBot: binding.targetBot,
      status: 'posted',
      outcome: errorMessage ? 'failed' : 'completed',
      ownerDm,
      replyMessageId: reply?.messageId,
      repliedInThread: reply?.repliedInThread,
      progressHistory: [],
      errorMessage,
      createdAt: at,
      updatedAt: at,
      completedAt: at,
      postedAt: at,
      deadlineAt: at
    })
    .catch(() => env.log(`notify ${notifyId} history write failed`))

  if (!errorMessage) {
    await env.store.touchBinding(binding.conversationKey, at).catch(() => undefined)
  }
  env.emitSnapshot()

  if (errorMessage) {
    return { ok: false, code: 'delivery_failed', message: `Feishu rejected the message: ${errorMessage}`, notify_id: notifyId }
  }
  return { ok: true, delivery: 'new_message', notify_id: notifyId }
}
