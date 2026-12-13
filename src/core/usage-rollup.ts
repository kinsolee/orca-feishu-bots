// Pure Daily Usage Rollup accounting, delta updates, request filtering, and usage report aggregation.
import {
  maskFeishuId,
  type BotProfile,
  type BridgeRequestRecord,
  type DailyUsageBucket,
  type RequestQueryInput,
  type RequestQueryResult,
  type RequestSummary,
  type StorageStats,
  type TimeRangePreset,
  type TokenCounts,
  type UsageBreakdownRow,
  type UsageDailyRow,
  type UsageReportInput,
  type UsageReportResult
} from '../types'
import { addTokenCounts, emptyTokenCounts, makeTokenCounts, PRICING_CURRENCY, PRICING_TABLE_VERSION } from './pricing'
import { summarizeText } from './request-flow'
import { displaySenderName } from './snapshot'

export const UNATTRIBUTED_MODEL_KEY = '__unattributed__'
const DEFAULT_PAGE_LIMIT = 30
const MAX_PAGE_LIMIT = 200
const DAY_MS = 86_400_000

export function localDateKey(timestampMs: number): string {
  const d = new Date(timestampMs)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function bucketKeyOf(parts: {
  date: string
  botId: string
  targetBot: string
  chatType: 'p2p' | 'group'
  repliedToOwnerDm: boolean
  model: string
}): string {
  return [
    parts.date,
    parts.botId,
    parts.targetBot,
    parts.chatType,
    parts.repliedToOwnerDm ? '1' : '0',
    parts.model
  ].join('|')
}

function subtractTokenCounts(a: TokenCounts, b: TokenCounts): TokenCounts {
  return makeTokenCounts({
    input: Math.max(0, a.input - b.input),
    output: Math.max(0, a.output - b.output),
    cacheRead: Math.max(0, a.cacheRead - b.cacheRead),
    cacheWrite: Math.max(0, a.cacheWrite - b.cacheWrite),
    cacheWrite5m: Math.max(0, (a.cacheWrite5m ?? 0) - (b.cacheWrite5m ?? 0)),
    cacheWrite1h: Math.max(0, (a.cacheWrite1h ?? 0) - (b.cacheWrite1h ?? 0)),
    reasoning: Math.max(0, (a.reasoning ?? 0) - (b.reasoning ?? 0))
  })
}

function isBucketZero(b: DailyUsageBucket): boolean {
  return (
    b.requests <= 0 &&
    b.completed <= 0 &&
    b.failedOrTimeout <= 0 &&
    b.notifications <= 0 &&
    b.primaryTokens.total <= 0 &&
    b.downstreamTokens.total <= 0 &&
    b.unpricedTokens <= 0 &&
    Math.abs(b.costUsd) < 1e-9
  )
}

/**
 * Converts a single `BridgeRequestRecord` into its exact `DailyUsageBucket[]` contribution.
 * Guarantees that `requests`/`completed`/`failedOrTimeout`/`notifications` are counted ONCE
 * (on the primary/dominant model bucket) even when a request spans multiple models.
 */
export function buildRequestRollupEntries(record: BridgeRequestRecord): DailyUsageBucket[] {
  if (record.denialReason) return []
  const date = localDateKey(record.createdAt)
  const isNotify = record.kind === 'notify'
  const requests = isNotify ? 0 : 1
  const notifications = isNotify ? 1 : 0
  const completed = !isNotify && record.outcome === 'completed' ? 1 : 0
  const failedOrTimeout =
    !isNotify &&
    (record.outcome === 'failed' || record.outcome === 'timeout' || record.status === 'failed' || record.status === 'timeout')
      ? 1
      : 0

  const base = {
    date,
    botId: record.botId,
    targetBot: record.targetBot,
    chatType: record.chatType,
    repliedToOwnerDm: Boolean(record.ownerDm)
  }

  const usage = record.usage
  if (!usage || usage.byModel.length === 0) {
    const model = UNATTRIBUTED_MODEL_KEY
    return [
      {
        ...base,
        model,
        key: bucketKeyOf({ ...base, model }),
        requests,
        completed,
        failedOrTimeout,
        notifications,
        primaryTokens: emptyTokenCounts(),
        downstreamTokens: emptyTokenCounts(),
        costUsd: 0,
        unpricedTokens: 0
      }
    ]
  }

  // Split each model's tokens between primary vs downstream cleanly so sums equal usage.primary and usage.downstream.
  let remainingPrimary = usage.primary
  const primaryModelHint = usage.nodes?.find((n) => n.role === 'primary')?.model
  const orderedModels = [...usage.byModel]
  if (primaryModelHint) {
    const idx = orderedModels.findIndex((m) => m.model === primaryModelHint)
    if (idx > 0) {
      const [item] = orderedModels.splice(idx, 1)
      orderedModels.unshift(item)
    }
  }

  return orderedModels.map((entry, idx) => {
    const isPrimaryRow = idx === 0
    let pTokens: TokenCounts
    let dTokens: TokenCounts

    if (orderedModels.length === 1) {
      pTokens = usage.primary
      dTokens = usage.downstream
    } else if (remainingPrimary.total > 0) {
      const pInput = Math.min(entry.tokens.input, remainingPrimary.input)
      const pOutput = Math.min(entry.tokens.output, remainingPrimary.output)
      const pCacheRead = Math.min(entry.tokens.cacheRead, remainingPrimary.cacheRead)
      const pCacheWrite = Math.min(entry.tokens.cacheWrite, remainingPrimary.cacheWrite)
      const pCw5m = Math.min(entry.tokens.cacheWrite5m ?? 0, remainingPrimary.cacheWrite5m ?? 0)
      const pCw1h = Math.min(entry.tokens.cacheWrite1h ?? 0, remainingPrimary.cacheWrite1h ?? 0)
      const pReasoning = Math.min(entry.tokens.reasoning ?? 0, remainingPrimary.reasoning ?? 0)
      pTokens = makeTokenCounts({
        input: pInput,
        output: pOutput,
        cacheRead: pCacheRead,
        cacheWrite: pCacheWrite,
        cacheWrite5m: pCw5m,
        cacheWrite1h: pCw1h,
        reasoning: pReasoning
      })
      dTokens = subtractTokenCounts(entry.tokens, pTokens)
      remainingPrimary = subtractTokenCounts(remainingPrimary, pTokens)
    } else {
      pTokens = emptyTokenCounts()
      dTokens = entry.tokens
    }

    const costUsd = entry.pricingStatus === 'priced' && entry.costUsd !== null ? entry.costUsd : 0
    const unpricedTokens = entry.pricingStatus === 'unpriced' ? entry.tokens.total : 0

    return {
      ...base,
      model: entry.model,
      key: bucketKeyOf({ ...base, model: entry.model }),
      requests: isPrimaryRow ? requests : 0,
      completed: isPrimaryRow ? completed : 0,
      failedOrTimeout: isPrimaryRow ? failedOrTimeout : 0,
      notifications: isPrimaryRow ? notifications : 0,
      primaryTokens: pTokens,
      downstreamTokens: dTokens,
      costUsd,
      unpricedTokens
    }
  })
}

export function cloneBucket(b: DailyUsageBucket): DailyUsageBucket {
  return {
    ...b,
    primaryTokens: { ...b.primaryTokens },
    downstreamTokens: { ...b.downstreamTokens }
  }
}

/** Applies an idempotent delta (`next - prev`) onto the persistent rollup map. */
export function applyRollupDelta(
  buckets: Map<string, DailyUsageBucket>,
  prevEntries: readonly DailyUsageBucket[],
  nextEntries: readonly DailyUsageBucket[]
): void {
  for (const prev of prevEntries) {
    const existing = buckets.get(prev.key)
    if (!existing) continue
    const updated: DailyUsageBucket = {
      ...existing,
      requests: Math.max(0, existing.requests - prev.requests),
      completed: Math.max(0, existing.completed - prev.completed),
      failedOrTimeout: Math.max(0, existing.failedOrTimeout - prev.failedOrTimeout),
      notifications: Math.max(0, existing.notifications - prev.notifications),
      primaryTokens: subtractTokenCounts(existing.primaryTokens, prev.primaryTokens),
      downstreamTokens: subtractTokenCounts(existing.downstreamTokens, prev.downstreamTokens),
      costUsd: Math.max(0, Math.round((existing.costUsd - prev.costUsd) * 1_000_000) / 1_000_000),
      unpricedTokens: Math.max(0, existing.unpricedTokens - prev.unpricedTokens)
    }
    if (isBucketZero(updated)) buckets.delete(prev.key)
    else buckets.set(prev.key, updated)
  }

  for (const next of nextEntries) {
    const existing = buckets.get(next.key)
    if (!existing) {
      if (!isBucketZero(next)) buckets.set(next.key, cloneBucket(next))
      continue
    }
    buckets.set(next.key, {
      ...existing,
      requests: existing.requests + next.requests,
      completed: existing.completed + next.completed,
      failedOrTimeout: existing.failedOrTimeout + next.failedOrTimeout,
      notifications: existing.notifications + next.notifications,
      primaryTokens: addTokenCounts(existing.primaryTokens, next.primaryTokens),
      downstreamTokens: addTokenCounts(existing.downstreamTokens, next.downstreamTokens),
      costUsd: Math.round((existing.costUsd + next.costUsd) * 1_000_000) / 1_000_000,
      unpricedTokens: existing.unpricedTokens + next.unpricedTokens
    })
  }
}

export function timeRangeCutoffMs(range: TimeRangePreset | undefined, now: number): number {
  if (!range || range === 'all') return 0
  if (range === 'today') {
    const d = new Date(now)
    d.setHours(0, 0, 0, 0)
    return d.getTime()
  }
  if (range === '7d') return now - 7 * DAY_MS
  if (range === '30d') return now - 30 * DAY_MS
  return 0
}

export function timeRangeStartDateKey(range: TimeRangePreset | undefined, now: number): string | null {
  if (!range || range === 'all') return null
  if (range === 'today') return localDateKey(now)
  if (range === '7d') return localDateKey(now - 6 * DAY_MS)
  if (range === '30d') return localDateKey(now - 29 * DAY_MS)
  return null
}

export function toRequestSummary(
  r: BridgeRequestRecord,
  botNameById: ReadonlyMap<string, string>,
  opts?: { includeFullText?: boolean }
): RequestSummary {
  const rawPrompt = (r.promptText || r.rawText).trim()
  const rawAnswer = r.finalAnswer?.trim()
  return {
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
    ...(r.senderLabel ? { senderLabel: r.senderLabel } : {}),
    ...(r.senderRole ? { senderRole: r.senderRole } : {}),
    ...(r.denialReason ? { denialReason: r.denialReason } : {}),
    status: r.status,
    outcome: r.outcome,
    repliedToOwnerDm: r.ownerDm ? true : undefined,
    promptSummary: summarizeText(r.promptText || r.rawText, 80),
    ...(opts?.includeFullText && rawPrompt ? { promptFull: rawPrompt } : {}),
    answerPreview: r.finalAnswer ? summarizeText(r.finalAnswer, 120) : undefined,
    ...(opts?.includeFullText && rawAnswer ? { answerFull: rawAnswer } : {}),
    errorMessage: r.errorMessage,
    deliveryError: r.deliveryError,
    deliveredLate: r.deliveredLate,
    createdAt: r.createdAt,
    completedAt: r.completedAt,
    updatedAt: r.updatedAt,
    ...(r.rootRequestId ? { rootRequestId: r.rootRequestId } : {}),
    ...(r.relayDepth !== undefined ? { relayDepth: r.relayDepth } : {}),
    ...(r.relayMaxRounds !== undefined ? { relayMaxRounds: r.relayMaxRounds } : {}),
    ...(r.relayChain?.length ? { relayChain: [...r.relayChain] } : {}),
    ...(r.relayFromBotName ? { relayFromBotName: r.relayFromBotName } : {}),
    ...(r.relayToBotName ? { relayToBotName: r.relayToBotName } : {}),
    ...(r.relayToRequestId ? { relayToRequestId: r.relayToRequestId } : {}),
    ...(r.relayError ? { relayError: r.relayError } : {}),
    ...(r.usage ? { usage: structuredClone(r.usage) } : {}),
    ...(r.compacted ? { compacted: true } : {})
  }
}

export function queryRequests(
  records: readonly BridgeRequestRecord[],
  bots: readonly BotProfile[],
  input: RequestQueryInput = {},
  now = Date.now()
): RequestQueryResult {
  const botNameById = new Map(bots.map((b) => [b.id, b.name]))
  const cutoff = timeRangeCutoffMs(input.timeRange, now)
  const kw = input.keyword?.trim().toLowerCase() ?? ''
  const targetBotFilter = input.targetBot?.trim().toLowerCase() ?? ''

  const matched = records
    .filter((r) => {
      if (input.botId && input.botId !== 'all' && r.botId !== input.botId) return false
      if (targetBotFilter && targetBotFilter !== 'all' && r.targetBot.toLowerCase() !== targetBotFilter) return false
      if (cutoff > 0 && r.createdAt < cutoff) return false

      const isNotify = r.kind === 'notify'
      if (input.scene && input.scene !== 'all') {
        if (input.scene === 'notify') {
          if (!isNotify) return false
        } else if (input.scene === 'p2p') {
          if (isNotify || r.chatType !== 'p2p') return false
        } else if (input.scene === 'group') {
          if (isNotify || r.chatType !== 'group' || Boolean(r.ownerDm)) return false
        } else if (input.scene === 'group-owner-dm') {
          if (isNotify || r.chatType !== 'group' || !r.ownerDm) return false
        }
      }

      if (input.status && input.status !== 'all') {
        if (input.status === 'notify') {
          if (!isNotify) return false
        } else if (input.status === 'in_flight') {
          if (isNotify || (r.status !== 'received' && r.status !== 'dispatched')) return false
        } else if (input.status === 'completed') {
          if (isNotify || r.outcome !== 'completed') return false
        } else if (input.status === 'failed') {
          if (isNotify || (r.outcome !== 'failed' && r.status !== 'failed')) return false
        } else if (input.status === 'timeout') {
          if (isNotify || (r.outcome !== 'timeout' && r.status !== 'timeout')) return false
        } else if (input.status === 'failed_or_timeout') {
          if (
            isNotify ||
            (r.outcome !== 'failed' && r.outcome !== 'timeout' && r.status !== 'failed' && r.status !== 'timeout')
          ) {
            return false
          }
        }
      }

      if (kw) {
        const botName = (botNameById.get(r.botId) ?? '').toLowerCase()
        const haystack = [
          r.promptText,
          r.rawText,
          r.finalAnswer ?? '',
          r.errorMessage ?? '',
          r.chatId,
          displaySenderName(r.senderName),
          r.targetBot,
          botName,
          r.requestId,
          r.rootRequestId ?? '',
          (r.relayChain ?? []).join(' '),
          r.relayFromBotName ?? '',
          r.relayToBotName ?? '',
          r.relayError ?? ''
        ]
          .join('\n')
          .toLowerCase()
        if (!haystack.includes(kw)) return false
      }
      return true
    })
    .sort((a, b) => b.createdAt - a.createdAt)

  let totalTokens = 0
  let primaryTokens = 0
  let downstreamTokens = 0
  let costUsd = 0
  let hasUnpricedModels = false
  let unattributedCount = 0

  for (const r of matched) {
    if (!r.usage) continue
    totalTokens += r.usage.total.total
    primaryTokens += r.usage.primary.total
    downstreamTokens += r.usage.downstream.total
    if (typeof r.usage.costUsd === 'number' && Number.isFinite(r.usage.costUsd)) {
      costUsd += r.usage.costUsd
    }
    if (r.usage.hasUnpricedModels || (r.usage.costUsd === null && r.usage.total.total > 0)) {
      hasUnpricedModels = true
    }
    if (r.usage.unattributedCount) unattributedCount += r.usage.unattributedCount
  }

  const offset = Math.max(0, Math.floor(input.offset ?? 0))
  const limit = Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.floor(input.limit ?? DEFAULT_PAGE_LIMIT)))
  const page = matched.slice(offset, offset + limit).map((r) => toRequestSummary(r, botNameById))

  return {
    items: page,
    total: matched.length,
    hasMore: offset + page.length < matched.length,
    summary: {
      count: matched.length,
      totalTokens,
      primaryTokens,
      downstreamTokens,
      costUsd: Math.round(costUsd * 1_000_000) / 1_000_000,
      hasUnpricedModels,
      unattributedCount
    }
  }
}

