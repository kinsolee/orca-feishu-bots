// Security guard: Owner pairing (6-digit code / prebound creator / cross-bot union_id reuse),
// paired `/pair` interception, group allowlist & mention/prefix rules, and notify boundary re-checks.
import { createHash, randomInt } from 'node:crypto'
import type { FeishuIncomingMessage } from '../feishu/types'
import type {
  BotRouteEntry,
  ConversationBinding,
  FeishuChatType,
  OwnerPairingState,
  PendingPairingCode
} from '../types'

export const PAIRING_TTL_MS = 10 * 60 * 1000
export const PAIRING_MAX_ATTEMPTS = 5

export function generatePairingCode(now: number): PendingPairingCode {
  return {
    code: String(randomInt(100000, 1000000)),
    createdAt: now,
    expiresAt: now + PAIRING_TTL_MS,
    attempts: 0,
    maxAttempts: PAIRING_MAX_ATTEMPTS
  }
}

export function parseAllowedChatIds(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\s,;]+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
    )
  )
}

export function stripLeadingMentions(text: string): string {
  let out = text.trim()
  while (/^@[^\s]+\s*/.test(out)) {
    out = out.replace(/^@[^\s]+\s*/, '').trimStart()
  }
  return out.trim()
}

export function isPairCommand(text: string): boolean {
  return /^\/pair(?=$|[\s:：])/i.test(text.trim())
}

export function extractPairingAttempt(text: string): string | null {
  const clean = text.trim()
  const cmdMatch = /^\/pair\s+(\d{6})$/i.exec(clean)
  if (cmdMatch) return cmdMatch[1]
  if (/^\d{6}$/.test(clean)) return clean
  return null
}

export function extractBotRouteCommand(
  text: string,
  routes: readonly BotRouteEntry[],
  options: { stripMentions?: boolean } = {}
): { matched: true; route: BotRouteEntry; prompt: string } | { matched: false; prompt: string } {
  const clean = options.stripMentions === false ? text.trim() : stripLeadingMentions(text)
  if (!clean.startsWith('/')) return { matched: false, prompt: clean }

  const body = clean.slice(1)
  const bodyLower = body.toLowerCase()

  // Match configured route names longest-first (case-insensitive) so multi-word
  // bot names (e.g. "Issue 管家") win over shorter prefixes (e.g. "Issue").
  const candidates = routes
    .map((route) => ({ route, name: route.name.trim() }))
    .filter((item) => item.name.length > 0)
    .sort((a, b) => b.name.length - a.name.length)

  for (const { route, name } of candidates) {
    if (!bodyLower.startsWith(name.toLowerCase())) continue
    const rest = body.slice(name.length)
    if (rest.length === 0) {
      return { matched: true, route, prompt: '' }
    }
    const boundary = /^(?:[\s]+[:：]?\s*|[:：]\s*)([\s\S]*)$/.exec(rest)
    if (!boundary) continue
    return { matched: true, route, prompt: boundary[1].trim() }
  }

  return { matched: false, prompt: clean }
}

export function buildBotScope(domain: string, botId: string, appId: string): string {
  return `${domain.replace(/\/+$/, '')}|${botId}|${appId}`
}

/**
 * Derives an opaque SHA-256 `conversation_key` (`conv_*`) so `chat_id` and `app_id`
 * are never exposed to the Orca Bot, automations, or logs.
 */
export function buildConversationKey(params: {
  domain: string
  botId: string
  appId: string
  targetBot: string
  chatId: string
  chatType: FeishuChatType
  threadId?: string
  rootId?: string
  messageId: string
}): { tenantAppScope: string; threadOrRootId: string; conversationKey: string } {
  const baseScope = buildBotScope(params.domain, params.botId, params.appId)
  const tenantAppScope = `${baseScope}|${params.targetBot.trim().toLowerCase()}`
  const threadOrRootId = params.threadId
    ? `thread:${params.threadId}`
    : params.rootId
      ? `root:${params.rootId}`
      : params.chatType === 'p2p'
        ? `dm:${params.chatId}`
        : `msg:${params.messageId}`
  const digest = createHash('sha256')
    .update(`${tenantAppScope}|${params.chatId}|${threadOrRootId}`)
    .digest('hex')
    .slice(0, 32)
  return { tenantAppScope, threadOrRootId, conversationKey: `conv_${digest}` }
}

