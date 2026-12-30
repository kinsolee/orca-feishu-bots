// Security guard: Owner pairing (6-digit code / prebound creator / cross-bot union_id reuse),
// paired `/pair` interception, group allowlist & mention/prefix rules, and notify boundary re-checks.
import { createHash, randomInt } from 'node:crypto'
import { DEFAULT_MEMBER_REJECTION, resolveMemberIdentity } from './member-access'
import type { GroupAccess, MemberIdentity } from '../types'
import type { FeishuIncomingMessage } from '../feishu/types'
import type { BotRouteEntry, ConversationBinding, FeishuChatType, OwnerPairingState, PendingPairingCode } from '../types'

export const PAIRING_TTL_MS = 10 * 60 * 1000
export const PAIRING_MAX_ATTEMPTS = 5

export const generatePairingCode = (now: number): PendingPairingCode => ({
  code: String(randomInt(100000, 1000000)),
  createdAt: now,
  expiresAt: now + PAIRING_TTL_MS,
  attempts: 0,
  maxAttempts: PAIRING_MAX_ATTEMPTS
})

export const parseAllowedChatIds = (raw: string): string[] =>
  Array.from(new Set(raw.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean)))

export function stripLeadingMentions(text: string): string {
  let out = text.trim()
  while (/^@[^\s]+\s*/.test(out)) out = out.replace(/^@[^\s]+\s*/, '').trimStart()
  return out.trim()
}

export const isPairCommand = (text: string): boolean => /^\/pair(?=$|[\s:：])/i.test(text.trim())

export type LocalCommandName = 'status' | 'bots' | 'cancel' | 'help'

export function extractLocalCommand(text: string, options: { stripMentions?: boolean } = {}): LocalCommandName | null {
  const clean = options.stripMentions === false ? text.trim() : stripLeadingMentions(text)
  const m = /^\/(status|bots|cancel|help)\s*$/i.exec(clean)
  return m ? (m[1].toLowerCase() as LocalCommandName) : null
}

export function extractPairingAttempt(text: string): string | null {
  const clean = text.trim()
  return /^\/pair\s+(\d{6})$/i.exec(clean)?.[1] ?? (/^\d{6}$/.test(clean) ? clean : null)
}

export function extractBotRouteCommand(
  text: string,
  routes: readonly BotRouteEntry[],
  options: { stripMentions?: boolean } = {}
): { matched: true; route: BotRouteEntry; prompt: string } | { matched: false; prompt: string } {
  const clean = options.stripMentions === false ? text.trim() : stripLeadingMentions(text)
  if (!clean.startsWith('/')) return { matched: false, prompt: clean }

  const body = clean.slice(1), bodyLower = body.toLowerCase()
  // Longest-first (case-insensitive) so multi-word bot names beat shorter prefixes.
  const candidates = routes.map((route) => ({ route, name: route.name.trim() })).filter((x) => x.name).sort((a, b) => b.name.length - a.name.length)

  for (const { route, name } of candidates) {
    if (!bodyLower.startsWith(name.toLowerCase())) continue
    const rest = body.slice(name.length)
    if (!rest) return { matched: true, route, prompt: '' }
    const boundary = /^(?:[\s]+[:：]?\s*|[:：]\s*)([\s\S]*)$/.exec(rest)
    if (boundary) return { matched: true, route, prompt: boundary[1].trim() }
  }
  return { matched: false, prompt: clean }
}

export const buildBotScope = (domain: string, botId: string, appId: string): string =>
  `${domain.replace(/\/+$/, '')}|${botId}|${appId}`

/** Derives an opaque SHA-256 `conversation_key` (`conv_*`) so `chat_id` and `app_id` never leak. */
export function buildConversationKey(p: {
  domain: string; botId: string; appId: string; targetBot: string
  chatId: string; chatType: FeishuChatType; threadId?: string; rootId?: string; messageId: string
}): { tenantAppScope: string; threadOrRootId: string; conversationKey: string } {
  const tenantAppScope = `${buildBotScope(p.domain, p.botId, p.appId)}|${p.targetBot.trim().toLowerCase()}`
  const threadOrRootId = p.threadId ? `thread:${p.threadId}` : p.rootId ? `root:${p.rootId}` : p.chatType === 'p2p' ? `dm:${p.chatId}` : `msg:${p.messageId}`
  const digest = createHash('sha256').update(`${tenantAppScope}|${p.chatId}|${threadOrRootId}`).digest('hex').slice(0, 32)
  return { tenantAppScope, threadOrRootId, conversationKey: `conv_${digest}` }
}

