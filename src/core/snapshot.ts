// Pure builder for the redacted public BridgeSnapshot sent to the panel.
import {
  DEFAULT_SESSION_MODE,
  getOwnerPairingStatus,
  maskFeishuId,
  needsYouSettings,
  resolveNeedsYouMode,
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
import { activeRef } from './active-scope'
import { parseAllowedChatIds } from './guard'
import { buildKnownWebhookBots, maskWebhookUrl, resolveBotRoutes, summarizeBotRoutes } from './routes'
import type { BridgeStore } from './store'
import { toRequestSummary } from './usage-rollup'

export const offlineStatus = (since: number): BotConnectionSnapshot => ({
  state: 'offline', since, botInfoStatus: 'idle', botInfoRetryCount: 0
})

export const displaySenderName = (name: string | undefined): string => {
  const clean = name?.trim()
  return !clean || /^o[nuc]_[A-Za-z0-9]/.test(clean) ? 'Owner' : clean
}

const emptyStats = (): BotStats => ({
  totalRequests: 0,
  inFlight: 0,
  completed: 0,
  failedOrTimeout: 0,
  notifications: 0
})

function accumulateStats(
  allRequests: readonly BridgeRequestRecord[]
): { globalStats: BotStats; statsByBot: Map<string, BotStats> } {
  const globalStats = emptyStats()
  const statsByBot = new Map<string, BotStats>()
  for (let i = 0; i < allRequests.length; i++) {
    const r = allRequests[i]
    if (r.denialReason) continue
    let botStats = statsByBot.get(r.botId)
    if (!botStats) {
      botStats = emptyStats()
      statsByBot.set(r.botId, botStats)
    }
    if (r.kind === 'notify') {
      globalStats.notifications++
      botStats.notifications++
      continue
    }
    globalStats.totalRequests++
    botStats.totalRequests++
    if (r.status === 'received' || r.status === 'dispatched') {
      globalStats.inFlight++
      botStats.inFlight++
    } else if (r.outcome === 'completed') {
      globalStats.completed++
      botStats.completed++
    } else if (r.outcome === 'failed' || r.outcome === 'timeout' || r.status === 'failed' || r.status === 'timeout') {
      globalStats.failedOrTimeout++
      botStats.failedOrTimeout++
    }
  }
  return { globalStats, statsByBot }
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
  const allRequests = store.peekRequests(500)
  const requests = allRequests.slice(0, 50)
  const { globalStats, statsByBot } = accumulateStats(allRequests)
  const botNameById = new Map<string, string>()
  let connectedBots = 0

  const botSnapshots = bots.map((bot) => {
    botNameById.set(bot.id, bot.name)
    const { defaultRoute, routes } = resolveBotRoutes(bot)
    const rawConn = getConnectionStatus(bot)
    if (rawConn.state === 'connected') connectedBots++
    const rawOwner = store.peekOwnerState(bot.id)
    const groupUrl = bot.groupWebhookUrl?.trim() ?? ''
    const fastUrl = bot.fastWebhookUrl?.trim() ?? ''
    return {
      id: bot.id, name: bot.name, appId: bot.appId, domain: bot.domain, targetBot: defaultRoute.name,
      hasAppSecret: hasAppSecret(bot.id),
      webhookConfigured: routes.some((r) => r.webhookUrl.trim().length > 0),
      webhookUrlPreview: maskWebhookUrl(defaultRoute.webhookUrl),
      groupWebhookConfigured: groupUrl.length > 0,
      fastWebhookConfigured: fastUrl.length > 0,
      groupWebhookUrlPreview: maskWebhookUrl(groupUrl),
      fastWebhookUrlPreview: maskWebhookUrl(fastUrl),
      routes: summarizeBotRoutes(routes),
      allowedChatIds: parseAllowedChatIds(bot.allowedChatIds),
      enableOutboundMessages: bot.enableOutboundMessages === true,
      activeRef: activeRef(bot, rawOwner),
      enableActiveMessaging: bot.enableActiveMessaging === true,
      ...needsYouSettings(resolveNeedsYouMode(bot)),
      enableAttachments: bot.enableAttachments === true,
      attachmentLookbackMinutes: bot.attachmentLookbackMinutes ?? 10,
      enableMemberAccess: bot.enableMemberAccess === true,
      groupAccess: structuredClone(bot.groupAccess ?? {}),
      memberRejectionText: bot.memberRejectionText,
      recentMemberRejections: store.getMemberRejections(bot.id, bot.appId),
      allowedFileRoots: [...(bot.allowedFileRoots ?? [])],
      allowGroupPrefixWithoutMention: bot.allowGroupPrefixWithoutMention,
      groupReplyMode: bot.groupReplyMode,
      sessionMode: bot.sessionMode === 'new' ? 'new' : DEFAULT_SESSION_MODE,
      autoConnect: bot.autoConnect,
      connection: { ...rawConn, botOpenId: maskFeishuId(rawConn.botOpenId) },
      ownerStatus: getOwnerPairingStatus(rawOwner),
      ownerPairing: maskOwnerState(rawOwner),
      stats: statsByBot.get(bot.id) ?? emptyStats(),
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
    recentRequests: requests.map((r) => toRequestSummary(r, botNameById)),
    stats: {
      ...globalStats,
      connectedBots,
      totalBots: botSnapshots.length,
      dedupedMessages: store.dedupeCount(),
      bindingsCount: store.bindingCount(),
      retainedRequests: allRequests.length
    }
  }
}
