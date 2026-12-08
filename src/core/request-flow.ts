// Delivery helpers for Feishu cards: in-place quoted reply vs owner-dm private reply,
// terminal card patching/fallback, late post-timeout delivery, and proactive notify delivery.
import { randomUUID } from 'node:crypto'
import type { CallbackOutcome } from '../bridge/callback-server'
import { buildNotifyCard, buildStageCard, type BuildStageCardParams } from '../feishu/cards'
import type { FeishuClient, FeishuIncomingMessage, FeishuReplyResult } from '../feishu/types'
import type { BotProfile, BridgeRequestRecord, ConversationBinding, OwnerPairingState } from '../types'
import { buildBotScope, evaluateNotifyTarget, parseAllowedChatIds, type NotifyTargetDecision } from './guard'
import type { BridgeStore } from './store'

export interface DeliveryEnv {
  store: BridgeStore
  getBot: (botId: string) => BotProfile | undefined
  getClient: (botId: string) => FeishuClient | null
  emitSnapshot: () => void
  now: () => number
  log: (msg: string) => void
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
  params: Omit<BuildStageCardParams, 'botName' | 'requestId' | 'promptPreview' | 'source'>
): Record<string, unknown> {
  return buildStageCard({
    ...params,
    botName: record.targetBot,
    requestId: record.requestId,
    promptPreview: record.promptText,
    source: record.ownerDm ? { chatId: record.chatId, domain: bot?.domain ?? 'https://open.feishu.cn' } : undefined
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

function evaluateOwnerDmLateTarget(
  ownerDm: NonNullable<BridgeRequestRecord['ownerDm']>,
  tenantAppScope: string,
  bot: BotProfile,
  ownerState: OwnerPairingState
): NotifyTargetDecision {
  const botScope = buildBotScope(bot.domain, bot.id, bot.appId)
  if (!(tenantAppScope === botScope || tenantAppScope.startsWith(`${botScope}|`))) {
    return {
      allowed: false,
      reason: 'app_changed',
      message: 'This conversation belongs to a previously configured Feishu app and can no longer be messaged.'
    }
  }
  if (!ownerState.ownerOpenId || ownerState.ownerOpenId !== ownerDm.openId) {
    return {
      allowed: false,
      reason: 'not_owner_dm',
      message: 'The Owner this request replied to privately is no longer paired.'
    }
  }
  return { allowed: true }
}

export async function deliverTerminalCard(env: DeliveryEnv, staged: BridgeRequestRecord): Promise<CallbackOutcome> {
  const outcome = staged.outcome!
  const bot = env.getBot(staged.botId)
  const client = bot ? env.getClient(bot.id) : null
  if (!client) {
    return recordDeliveryFailure(env, staged, 'Feishu transport not connected')
  }

  const card = buildRecordCard(staged, bot, {
    stage: outcome,
    progressHistory: staged.progressHistory,
    finalAnswer: staged.finalAnswer,
    errorMessage: staged.errorMessage
  })

  let replyMessageId: string | undefined
  let repliedInThread = staged.repliedInThread
  let lastError = ''
  if (staged.progressMessageId) {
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
      if (staged.ownerDm) {
        replyMessageId = (await sendOwnerDmCard(client, staged.ownerDm, card, terminalUuid, env.log)).messageId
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

  try {
    if (staged.reactionId) await client.deleteReaction(staged.messageId, staged.reactionId)
    if (outcome === 'completed' && !staged.ownerDm) await client.addReaction(staged.messageId, 'DONE')
  } catch (err) {
    env.log(`reaction update failed for ${staged.requestId}: ${errText(err)}`)
  }

  const postedAt = env.now()
  await env.store.updateRequest(staged.requestId, (cur) => ({
    ...cur,
    status: 'posted',
    replyMessageId,
    repliedInThread: repliedInThread ?? cur.repliedInThread,
    deliveryError: undefined,
    postedAt,
    updatedAt: postedAt
  }))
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
  const client = env.getClient(bot.id)
  if (!client) {
    return {
      ok: false,
      code: 'unavailable',
      message: `Request ${requestId} timed out and ${bot.name} is offline; reconnect and retry.`
    }
  }
  const ownerState = env.store.getOwnerState(bot.id)
  const tenantAppScope =
    env.store.getBinding(existing.conversationKey)?.tenantAppScope ??
    buildBotScope(bot.domain, existing.botId, existing.appId)
  const decision = existing.ownerDm
    ? evaluateOwnerDmLateTarget(existing.ownerDm, tenantAppScope, bot, ownerState)
    : evaluateNotifyTarget(
        { chatId: existing.chatId, chatType: existing.chatType, tenantAppScope },
        {
          ownerState,
          allowedChatIds: parseAllowedChatIds(bot.allowedChatIds),
          botScope: buildBotScope(bot.domain, bot.id, bot.appId)
        }
      )
  if (!decision.allowed) {
    env.log(`late ${outcome} for ${requestId} rejected (${decision.reason})`)
    return {
      ok: false,
      code: 'forbidden',
      message: `Request ${requestId} timed out and its conversation can no longer receive messages: ${decision.message}`
    }
  }

  lateDeliveries.add(requestId)
  try {
    const card = buildRecordCard(existing, bot, {
      stage: outcome,
      progressHistory: existing.progressHistory,
      finalAnswer: detail.finalAnswer,
      errorMessage: detail.errorMessage,
      note: '该请求此前已等待超时，以下是 Bot 稍后回传的结果。'
    })
    let reply: FeishuReplyResult
    try {
      reply = existing.ownerDm
        ? {
            ...(await sendOwnerDmCard(client, existing.ownerDm, card, `${requestId}-late`.slice(0, 50), env.log)),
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

    if (outcome === 'completed' && !existing.ownerDm) {
      await client.addReaction(existing.messageId, 'DONE').catch(() => undefined)
    }

    const at = env.now()
    await env.store.updateRequest(requestId, (cur) => ({
      ...cur,
      status: 'posted',
      outcome,
      finalAnswer: detail.finalAnswer ?? cur.finalAnswer,
      errorMessage: outcome === 'completed' ? undefined : detail.errorMessage,
      deliveredLate: true,
      deliveryError: undefined,
      replyMessageId: reply.messageId || cur.replyMessageId,
      repliedInThread: reply.repliedInThread,
      completedAt: at,
      postedAt: at,
      updatedAt: at
    }))
    env.log(`late ${outcome} for ${requestId} delivered as new_message`)
    env.emitSnapshot()
    return {
      ok: true,
      delivery: 'new_message',
      message: `Request ${requestId} had already timed out; the ${outcome === 'completed' ? 'answer' : 'error'} was delivered as a new message.`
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
  const decision = evaluateNotifyTarget(binding, {
    ownerState: env.store.getOwnerState(bot.id),
    allowedChatIds: parseAllowedChatIds(bot.allowedChatIds),
    botScope: buildBotScope(bot.domain, bot.id, bot.appId)
  })
  if (!decision.allowed) {
    env.log(`notify rejected (${decision.reason}) for ${binding.targetBot} ${binding.chatType} conversation`)
    return { ok: false, code: 'forbidden', message: decision.message }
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
  const card = buildNotifyCard({ botName: binding.targetBot, notifyId, text: input.text })
  let reply: FeishuReplyResult | undefined
  let errorMessage: string | undefined
  try {
    reply = await postNewCard(
      client,
      { chatId: binding.chatId, anchorMessageId: useAnchor ? binding.lastMessageId : undefined, replyInThread },
      card,
      notifyId,
      env.log
    )
  } catch (err) {
    errorMessage = errText(err)
  }

  const at = env.now()
  await env.store
    .saveRequest({
      requestId: notifyId,
      botId: bot.id,
      appId: bot.appId,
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