export type NotifyTargetDecision =
  | { allowed: true }
  | { allowed: false; reason: 'owner_unpaired' | 'not_owner_dm' | 'group_not_allowed' | 'app_changed'; message: string }

/** Re-checks Owner pairing, bot/app scope, and group allowlist at send time. Never echoes `chat_id`. */
export function evaluateNotifyTarget(
  target: Pick<ConversationBinding, 'chatId' | 'chatType' | 'tenantAppScope'>,
  ctx: {
    ownerState: OwnerPairingState
    allowedChatIds: readonly string[]
    botScope: string
  }
): NotifyTargetDecision {
  if (!ctx.ownerState.ownerOpenId) {
    return {
      allowed: false,
      reason: 'owner_unpaired',
      message: 'No Owner is paired for this bot; proactive messages are disabled until pairing completes.'
    }
  }
  const matchesScope =
    target.tenantAppScope === ctx.botScope || target.tenantAppScope.startsWith(`${ctx.botScope}|`)
  if (!matchesScope) {
    return {
      allowed: false,
      reason: 'app_changed',
      message: 'This conversation belongs to a different or reconfigured Feishu app and can no longer be messaged.'
    }
  }
  if (target.chatType === 'p2p') {
    if (!ctx.ownerState.ownerDmChatId || target.chatId !== ctx.ownerState.ownerDmChatId) {
      return {
        allowed: false,
        reason: 'not_owner_dm',
        message: "This direct-message conversation is not the paired Owner's DM."
      }
    }
    return { allowed: true }
  }
  if (!ctx.allowedChatIds.includes(target.chatId)) {
    return {
      allowed: false,
      reason: 'group_not_allowed',
      message: 'This group conversation is no longer in the allowedChatIds allowlist.'
    }
  }
  return { allowed: true }
}

export type GuardDecision =
  | {
      action: 'dispatch'
      targetBot: string
      webhookUrl: string
      promptText: string
      replyInThreadPreferred: boolean
    }
  | {
      action: 'pair_success'
      nextOwnerState: OwnerPairingState
      replyText: string
      via: 'code' | 'prebound'
    }
  | {
      action: 'reply_only'
      nextOwnerState?: OwnerPairingState
      replyText: string
      reason:
        | 'pairing_required'
        | 'pairing_invalid'
        | 'pairing_expired'
        | 'pairing_locked'
        | 'already_paired'
        | 'unauthorized_sender'
        | 'empty_prompt'
    }
  | {
      action: 'ignore'
      reason: 'non_user_sender' | 'group_not_allowed' | 'group_missing_mention_or_prefix'
    }

export interface GuardContext {
  ownerState: OwnerPairingState
  allowedChatIds: readonly string[]
  defaultRoute: BotRouteEntry
  routes: readonly BotRouteEntry[]
  botOpenId?: string
  allowGroupPrefixWithoutMention?: boolean
  appId: string
  now: number
}

function messageMentionsBot(msg: FeishuIncomingMessage, botOpenId: string | undefined): boolean {
  if (!botOpenId || !msg.mentions || msg.mentions.length === 0) return false
  return msg.mentions.some((m) => m.openId === botOpenId)
}