export type NotifyTargetDecision =
  | { allowed: true }
  | { allowed: false; reason: 'owner_unpaired' | 'not_owner_dm' | 'group_not_allowed' | 'app_changed'; message: string }

/** Re-checks Owner pairing, bot/app scope, and group allowlist at send time. Never echoes `chat_id`. */
export function evaluateNotifyTarget(
  target: Pick<ConversationBinding, 'chatId' | 'chatType' | 'tenantAppScope'>,
  ctx: { ownerState: OwnerPairingState; allowedChatIds: readonly string[]; botScope: string }
): NotifyTargetDecision {
  if (!ctx.ownerState.ownerOpenId) {
    return { allowed: false, reason: 'owner_unpaired', message: 'No Owner is paired for this bot; proactive messages are disabled until pairing completes.' }
  }
  if (target.tenantAppScope !== ctx.botScope && !target.tenantAppScope.startsWith(`${ctx.botScope}|`)) {
    return { allowed: false, reason: 'app_changed', message: 'This conversation belongs to a different or reconfigured Feishu app and can no longer be messaged.' }
  }
  if (target.chatType === 'p2p') {
    return ctx.ownerState.ownerDmChatId && target.chatId === ctx.ownerState.ownerDmChatId
      ? { allowed: true }
      : { allowed: false, reason: 'not_owner_dm', message: "This direct-message conversation is not the paired Owner's DM." }
  }
  return ctx.allowedChatIds.includes(target.chatId)
    ? { allowed: true }
    : { allowed: false, reason: 'group_not_allowed', message: 'This group conversation is no longer in the allowedChatIds allowlist.' }
}

export type GuardDecision =
  | { action: 'dispatch'; targetBot: string; webhookUrl: string; promptText: string; replyInThreadPreferred: boolean; routeExplicit?: boolean; identity?: MemberIdentity }
  | { action: 'local_command'; command: LocalCommandName; replyInThreadPreferred: boolean }
  | { action: 'pair_success'; nextOwnerState: OwnerPairingState; replyText: string; via: 'code' | 'prebound' }
  | {
      action: 'reply_only'
      nextOwnerState?: OwnerPairingState
      replyText: string
      reason: 'pairing_required' | 'pairing_invalid' | 'pairing_expired' | 'pairing_locked' | 'already_paired' | 'unauthorized_sender' | 'empty_prompt' | 'member_denied' | 'member_command_denied' | 'member_rate_limited' | 'member_notice_throttled'
    }
  | { action: 'ignore'; reason: 'non_user_sender' | 'group_not_allowed' | 'group_missing_mention_or_prefix' }

export interface GuardContext {
  ownerState: OwnerPairingState
  allowedChatIds: readonly string[]
  defaultRoute: BotRouteEntry
  routes: readonly BotRouteEntry[]
  botOpenId?: string
  topicFollowupRoute?: BotRouteEntry
  allowGroupPrefixWithoutMention?: boolean
  enableMemberAccess?: boolean
  groupAccess?: Record<string, GroupAccess>
  memberRejectionText?: string
  appId: string
  now: number
}

const omitPendingCode = ({ pendingCode: _drop, ...rest }: OwnerPairingState): OwnerPairingState => rest

function evaluatePairingVerification(msg: FeishuIncomingMessage, ownerState: OwnerPairingState, now: number, defaultBotName: string): GuardDecision {
  const attempt = extractPairingAttempt(msg.text), pending = ownerState.pendingCode
  if (!attempt) {
    return { action: 'reply_only', reason: 'pairing_required', replyText: '当前机器人尚未完成 Owner 认主。请在 Orca「Feishu Bots」面板生成 6 位配对码，然后在本私聊发送 `/pair <配对码>` 完成绑定。' }
  }
  if (!pending) {
    return { action: 'reply_only', reason: 'pairing_required', replyText: '当前没有有效的配对码。请先在 Orca「Feishu Bots」面板生成新的 6 位配对码后再发送。' }
  }
  if (now > pending.expiresAt) {
    return { action: 'reply_only', reason: 'pairing_expired', nextOwnerState: omitPendingCode(ownerState), replyText: '该配对码已过期（有效期 10 分钟）。请在 Orca「Feishu Bots」面板重新生成配对码。' }
  }
  if (attempt === pending.code) {
    const isSameOwner = Boolean(ownerState.ownerOpenId && msg.senderOpenId === ownerState.ownerOpenId)
    const unionId = msg.senderUnionId || (isSameOwner ? ownerState.ownerUnionId : undefined)
    const ownerName = isSameOwner ? ownerState.ownerName : undefined
    return {
      action: 'pair_success', via: 'code',
      nextOwnerState: {
        ownerOpenId: msg.senderOpenId, ownerDmChatId: msg.chatId,
        ...(unionId ? { ownerUnionId: unionId } : {}), ...(ownerName ? { ownerName } : {}),
        pairedAt: now
      },
      replyText: `配对成功！已将当前飞书账号绑定为本机 Orca Bot (${defaultBotName}) 的唯一 Owner。现在可直接私聊发送需求，或在白名单群内 \`@机器人\` 触发。`
    }
  }
  const nextAttempts = pending.attempts + 1
  if (nextAttempts >= pending.maxAttempts) {
    return { action: 'reply_only', reason: 'pairing_locked', nextOwnerState: omitPendingCode(ownerState), replyText: `配对码错误次数已达上限（${pending.maxAttempts} 次），当前配对码已作废。请在 Orca 面板重新生成。` }
  }
  return {
    action: 'reply_only', reason: 'pairing_invalid',
    nextOwnerState: { ...ownerState, pendingCode: { ...pending, attempts: nextAttempts } },
    replyText: `配对码不正确（剩余 ${pending.maxAttempts - nextAttempts} 次机会）。`
  }
}