function sceneKeyOf(chatType: 'p2p' | 'group', repliedToOwnerDm: boolean): 'p2p' | 'group' | 'group-owner-dm' {
  if (chatType === 'p2p') return 'p2p'
  return repliedToOwnerDm ? 'group-owner-dm' : 'group'
}

const SCENE_LABELS: Readonly<Record<'p2p' | 'group' | 'group-owner-dm', string>> = {
  p2p: '私聊',
  group: '群聊',
  'group-owner-dm': '群聊→私聊'
}

export function buildUsageReport(
  buckets: readonly DailyUsageBucket[],
  bots: readonly BotProfile[],
  storage: StorageStats,
  input: UsageReportInput = {},
  now = Date.now()
): UsageReportResult {
  const botNameById = new Map(bots.map((b) => [b.id, b.name]))
  const startDate = timeRangeStartDateKey(input.timeRange, now)

  const filtered = buckets.filter((b) => {
    if (startDate && b.date < startDate) return false
    if (input.botId && input.botId !== 'all' && b.botId !== input.botId) return false
    if (input.scene && input.scene !== 'all') {
      const sk = sceneKeyOf(b.chatType, b.repliedToOwnerDm)
      if (input.scene === 'group') {
        // In usage filter, 'group' matches plain group; 'group-owner-dm' matches group->owner-dm.
        if (sk !== 'group') return false
      } else if (sk !== input.scene) {
        return false
      }
    }
    return true
  })

  let requests = 0
  let completed = 0
  let failedOrTimeout = 0
  let notifications = 0
  let totalTokens = emptyTokenCounts()
  let primaryTokensTotal = 0
  let downstreamTokensTotal = 0
  let costUsd = 0
  let unpricedTokens = 0

  const byBotMap = new Map<string, UsageBreakdownRow>()
  const byTargetBotMap = new Map<string, UsageBreakdownRow>()
  const bySceneMap = new Map<string, UsageBreakdownRow>()
  const byModelMap = new Map<string, UsageBreakdownRow>()
  const byDayMap = new Map<string, UsageDailyRow>()

  const bumpRow = (
    map: Map<string, UsageBreakdownRow>,
    key: string,
    label: string,
    b: DailyUsageBucket
  ) => {
    const cur = map.get(key) ?? {
      key,
      label,
      requests: 0,
      completed: 0,
      failedOrTimeout: 0,
      totalTokens: 0,
      primaryTokens: 0,
      downstreamTokens: 0,
      costUsd: 0,
      unpricedTokens: 0,
      hasUnpricedModels: false
    }
    cur.requests += b.requests
    cur.completed += b.completed
    cur.failedOrTimeout += b.failedOrTimeout
    cur.primaryTokens += b.primaryTokens.total
    cur.downstreamTokens += b.downstreamTokens.total
    cur.totalTokens += b.primaryTokens.total + b.downstreamTokens.total
    cur.costUsd = Math.round((cur.costUsd + b.costUsd) * 1_000_000) / 1_000_000
    cur.unpricedTokens += b.unpricedTokens
    if (b.unpricedTokens > 0) cur.hasUnpricedModels = true
    map.set(key, cur)
  }

  for (const b of filtered) {
    requests += b.requests
    completed += b.completed
    failedOrTimeout += b.failedOrTimeout
    notifications += b.notifications
    totalTokens = addTokenCounts(totalTokens, b.primaryTokens)
    totalTokens = addTokenCounts(totalTokens, b.downstreamTokens)
    primaryTokensTotal += b.primaryTokens.total
    downstreamTokensTotal += b.downstreamTokens.total
    costUsd = Math.round((costUsd + b.costUsd) * 1_000_000) / 1_000_000
    unpricedTokens += b.unpricedTokens

    const botLabel = botNameById.get(b.botId) ?? b.targetBot ?? b.botId
    bumpRow(byBotMap, b.botId, botLabel, b)
    bumpRow(byTargetBotMap, b.targetBot.toLowerCase(), b.targetBot, b)

    const sk = sceneKeyOf(b.chatType, b.repliedToOwnerDm)
    bumpRow(bySceneMap, sk, SCENE_LABELS[sk], b)

    if (b.model !== UNATTRIBUTED_MODEL_KEY && b.primaryTokens.total + b.downstreamTokens.total > 0) {
      bumpRow(byModelMap, b.model, b.model, b)
    }

    const day = byDayMap.get(b.date) ?? {
      date: b.date,
      requests: 0,
      totalTokens: 0,
      primaryTokens: 0,
      downstreamTokens: 0,
      costUsd: 0,
      unpricedTokens: 0,
      hasUnpricedModels: false
    }
    day.requests += b.requests
    day.primaryTokens += b.primaryTokens.total
    day.downstreamTokens += b.downstreamTokens.total
    day.totalTokens += b.primaryTokens.total + b.downstreamTokens.total
    day.costUsd = Math.round((day.costUsd + b.costUsd) * 1_000_000) / 1_000_000
    day.unpricedTokens += b.unpricedTokens
    if (b.unpricedTokens > 0) day.hasUnpricedModels = true
    byDayMap.set(b.date, day)
  }

  const sortBreakdown = (rows: Iterable<UsageBreakdownRow>): UsageBreakdownRow[] =>
    Array.from(rows).sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests || a.label.localeCompare(b.label))

  return {
    pricingVersion: PRICING_TABLE_VERSION,
    currency: PRICING_CURRENCY,
    totals: {
      requests,
      completed,
      failedOrTimeout,
      notifications,
      tokens: totalTokens,
      primaryTokens: primaryTokensTotal,
      downstreamTokens: downstreamTokensTotal,
      costUsd,
      unpricedTokens,
      hasUnpricedModels: unpricedTokens > 0
    },
    byBot: sortBreakdown(byBotMap.values()),
    byTargetBot: sortBreakdown(byTargetBotMap.values()),
    byScene: sortBreakdown(bySceneMap.values()),
    byModel: sortBreakdown(byModelMap.values()),
    byDay: Array.from(byDayMap.values()).sort((a, b) => b.date.localeCompare(a.date)),
    storage
  }
}