function evaluatePairingVerification(
  msg: FeishuIncomingMessage,
  ownerState: OwnerPairingState,
  now: number,
  defaultBotName: string
): GuardDecision {
  const attempt = extractPairingAttempt(msg.text)
  const pending = ownerState.pendingCode
  if (!attempt) {
    return {
      action: 'reply_only',
      reason: 'pairing_required',
      replyText:
        '当前机器人尚未完成 Owner 认主。请在 Orca「Feishu Bots」面板生成 6 位配对码，然后在本私聊发送 `/pair <配对码>` 完成绑定。'
    }
  }
  if (!pending) {
    return {
      action: 'reply_only',
      reason: 'pairing_required',
      replyText: '当前没有有效的配对码。请先在 Orca「Feishu Bots」面板生成新的 6 位配对码后再发送。'
    }
  }
  if (now > pending.expiresAt) {
    return {
      action: 'reply_only',
      reason: 'pairing_expired',
      nextOwnerState: { ...ownerState, pendingCode: undefined },
      replyText: '该配对码已过期（有效期 10 分钟）。请在 Orca「Feishu Bots」面板重新生成配对码。'
    }
  }
  if (attempt === pending.code) {
    const isSameOwner = Boolean(ownerState.ownerOpenId && msg.senderOpenId === ownerState.ownerOpenId)
    const unionId = msg.senderUnionId || (isSameOwner ? ownerState.ownerUnionId : undefined)
    const ownerName = isSameOwner ? ownerState.ownerName : undefined
    return {
      action: 'pair_success',
      via: 'code',
      nextOwnerState: {
        ownerOpenId: msg.senderOpenId,
        ownerDmChatId: msg.chatId,
        ...(unionId ? { ownerUnionId: unionId } : {}),
        ...(ownerName ? { ownerName } : {}),
        pairedAt: now,
        pendingCode: undefined
      },
      replyText: `配对成功！已将当前飞书账号绑定为本机 Orca Bot (${defaultBotName}) 的唯一 Owner。现在可直接私聊发送需求，或在白名单群内 \`@机器人\` 触发。`
    }
  }
  const nextAttempts = pending.attempts + 1
  if (nextAttempts >= pending.maxAttempts) {
    return {
      action: 'reply_only',
      reason: 'pairing_locked',
      nextOwnerState: { ...ownerState, pendingCode: undefined },
      replyText: `配对码错误次数已达上限（${pending.maxAttempts} 次），当前配对码已作废。请在 Orca 面板重新生成。`
    }
  }
  return {
    action: 'reply_only',
    reason: 'pairing_invalid',
    nextOwnerState: { ...ownerState, pendingCode: { ...pending, attempts: nextAttempts } },
    replyText: `配对码不正确（剩余 ${pending.maxAttempts - nextAttempts} 次机会）。`
  }
}

function evaluateUnpairedDm(msg: FeishuIncomingMessage, ctx: GuardContext): GuardDecision {
  const { ownerState, now, defaultRoute } = ctx
  const expected = ownerState.expectedOwnerOpenId
  const expectedUnion = ownerState.expectedOwnerUnionId
  const sameApp = Boolean((expected || expectedUnion) && ctx.appId && ownerState.expectedOwnerAppId === ctx.appId)
  const matchedOpenId = Boolean(sameApp && expected && msg.senderOpenId === expected)
  const matchedUnionId = Boolean(sameApp && expectedUnion && msg.senderUnionId && msg.senderUnionId === expectedUnion)
  if (matchedOpenId || matchedUnionId) {
    const unionId = msg.senderUnionId || expectedUnion
    return {
      action: 'pair_success',
      via: 'prebound',
      nextOwnerState: {
        ownerOpenId: msg.senderOpenId,
        ownerDmChatId: msg.chatId,
        ...(unionId ? { ownerUnionId: unionId } : {}),
        ...(ownerState.ownerName ? { ownerName: ownerState.ownerName } : {}),
        ...(ownerState.copiedFromBotId ? { copiedFromBotId: ownerState.copiedFromBotId } : {}),
        pairedAt: now
      },
      replyText: ownerState.copiedFromBotId
        ? `已自动完成 Owner 认主（复用同租户已绑定机器人的 Owner 身份）。请重新发送你的需求，或在白名单群内 \`@机器人\` 触发。`
        : `已自动完成 Owner 认主：你就是一键创建该飞书机器人的账号。请重新发送你的需求，或在白名单群内 \`@机器人\` 触发。`
    }
  }
  const decision = evaluatePairingVerification(msg, ownerState, now, defaultRoute.name)
  if (sameApp && decision.action === 'reply_only') {
    return {
      ...decision,
      nextOwnerState: { ...(decision.nextOwnerState ?? ownerState), expectedOwnerMismatchAt: now }
    }
  }
  return decision
}

