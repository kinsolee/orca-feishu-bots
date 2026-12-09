// Pure builder for the redacted public BridgeSnapshot sent to the panel.
import {
  DEFAULT_SESSION_MODE,
  getOwnerPairingStatus,
  maskFeishuId,
  type BotConnectionSnapshot,
  type BotProfile,
  type BotStats,
  type BridgeRequestRecord,
  type BridgeSnapshot,
  type GlobalSettings,
  type LocalOrcaBot,
  type OwnerPairingState,
  type RegistrationSnapshot,
  type SetupSnapshot
} from '../types'
import { parseAllowedChatIds } from './guard'
import { summarizeText } from './request-flow'
import { buildKnownWebhookBots, maskWebhookUrl, resolveBotRoutes, summarizeBotRoutes } from './routes'
import type { BridgeStore } from './store'

export const offlineStatus = (since: number): BotConnectionSnapshot => ({
  state: 'offline', since, botInfoStatus: 'idle', botInfoRetryCount: 0
})

export const displaySenderName = (name: string | undefined): string => {
  const clean = name?.trim()
  return !clean || /^o[nuc]_[A-Za-z0-9]/.test(clean) ? 'Owner' : clean
}

function computeStats(list: readonly BridgeRequestRecord[]): BotStats {
  let totalRequests = 0, notifications = 0, inFlight = 0, completed = 0, failedOrTimeout = 0
  for (const r of list) {
    if (r.kind === 'notify') { notifications++; continue }
    totalRequests++
    if (r.status === 'received' || r.status === 'dispatched') inFlight++
    else if (r.outcome === 'completed') completed++
    else if (r.outcome === 'failed' || r.outcome === 'timeout' || r.status === 'failed' || r.status === 'timeout') failedOrTimeout++
  }
  return { totalRequests, inFlight, completed, failedOrTimeout, notifications }
}

const maskOwnerState = (o: Readonly<OwnerPairingState>): OwnerPairingState => ({
  ...o,
  pendingCode: o.pendingCode ? { ...o.pendingCode } : undefined,
  ownerOpenId: maskFeishuId(o.ownerOpenId),
  ownerDmChatId: maskFeishuId(o.ownerDmChatId),
  ownerUnionId: maskFeishuId(o.ownerUnionId),
  expectedOwnerOpenId: maskFeishuId(o.expectedOwnerOpenId),
  expectedOwnerUnionId: maskFeishuId(o.expectedOwnerUnionId),
  ownerName: o.ownerName && /^o[nuc]_[A-Za-z0-9]/.test(o.ownerName) ? maskFeishuId(o.ownerName) : o.ownerName
})

export function buildBridgeSnapshot(params: {
  store: BridgeStore
  bots: readonly BotProfile[]
  localOrcaBots?: readonly LocalOrcaBot[]
  getConnectionStatus: (bot: BotProfile) => BotConnectionSnapshot
  hasAppSecret: (botId: string) => boolean
  settings: GlobalSettings
  registration: RegistrationSnapshot
  setup: SetupSnapshot
}): BridgeSnapshot {
  const { store, bots, localOrcaBots = [], getConnectionStatus, hasAppSecret, settings, registration, setup } = params
  const requests = store.peekRequests(50)
  const botNameById = new Map(bots.map((b) => [b.id, b.name]))

  const botSnapshots = bots.map((bot) => {
    const { defaultRoute, routes } = resolveBotRoutes(bot)
    const rawConn = getConnectionStatus(bot)
    const rawOwner = store.peekOwnerState(bot.id)
    const fastUrl = bot.fastWebhookUrl?.trim() ?? ''
    return {
      id: bot.id, name: bot.name, appId: bot.appId, domain: bot.domain, targetBot: defaultRoute.name,
      hasAppSecret: hasAppSecret(bot.id),
      webhookConfigured: routes.some((r) => r.webhookUrl.trim().length > 0),
      webhookUrlPreview: maskWebhookUrl(defaultRoute.webhookUrl),
      fastWebhookConfigured: fastUrl.length > 0,
      fastWebhookUrlPreview: maskWebhookUrl(fastUrl),
      routes: summarizeBotRoutes(routes),
      allowedChatIds: parseAllowedChatIds(bot.allowedChatIds),
      allowGroupPrefixWithoutMention: bot.allowGroupPrefixWithoutMention,
      groupReplyMode: bot.groupReplyMode,
      sessionMode: bot.sessionMode === 'new' ? 'new' : DEFAULT_SESSION_MODE,
      autoConnect: bot.autoConnect,
      connection: { ...rawConn, botOpenId: maskFeishuId(rawConn.botOpenId) },
      ownerStatus: getOwnerPairingStatus(rawOwner),
      ownerPairing: maskOwnerState(rawOwner),
      stats: computeStats(requests.filter((r) => r.botId === bot.id)),
      createdAt: bot.createdAt, updatedAt: bot.updatedAt
    }
  })

  return {
    bots: botSnapshots,
    localOrcaBots: localOrcaBots.map((b) => ({ ...b })),
    knownWebhookBots: buildKnownWebhookBots(bots),
    settings: { ...settings },
    registration: { ...registration },
    setup: { ...setup, mcpLastSeenAt: store.getSetupState().mcpLastSeenAt },
    recentRequests: requests.map((r) => ({
      requestId: r.requestId, botId: r.botId, botName: botNameById.get(r.botId) ?? r.targetBot,
      kind: r.kind ?? 'request', messageId: r.messageId,
      chatId: r.chatType === 'p2p' ? (maskFeishuId(r.chatId) ?? '') : r.chatId,
      chatType: r.chatType, threadId: r.threadId, conversationKey: r.conversationKey,
      targetBot: r.targetBot, senderName: displaySenderName(r.senderName),
      status: r.status, outcome: r.outcome, repliedToOwnerDm: r.ownerDm ? true : undefined,
      promptSummary: summarizeText(r.promptText || r.rawText, 80),
      answerPreview: r.finalAnswer ? summarizeText(r.finalAnswer, 120) : undefined,
      errorMessage: r.errorMessage, deliveryError: r.deliveryError, deliveredLate: r.deliveredLate,
      createdAt: r.createdAt, updatedAt: r.updatedAt
    })),
    stats: {
      ...computeStats(requests),
      connectedBots: botSnapshots.filter((b) => b.connection.state === 'connected').length,
      totalBots: botSnapshots.length,
      dedupedMessages: store.dedupeCount(),
      bindingsCount: store.bindingCount()
    }
  }
}
