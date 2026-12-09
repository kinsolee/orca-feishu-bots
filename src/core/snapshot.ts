// Pure builder for the redacted public BridgeSnapshot sent to the panel.
import {
  getOwnerPairingStatus,
  maskFeishuId,
  type BotConnectionSnapshot,
  type BotProfile,
  type BotProfileSnapshot,
  type BotStats,
  type BridgeRequestRecord,
  type BridgeSnapshot,
  type GlobalSettings,
  type LocalOrcaBot,
  type OwnerPairingState,
  type RegistrationSnapshot,
  type RequestSummary,
  type SetupSnapshot
} from '../types'
import { parseAllowedChatIds } from './guard'
import { summarizeText } from './request-flow'
import { buildKnownWebhookBots, maskWebhookUrl, resolveBotRoutes, summarizeBotRoutes } from './routes'
import type { BridgeStore } from './store'

export function offlineStatus(since: number): BotConnectionSnapshot {
  return { state: 'offline', since, botInfoStatus: 'idle', botInfoRetryCount: 0 }
}

export function displaySenderName(name: string | undefined): string {
  const clean = name?.trim()
  if (!clean || /^o[nuc]_[A-Za-z0-9]/.test(clean)) return 'Owner'
  return clean
}

function computeStats(list: readonly BridgeRequestRecord[]): BotStats {
  let totalRequests = 0
  let notifications = 0
  let inFlight = 0
  let completed = 0
  let failedOrTimeout = 0
  for (const r of list) {
    if (r.kind === 'notify') {
      notifications++
      continue
    }
    totalRequests++
    if (r.status === 'received' || r.status === 'dispatched') inFlight++
    else if (r.outcome === 'completed') completed++
    else if (r.outcome === 'failed' || r.outcome === 'timeout' || r.status === 'failed' || r.status === 'timeout') {
      failedOrTimeout++
    }
  }
  return { totalRequests, inFlight, completed, failedOrTimeout, notifications }
}

function maskOwnerState(rawOwner: Readonly<OwnerPairingState>): OwnerPairingState {
  return {
    ...rawOwner,
    pendingCode: rawOwner.pendingCode ? { ...rawOwner.pendingCode } : undefined,
    ownerOpenId: maskFeishuId(rawOwner.ownerOpenId),
    ownerDmChatId: maskFeishuId(rawOwner.ownerDmChatId),
    ownerUnionId: maskFeishuId(rawOwner.ownerUnionId),
    expectedOwnerOpenId: maskFeishuId(rawOwner.expectedOwnerOpenId),
    expectedOwnerUnionId: maskFeishuId(rawOwner.expectedOwnerUnionId),
    ownerName:
      rawOwner.ownerName && /^o[nuc]_[A-Za-z0-9]/.test(rawOwner.ownerName)
        ? maskFeishuId(rawOwner.ownerName)
        : rawOwner.ownerName
  }
}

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

  const botSnapshots: BotProfileSnapshot[] = bots.map((bot) => {
    const { defaultRoute, routes } = resolveBotRoutes(bot)
    const rawConn = getConnectionStatus(bot)
    const rawOwner = store.peekOwnerState(bot.id)
    const botReqs = requests.filter((r) => r.botId === bot.id)
    return {
      id: bot.id,
      name: bot.name,
      appId: bot.appId,
      domain: bot.domain,
      targetBot: defaultRoute.name,
      hasAppSecret: hasAppSecret(bot.id),
      webhookConfigured: routes.some((r) => r.webhookUrl.trim().length > 0),
      webhookUrlPreview: maskWebhookUrl(defaultRoute.webhookUrl),
      routes: summarizeBotRoutes(routes),
      allowedChatIds: parseAllowedChatIds(bot.allowedChatIds),
      allowGroupPrefixWithoutMention: bot.allowGroupPrefixWithoutMention,
      groupReplyMode: bot.groupReplyMode,
      autoConnect: bot.autoConnect,
      connection: { ...rawConn, botOpenId: maskFeishuId(rawConn.botOpenId) },
      ownerStatus: getOwnerPairingStatus(rawOwner),
      ownerPairing: maskOwnerState(rawOwner),
      stats: computeStats(botReqs),
      createdAt: bot.createdAt,
      updatedAt: bot.updatedAt
    }
  })

  const recentRequests: RequestSummary[] = requests.map((r) => ({
    requestId: r.requestId,
    botId: r.botId,
    botName: botNameById.get(r.botId) ?? r.targetBot,
    kind: r.kind ?? 'request',
    messageId: r.messageId,
    chatId: r.chatType === 'p2p' ? (maskFeishuId(r.chatId) ?? '') : r.chatId,
    chatType: r.chatType,
    threadId: r.threadId,
    conversationKey: r.conversationKey,
    targetBot: r.targetBot,
    senderName: displaySenderName(r.senderName),
    status: r.status,
    outcome: r.outcome,
    repliedToOwnerDm: r.ownerDm ? true : undefined,
    promptSummary: summarizeText(r.promptText || r.rawText, 80),
    answerPreview: r.finalAnswer ? summarizeText(r.finalAnswer, 120) : undefined,
    errorMessage: r.errorMessage,
    deliveryError: r.deliveryError,
    deliveredLate: r.deliveredLate,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt
  }))

  const totalStats = computeStats(requests)
  const connectedBots = botSnapshots.filter((b) => b.connection.state === 'connected').length
  const snapshot: BridgeSnapshot = {
    bots: botSnapshots,
    localOrcaBots: localOrcaBots.map((b) => ({ ...b })),
    knownWebhookBots: buildKnownWebhookBots(bots),
    settings: { ...settings },
    registration: { ...registration },
    setup: { ...setup, mcpLastSeenAt: store.getSetupState().mcpLastSeenAt },
    recentRequests,
    stats: {
      ...totalStats,
      connectedBots,
      totalBots: botSnapshots.length,
      dedupedMessages: store.dedupeCount(),
      bindingsCount: store.bindingCount()
    }
  }
  return snapshot
}