function evaluateUnpairedDm(msg: FeishuIncomingMessage, ctx: GuardContext): GuardDecision {
  const { ownerState, now, defaultRoute } = ctx
  const { expectedOwnerOpenId: expOpen, expectedOwnerUnionId: expUnion } = ownerState
  const sameApp = Boolean((expOpen || expUnion) && ctx.appId && ownerState.expectedOwnerAppId === ctx.appId)
  if (sameApp && ((expOpen && msg.senderOpenId === expOpen) || (expUnion && msg.senderUnionId && msg.senderUnionId === expUnion))) {
    const unionId = msg.senderUnionId || expUnion
    return {
      action: 'pair_success', via: 'prebound',
      nextOwnerState: {
        ownerOpenId: msg.senderOpenId, ownerDmChatId: msg.chatId,
        ...(unionId ? { ownerUnionId: unionId } : {}),
        ...(ownerState.ownerName ? { ownerName: ownerState.ownerName } : {}),
        ...(ownerState.copiedFromBotId ? { copiedFromBotId: ownerState.copiedFromBotId } : {}),
        pairedAt: now
      },
      replyText: ownerState.copiedFromBotId
        ? '已自动完成 Owner 认主（复用同租户已绑定机器人的 Owner 身份）。请重新发送你的需求，或在白名单群内 `@机器人` 触发。'
        : '已自动完成 Owner 认主：你就是一键创建该飞书机器人的账号。请重新发送你的需求，或在白名单群内 `@机器人` 触发。'
    }
  }
  const decision = evaluatePairingVerification(msg, ownerState, now, defaultRoute.name)
  return sameApp && decision.action === 'reply_only'
    ? { ...decision, nextOwnerState: { ...(decision.nextOwnerState ?? ownerState), expectedOwnerMismatchAt: now } }
    : decision
}