export function evaluateIncomingMessage(msg: FeishuIncomingMessage, ctx: GuardContext): GuardDecision {
  if (msg.senderType && msg.senderType !== 'user') {
    return { action: 'ignore', reason: 'non_user_sender' }
  }

  const { ownerState, now, defaultRoute, routes } = ctx

  if (msg.chatType === 'p2p') {
    if (!ownerState.ownerOpenId) {
      return evaluateUnpairedDm(msg, ctx)
    }

    if (msg.senderOpenId !== ownerState.ownerOpenId) {
      if (isPairCommand(msg.text) && ownerState.pendingCode) {
        return evaluatePairingVerification(msg, ownerState, now, defaultRoute.name)
      }
      return {
        action: 'reply_only',
        reason: 'unauthorized_sender',
        replyText: '抱歉，当前机器人已绑定其他 Owner，未授权的私聊消息不会唤醒 Bot。'
      }
    }

    if (isPairCommand(msg.text)) {
      return {
        action: 'reply_only',
        reason: 'already_paired',
        replyText: '你的飞书账号已完成 Owner 认主，直接发消息即可对话；如需换绑请在 Orca「Feishu Bots」面板撤销配对。'
      }
    }

    const routeMatch = extractBotRouteCommand(msg.text, routes)
    const selectedRoute = routeMatch.matched ? routeMatch.route : defaultRoute
    const promptText = routeMatch.matched ? routeMatch.prompt : msg.text.trim()
    if (!promptText) {
      return {
        action: 'reply_only',
        reason: 'empty_prompt',
        replyText: routeMatch.matched
          ? `请在 \`/${selectedRoute.name}\` 后附带具体任务内容。`
          : '请输入具体需求内容后再发送给 Orca Bot。'
      }
    }
    return {
      action: 'dispatch',
      targetBot: selectedRoute.name,
      webhookUrl: selectedRoute.webhookUrl,
      promptText,
      replyInThreadPreferred: Boolean(msg.threadId)
    }
  }

  // Group chat: opt-in allowlist + (@bot or opt-in Owner-only /<BotName> prefix) + Owner check.
  if (!ctx.allowedChatIds.includes(msg.chatId)) {
    return { action: 'ignore', reason: 'group_not_allowed' }
  }

  const mentioned = messageMentionsBot(msg, ctx.botOpenId)
  const routeMatch = extractBotRouteCommand(msg.text, routes, { stripMentions: mentioned })
  const directMentionAllowed = mentioned && !routeMatch.matched && !routeMatch.prompt.startsWith('/')
  if (!routeMatch.matched && !directMentionAllowed) {
    return { action: 'ignore', reason: 'group_missing_mention_or_prefix' }
  }
  const selectedRoute = routeMatch.matched ? routeMatch.route : defaultRoute
  const promptText = routeMatch.prompt

  if (!mentioned) {
    const isOwner = Boolean(ownerState.ownerOpenId) && msg.senderOpenId === ownerState.ownerOpenId
    if (!ctx.allowGroupPrefixWithoutMention || !isOwner) {
      return { action: 'ignore', reason: 'group_missing_mention_or_prefix' }
    }
  }

  if (!ownerState.ownerOpenId || msg.senderOpenId !== ownerState.ownerOpenId) {
    return {
      action: 'reply_only',
      reason: 'unauthorized_sender',
      replyText: `仅已配对的本机 Owner 可在白名单群内唤醒 Orca Bot (${selectedRoute.name})。`
    }
  }

  if (!promptText) {
    return {
      action: 'reply_only',
      reason: 'empty_prompt',
      replyText: routeMatch.matched
        ? `请在 \`/${selectedRoute.name}\` 后附带具体任务内容，例如：\`${mentioned ? '@机器人 ' : ''}/${selectedRoute.name} 帮我看下当前改动\`。`
        : '请在 `@机器人` 后附带具体任务内容，例如：`@机器人 帮我看下当前改动`。'
    }
  }

  return {
    action: 'dispatch',
    targetBot: selectedRoute.name,
    webhookUrl: selectedRoute.webhookUrl,
    promptText,
    replyInThreadPreferred: Boolean(msg.threadId)
  }
}