export function evaluateIncomingMessage(msg: FeishuIncomingMessage, ctx: GuardContext): GuardDecision {
  if (msg.senderType && msg.senderType !== 'user') return { action: 'ignore', reason: 'non_user_sender' }
  const { ownerState, now, defaultRoute, routes } = ctx

  if (msg.chatType === 'p2p') {
    if (!ownerState.ownerOpenId) return evaluateUnpairedDm(msg, ctx)
    if (msg.senderOpenId !== ownerState.ownerOpenId) {
      return isPairCommand(msg.text) && ownerState.pendingCode
        ? evaluatePairingVerification(msg, ownerState, now, defaultRoute.name)
        : { action: 'reply_only', reason: 'unauthorized_sender', replyText: '抱歉，当前机器人已绑定其他 Owner，未授权的私聊消息不会唤醒 Bot。' }
    }
    if (isPairCommand(msg.text)) {
      return { action: 'reply_only', reason: 'already_paired', replyText: '你的飞书账号已完成 Owner 认主，直接发消息即可对话；如需换绑请在 Orca「Feishu Bots」面板撤销配对。' }
    }
    const match = extractBotRouteCommand(msg.text, routes)
    if (!match.matched) {
      const localCmd = extractLocalCommand(msg.text)
      if (localCmd) return { action: 'local_command', command: localCmd, replyInThreadPreferred: Boolean(msg.threadId) }
    }
    const route = match.matched ? match.route : defaultRoute
    const promptText = match.matched ? match.prompt : msg.text.trim()
    if (!promptText) {
      return { action: 'reply_only', reason: 'empty_prompt', replyText: match.matched ? `请在 \`/${route.name}\` 后附带具体任务内容。` : '请输入具体需求内容后再发送给 Orca Bot。' }
    }
    const identity = ctx.enableMemberAccess ? resolveMemberIdentity({ senderOpenId: msg.senderOpenId, senderName: msg.senderName, ownerOpenId: ownerState.ownerOpenId, ownerName: ownerState.ownerName }) : undefined
    return { action: 'dispatch', targetBot: route.name, webhookUrl: route.webhookUrl, promptText, replyInThreadPreferred: Boolean(msg.threadId), routeExplicit: match.matched, ...(identity ? { identity } : {}) }
  }

  if (!ctx.allowedChatIds.includes(msg.chatId)) return { action: 'ignore', reason: 'group_not_allowed' }
  const mentioned = Boolean(ctx.botOpenId && msg.mentions?.some((m) => m.openId === ctx.botOpenId))
  if (!mentioned && ctx.topicFollowupRoute && msg.threadId && !msg.mentions.length && !msg.inferredSender &&
      msg.senderType === 'user' && ownerState.ownerOpenId && msg.senderOpenId === ownerState.ownerOpenId &&
      msg.text.trim() && !/@所有人|@_all\b|@_user_\d+|<at\b/i.test(msg.text)) {
    const command = extractLocalCommand(msg.text, { stripMentions: false })
    if (command) return { action: 'local_command', command, replyInThreadPreferred: true }
    const route = ctx.topicFollowupRoute
    const identity = ctx.enableMemberAccess ? resolveMemberIdentity({ senderOpenId: msg.senderOpenId,
      ownerOpenId: ownerState.ownerOpenId, ownerName: ownerState.ownerName }) : undefined
    return { action: 'dispatch', targetBot: route.name, webhookUrl: route.webhookUrl, promptText: msg.text.trim(),
      replyInThreadPreferred: true, ...(identity ? { identity } : {}) }
  }
  if (!mentioned) return { action: 'ignore', reason: 'group_missing_mention_or_prefix' }
  const match = extractBotRouteCommand(msg.text, routes, { stripMentions: mentioned })
  const localCmd = !match.matched ? extractLocalCommand(msg.text, { stripMentions: mentioned }) : null
  if (!match.matched && !localCmd && !(mentioned && !match.prompt.startsWith('/'))) return { action: 'ignore', reason: 'group_missing_mention_or_prefix' }

  const route = match.matched ? match.route : defaultRoute
  const isOwner = Boolean(ownerState.ownerOpenId) && msg.senderOpenId === ownerState.ownerOpenId
  const identity = ctx.enableMemberAccess && ownerState.ownerOpenId
    ? resolveMemberIdentity({ senderOpenId: msg.senderOpenId, senderName: msg.senderName, ownerOpenId: ownerState.ownerOpenId, ownerName: ownerState.ownerName, access: ctx.groupAccess?.[msg.chatId] })
    : undefined
  if (ctx.enableMemberAccess && ownerState.ownerOpenId && (!identity || (extractLocalCommand(msg.text, { stripMentions: mentioned }) && !isOwner))) {
    return { action: 'reply_only', reason: identity ? 'member_command_denied' : 'member_denied', replyText: identity ? '只有 Owner 可以使用本地指令。' : ctx.memberRejectionText?.trim() || DEFAULT_MEMBER_REJECTION }
  }
  if (!isOwner && !identity) {
    return { action: 'reply_only', reason: 'unauthorized_sender', replyText: `仅已配对的本机 Owner 可在白名单群内唤醒 Orca Bot (${route.name})。` }
  }
  if (localCmd) return { action: 'local_command', command: localCmd, replyInThreadPreferred: Boolean(msg.threadId) }
  if (!match.prompt) {
    return {
      action: 'reply_only', reason: 'empty_prompt',
      replyText: match.matched
        ? `请在 \`/${route.name}\` 后附带具体任务内容，例如：\`${mentioned ? '@机器人 ' : ''}/${route.name} 帮我看下当前改动\`。`
        : '请在 `@机器人` 后附带具体任务内容，例如：`@机器人 帮我看下当前改动`。'
    }
  }
  return { action: 'dispatch', targetBot: route.name, webhookUrl: route.webhookUrl, promptText: match.prompt, replyInThreadPreferred: Boolean(msg.threadId), routeExplicit: match.matched, ...(identity ? { identity } : {}) }
}
