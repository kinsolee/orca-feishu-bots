import type { JsonValue } from 'orca/host'
import { assert, describe, test } from 'orca/testing'
import {
  DEFAULT_GLOBAL_SETTINGS,
  FEISHU_OPEN_DOMAIN,
  migratePanelTab,
  type BotProfile,
  type BridgeRequestRecord,
  type RequestUsageAttribution
} from '../types'
import { BotManager } from './bot-manager'
import { normalizePanelDraft } from './draft-store'
import { emptyTokenCounts, makeTokenCounts, PRICING_TABLE_VERSION } from './pricing'
import { BoundedCollection, BridgeStore, STORAGE_KEYS, type KeyValueStorage } from './store'
import { buildUsageReport, queryRequests } from './usage-rollup'
import type { UsageTracker } from './usage-tracker'

class MemoryStorage implements KeyValueStorage {
  readonly data = new Map<string, JsonValue>()
  async get(key: string): Promise<JsonValue | null> {
    const v = this.data.get(key)
    return v === undefined ? null : structuredClone(v)
  }
  async set(key: string, value: JsonValue): Promise<void> {
    this.data.set(key, structuredClone(value))
  }
  async delete(key: string): Promise<void> {
    this.data.delete(key)
  }
  async keys(): Promise<string[]> {
    return Array.from(this.data.keys())
  }
}

const DAY_MS = 86_400_000
const NOW = Date.parse('2026-12-09T08:00:00Z')

function makeBot(id = 'bot_1', name = 'Coder', targetBot = 'CoderBot'): BotProfile {
  return {
    id,
    name,
    appId: `cli_${id}`,
    domain: FEISHU_OPEN_DOMAIN,
    targetBot,
    webhookUrl: 'https://hooks.orca.local/tok',
    botRoutes: '',
    allowedChatIds: 'oc_grp_1',
    allowGroupPrefixWithoutMention: false,
    groupReplyMode: 'in-place',
    autoConnect: true,
    createdAt: NOW - 30 * DAY_MS,
    updatedAt: NOW - 30 * DAY_MS
  }
}

function makeRequest(overrides: Partial<BridgeRequestRecord> = {}): BridgeRequestRecord {
  const createdAt = overrides.createdAt ?? NOW - 60_000
  return {
    requestId: 'req_1',
    botId: 'bot_1',
    appId: 'cli_bot_1',
    messageId: 'om_1',
    chatId: 'oc_dm_1',
    chatType: 'p2p',
    conversationKey: 'conv_1',
    senderOpenId: 'ou_1',
    senderName: 'Yak',
    rawText: 'raw prompt '.repeat(20),
    promptText: 'prompt text '.repeat(12),
    targetBot: 'CoderBot',
    status: 'posted',
    outcome: 'completed',
    progressHistory: [{ at: createdAt + 1000, stage: 'thinking', text: 'working on it' }],
    finalAnswer: 'final answer '.repeat(20),
    createdAt,
    completedAt: createdAt + 5000,
    postedAt: createdAt + 6000,
    deadlineAt: createdAt + 600_000,
    updatedAt: createdAt + 6000,
    ...overrides
  }
}

function makeUsage(opts: {
  primaryIn: number
  primaryOut: number
  downstreamIn?: number
  downstreamOut?: number
  model?: string
  downstreamModel?: string
  costUsd?: number | null
  unpriced?: boolean
}): RequestUsageAttribution {
  const primary = makeTokenCounts({ input: opts.primaryIn, output: opts.primaryOut })
  const downstream = makeTokenCounts({ input: opts.downstreamIn ?? 0, output: opts.downstreamOut ?? 0 })
  const total = makeTokenCounts({ input: primary.input + downstream.input, output: primary.output + downstream.output })
  const model = opts.model ?? 'claude-sonnet-4-5'
  const byModel: RequestUsageAttribution['byModel'] = opts.downstreamModel && downstream.total > 0
    ? [
        { model, tokens: primary, costUsd: opts.unpriced ? null : 0.05, pricingStatus: opts.unpriced ? 'unpriced' : 'priced' },
        { model: opts.downstreamModel, tokens: downstream, costUsd: 0.02, pricingStatus: 'priced' }
      ]
    : [
        {
          model,
          tokens: total,
          costUsd: opts.unpriced ? null : (opts.costUsd ?? 0.05),
          pricingStatus: opts.unpriced ? 'unpriced' : 'priced'
        }
      ]
  const costUsd = opts.unpriced && !opts.downstreamModel ? null : (opts.costUsd ?? (opts.downstreamModel ? 0.07 : 0.05))
  return {
    primary,
    downstream,
    total,
    byModel,
    nodes: [
      { role: 'primary', name: 'CoderBot', model, tokens: primary, costUsd: opts.unpriced ? null : 0.05, pricingStatus: opts.unpriced ? 'unpriced' : 'priced' },
      ...(downstream.total > 0
        ? [{ role: 'worker' as const, name: 'worker:abc', model: opts.downstreamModel ?? model, tokens: downstream, costUsd: 0.02, pricingStatus: 'priced' as const }]
        : [])
    ],
    costUsd,
    ...(opts.unpriced ? { hasUnpricedModels: true, unpricedTokens: opts.downstreamModel ? primary.total : total.total } : {}),
    pricingVersion: PRICING_TABLE_VERSION,
    attributedAt: NOW,
    status: 'final'
  }
}

describe('Daily usage rollup, delta updates, and history maintenance', () => {
  test('applies idempotent delta updates on delayed re-attribution without double counting', async () => {
    const storage = new MemoryStorage()
    const store = new BridgeStore(storage)
    const bot = makeBot()
    await store.saveBot(bot)

    // 1. Initial save without usage
    await store.saveRequest(makeRequest({ requestId: 'req_delta_1', status: 'dispatched', outcome: undefined, postedAt: undefined }))
    await store.flush()

    // 2. First attribution (primary only)
    await store.updateRequest('req_delta_1', (r) => ({
      ...r,
      status: 'posted',
      outcome: 'completed',
      postedAt: NOW,
      usage: makeUsage({ primaryIn: 1000, primaryOut: 200, costUsd: 0.03 })
    }))

    // 3. Delayed re-attribution adds downstream worker with a second model
    await store.updateRequest('req_delta_1', (r) => ({
      ...r,
      usage: makeUsage({
        primaryIn: 1000,
        primaryOut: 200,
        downstreamIn: 2000,
        downstreamOut: 500,
        model: 'claude-sonnet-4-5',
        downstreamModel: 'gpt-5',
        costUsd: 0.07
      })
    }))
    await store.flush()

    // Reload from persistence to ensure rollup & ledger round-trip
    const reloaded = new BridgeStore(storage)
    await reloaded.load()
    const report = buildUsageReport(reloaded.listUsageRollup(), [bot], reloaded.getStorageStats(), { timeRange: 'all' }, NOW)

    assert.equal(report.totals.requests, 1) // Must NOT be 2 even across 2 models or 3 updates!
    assert.equal(report.totals.completed, 1)
    assert.equal(report.totals.primaryTokens, 1200)
    assert.equal(report.totals.downstreamTokens, 2500)
    assert.equal(report.totals.tokens.total, 3700)
    assert.equal(report.totals.costUsd, 0.07)
    assert.equal(report.byModel.length, 2)
  })

  test('compacts settled history freeing bytes while preserving dimensions, tokens, and cost', async () => {
    const storage = new MemoryStorage()
    const store = new BridgeStore(storage)
    await store.saveBot(makeBot())
    await store.saveRequest(
      makeRequest({
        requestId: 'req_cmp_1',
        promptText: 'a very long prompt '.repeat(8),
        finalAnswer: 'a very long answer '.repeat(10),
        usage: makeUsage({ primaryIn: 1000, primaryOut: 300, downstreamIn: 500, downstreamOut: 100 })
      })
    )
    await store.flush()

    const res = await store.compactHistory()
    assert.equal(res.affectedCount, 1)
    assert.ok(res.freedBytes > 0)

    const rec = store.getRequest('req_cmp_1')!
    assert.equal(rec.compacted, true)
    assert.equal(rec.usage?.nodes, undefined)
    assert.equal(rec.usage?.total.total, 1900)
    assert.equal(rec.usage?.byModel.length, 1)
    assert.equal(rec.targetBot, 'CoderBot')
  })

  test('prunes old settled history while preserving daily rollup totals and active in-flight requests', async () => {
    const storage = new MemoryStorage()
    const store = new BridgeStore(storage)
    const bot = makeBot()
    await store.saveBot(bot)

    // 15 days old settled request
    await store.saveRequest(
      makeRequest({
        requestId: 'req_old_15d',
        messageId: 'om_old',
        createdAt: NOW - 15 * DAY_MS,
        completedAt: NOW - 15 * DAY_MS + 1000,
        postedAt: NOW - 15 * DAY_MS + 2000,
        usage: makeUsage({ primaryIn: 2000, primaryOut: 500, costUsd: 0.1 })
      })
    )
    // 2 days old settled request
    await store.saveRequest(
      makeRequest({
        requestId: 'req_recent_2d',
        messageId: 'om_recent',
        createdAt: NOW - 2 * DAY_MS,
        completedAt: NOW - 2 * DAY_MS + 1000,
        postedAt: NOW - 2 * DAY_MS + 2000,
        usage: makeUsage({ primaryIn: 1000, primaryOut: 200, costUsd: 0.04 })
      })
    )
    // Active in-flight request (must NOT be pruned even by all_settled!)
    await store.saveRequest(
      makeRequest({
        requestId: 'req_active',
        messageId: 'om_active',
        status: 'dispatched',
        outcome: undefined,
        postedAt: undefined,
        createdAt: NOW - 10 * DAY_MS
      })
    )
    await store.flush()

    const prune7d = await store.pruneHistory('7d', NOW)
    assert.equal(prune7d.affectedCount, 1)
    assert.equal(store.getRequest('req_old_15d'), undefined)
    assert.ok(store.getRequest('req_recent_2d'))
    assert.ok(store.getRequest('req_active'))

    // Daily rollup MUST still hold the pruned 15d request's totals!
    const report = buildUsageReport(store.listUsageRollup(), [bot], store.getStorageStats(), { timeRange: 'all' }, NOW)
    assert.equal(report.totals.requests, 3)
    assert.equal(report.totals.tokens.total, 3700)
    assert.equal(report.totals.costUsd, 0.14)

    const pruneAll = await store.pruneHistory('all_settled', NOW)
    assert.equal(pruneAll.affectedCount, 1)
    assert.equal(store.getRequest('req_recent_2d'), undefined)
    assert.ok(store.getRequest('req_active')) // in-flight still safe!
  })

  test('clearHistoryAndStats wipes history, rollup, and dedupe WITHOUT touching bots or owner pairing', async () => {
    const storage = new MemoryStorage()
    const store = new BridgeStore(storage)
    const bot = makeBot()
    await store.saveBot(bot)
    await store.saveOwnerState(bot.id, { ownerOpenId: 'ou_owner_keep', ownerName: 'Yak', pairedAt: NOW })
    await store.claimMessageId(bot.id, 'om_dedupe_1', NOW)
    await store.saveRequest(makeRequest({ requestId: 'req_clear_1', usage: makeUsage({ primaryIn: 500, primaryOut: 100 }) }))
    await store.flush()

    const cleared = await store.clearHistoryAndStats()
    assert.equal(cleared.afterCount, 0)
    assert.equal(store.listAllRequests().length, 0)
    assert.equal(store.listUsageRollup().length, 0)
    assert.equal(store.dedupeCount(), 0)

    // Reload and verify Bot & Owner survived untouched!
    const reloaded = new BridgeStore(storage)
    await reloaded.load()
    assert.equal(reloaded.listBots().length, 1)
    assert.equal(reloaded.getBot(bot.id)?.name, 'Coder')
    assert.equal(reloaded.getOwnerState(bot.id).ownerOpenId, 'ou_owner_keep')
    assert.equal(reloaded.listAllRequests().length, 0)
    assert.equal(reloaded.listUsageRollup().length, 0)
  })

  test('queryRequests filters across bot, targetBot, scene, status, timeRange, keyword, and paginates with summary', () => {
    const bot1 = makeBot('bot_1', 'Coder', 'CoderBot')
    const bot2 = makeBot('bot_2', 'Ops', 'OpsBot')
    const records: BridgeRequestRecord[] = [
      makeRequest({
        requestId: 'req_a',
        botId: 'bot_1',
        targetBot: 'CoderBot',
        chatType: 'p2p',
        promptText: 'fix auth middleware',
        status: 'posted',
        outcome: 'completed',
        createdAt: NOW - 30_000,
        usage: makeUsage({ primaryIn: 1000, primaryOut: 200, costUsd: 0.05 })
      }),
      makeRequest({
        requestId: 'req_b',
        botId: 'bot_2',
        targetBot: 'OpsBot',
        chatType: 'group',
        ownerDm: { openId: 'ou_1' },
        promptText: 'deploy staging',
        status: 'posted',
        outcome: 'timeout',
        createdAt: NOW - 2 * DAY_MS,
        usage: makeUsage({ primaryIn: 500, primaryOut: 100, unpriced: true })
      }),
      makeRequest({
        requestId: 'ntf_c',
        botId: 'bot_1',
        targetBot: 'CoderBot',
        kind: 'notify',
        chatType: 'p2p',
        promptText: 'CI passed',
        status: 'posted',
        outcome: 'completed',
        createdAt: NOW - 10 * DAY_MS
      })
    ]

    const all = queryRequests(records, [bot1, bot2], { limit: 2, offset: 0 }, NOW)
    assert.equal(all.total, 3)
    assert.equal(all.items.length, 2)
    assert.equal(all.hasMore, true)
    assert.equal(all.summary.totalTokens, 1800)
    assert.equal(all.summary.hasUnpricedModels, true)

    const groupOwnerDm = queryRequests(records, [bot1, bot2], { scene: 'group-owner-dm', status: 'failed_or_timeout' }, NOW)
    assert.equal(groupOwnerDm.total, 1)
    assert.equal(groupOwnerDm.items[0].requestId, 'req_b')

    const kw = queryRequests(records, [bot1, bot2], { keyword: 'middleware', timeRange: 'today' }, NOW)
    assert.equal(kw.total, 1)
    assert.equal(kw.items[0].requestId, 'req_a')
  })

  test('migrates legacy persisted PanelTab values to the new 2-tab MECE layout', () => {
    assert.equal(migratePanelTab('requests'), 'activity')
    assert.equal(migratePanelTab('add'), 'bots')
    assert.equal(migratePanelTab('backup'), 'bots')
    assert.equal(migratePanelTab('bots'), 'bots')
    assert.equal(migratePanelTab('activity'), 'activity')

    const normalized = normalizePanelDraft({ activeTab: 'requests', updatedAt: NOW })
    assert.equal(normalized?.activeTab, 'activity')
    const normalizedLegacyAdd = normalizePanelDraft({ activeTab: 'add', updatedAt: NOW })
    assert.equal(normalizedLegacyAdd?.activeTab, 'bots')
  })

  test('preserves existing non-zero usage and daily rollup when refreshUsage encounters rotated/missing logs (pending/zero)', async () => {
    const store = new BridgeStore(new MemoryStorage())
    await store.load()
    await store.saveBot(makeBot('bot_1', 'Coder', 'CoderBot'))

    const initialUsage: RequestUsageAttribution = {
      ...makeUsage({ primaryIn: 1200, primaryOut: 300, downstreamIn: 400, downstreamOut: 100, costUsd: 0.08 }),
      status: 'partial'
    }
    const req = makeRequest({
      requestId: 'req_no_rollback',
      createdAt: NOW - 10 * 60_000,
      completedAt: NOW - 9 * 60_000,
      postedAt: NOW - 9 * 60_000,
      usage: initialUsage
    })
    await store.saveRequest(req)
    await store.flush()

    const beforeReport = buildUsageReport(store.listUsageRollup(), store.listBots(), store.getStorageStats(), { timeRange: '30d' }, NOW)
    assert.equal(beforeReport.totals.tokens.total, 2000)
    assert.equal(beforeReport.totals.costUsd, 0.08)

    // Simulate rotated/deleted local log: UsageTracker returns pending with 0 tokens.
    const pendingZeroTracker = {
      clearCache: () => undefined,
      attributeRequest: async () => ({
        primary: emptyTokenCounts(),
        downstream: emptyTokenCounts(),
        total: emptyTokenCounts(),
        byModel: [],
        nodes: [],
        costUsd: 0,
        pricingVersion: PRICING_TABLE_VERSION,
        attributedAt: NOW,
        status: 'pending' as const
      })
    } as unknown as UsageTracker

    const manager = new BotManager({
      store,
      secrets: { get: async () => null, set: async () => undefined, delete: async () => undefined },
      dispatcher: { dispatch: async () => ({ accepted: true }) },
      getSettings: () => ({ ...DEFAULT_GLOBAL_SETTINGS, autoConnect: false }),
      usageTracker: pendingZeroTracker,
      now: () => NOW
    })

    const refreshed = await manager.refreshUsage({ windowHours: 24 })
    assert.equal(refreshed.scanned, 1)
    assert.equal(refreshed.updated, 0)

    const preserved = store.getRequest('req_no_rollback')
    assert.equal(preserved?.usage?.total.total, 2000)
    assert.equal(preserved?.usage?.downstream.total, 500)
    assert.equal(preserved?.usage?.costUsd, 0.08)
    assert.equal(preserved?.usage?.status, 'partial')

    assert.equal(refreshed.report.totals.tokens.total, 2000)
    assert.equal(refreshed.report.totals.costUsd, 0.08)
    await manager.dispose()
  })

  test('defaults enableUsageAttribution to true and blocks all UsageTracker scans when disabled at startup', async () => {
    assert.equal(DEFAULT_GLOBAL_SETTINGS.enableUsageAttribution, true)

    const store = new BridgeStore(new MemoryStorage())
    await store.load()
    const bot = makeBot('bot_1', 'Coder', 'CoderBot')
    await store.saveBot(bot)
    await store.saveOwnerState(bot.id, { ownerOpenId: 'ou_1', ownerDmChatId: 'oc_dm_1', pairedAt: NOW - 10_000 })
    await store.saveRequest(
      makeRequest({
        requestId: 'req_existing_1',
        createdAt: NOW - 10 * 60_000,
        completedAt: NOW - 9 * 60_000,
        postedAt: NOW - 9 * 60_000,
        usage: undefined
      })
    )
    await store.saveRequest(
      makeRequest({
        requestId: 'req_inflight_1',
        status: 'dispatched',
        outcome: undefined,
        completedAt: undefined,
        postedAt: undefined,
        createdAt: NOW - 5_000,
        usage: undefined
      })
    )

    let clearCacheCalls = 0
    let attributeCalls = 0
    const spyTracker = {
      clearCache: () => { clearCacheCalls++ },
      attributeRequest: async () => {
        attributeCalls++
        return makeUsage({ primaryIn: 500, primaryOut: 100, costUsd: 0.01 })
      }
    } as unknown as UsageTracker

    const stubClient = {
      start: async () => undefined,
      stop: async () => undefined,
      getStatus: () => ({ state: 'connected' as const, since: NOW, botOpenId: 'ou_bot', botInfoStatus: 'ok' as const, botInfoRetryCount: 0 }),
      refreshBotInfo: async () => ({ openId: 'ou_bot' }),
      addReaction: async () => 'rx_1',
      deleteReaction: async () => undefined,
      replyCard: async () => ({ messageId: 'om_r', repliedInThread: false }),
      patchCard: async () => undefined,
      replyText: async () => ({ messageId: 'om_t', repliedInThread: false }),
      sendCard: async () => ({ messageId: 'om_s' }),
      getMessage: async () => []
    }

    const manager = new BotManager({
      store,
      secrets: { get: async () => 'sec_1', set: async () => undefined, delete: async () => undefined },
      dispatcher: { dispatch: async () => ({ accepted: true }) },
      clientFactory: () => stubClient,
      getSettings: () => ({ ...DEFAULT_GLOBAL_SETTINGS, autoConnect: true, enableUsageAttribution: false }),
      usageTracker: spyTracker,
      startupUsageRefreshDelayMs: 25,
      now: () => NOW
    })

    await manager.initialize()
    // Startup 1.5s delayed scan timer MUST NOT be scheduled when disabled.
    assert.equal(manager.hasPendingStartupUsageTimer(), false)

    // Wait past startup delay: zero tracker calls.
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(clearCacheCalls, 0)
    assert.equal(attributeCalls, 0)

    // Settled request hook MUST NOT invoke tracker when disabled.
    const completeOutcome = await manager.handleBotComplete({ requestId: 'req_inflight_1', answer: 'done' })
    assert.equal(completeOutcome.ok, true)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(clearCacheCalls, 0)
    assert.equal(attributeCalls, 0)

    // Manual refreshUsage MUST NOT invoke tracker when disabled.
    const refreshed = await manager.refreshUsage({ windowHours: 24 })
    assert.equal(refreshed.disabled, true)
    assert.equal(refreshed.scanned, 0)
    assert.equal(refreshed.updated, 0)
    assert.equal(clearCacheCalls, 0)
    assert.equal(attributeCalls, 0)

    await manager.dispose()
  })

  test('cancels pending startup timer and blocks in-flight/future scans when toggled false, then resumes when toggled back true', async () => {
    const store = new BridgeStore(new MemoryStorage())
    await store.load()
    const bot = makeBot('bot_1', 'Coder', 'CoderBot')
    await store.saveBot(bot)
    await store.saveOwnerState(bot.id, { ownerOpenId: 'ou_1', ownerDmChatId: 'oc_dm_1', pairedAt: NOW - 10_000 })
    await store.saveRequest(
      makeRequest({
        requestId: 'req_toggle_1',
        createdAt: NOW - 5 * 60_000,
        completedAt: NOW - 4 * 60_000,
        postedAt: NOW - 4 * 60_000,
        usage: undefined
      })
    )
    await store.saveRequest(
      makeRequest({
        requestId: 'req_toggle_live',
        status: 'dispatched',
        outcome: undefined,
        completedAt: undefined,
        postedAt: undefined,
        createdAt: NOW - 2_000,
        usage: undefined
      })
    )

    const liveSettings = { ...DEFAULT_GLOBAL_SETTINGS, autoConnect: true, enableUsageAttribution: true }
    let attributeCalls = 0
    const trackedIds: string[] = []
    const spyTracker = {
      clearCache: () => undefined,
      attributeRequest: async (target: { requestId: string }) => {
        attributeCalls++
        trackedIds.push(target.requestId)
        return makeUsage({ primaryIn: 1000, primaryOut: 200, costUsd: 0.02 })
      }
    } as unknown as UsageTracker

    const stubClient = {
      start: async () => undefined,
      stop: async () => undefined,
      getStatus: () => ({ state: 'connected' as const, since: NOW, botOpenId: 'ou_bot', botInfoStatus: 'ok' as const, botInfoRetryCount: 0 }),
      refreshBotInfo: async () => ({ openId: 'ou_bot' }),
      addReaction: async () => 'rx_1',
      deleteReaction: async () => undefined,
      replyCard: async () => ({ messageId: 'om_r', repliedInThread: false }),
      patchCard: async () => undefined,
      replyText: async () => ({ messageId: 'om_t', repliedInThread: false }),
      sendCard: async () => ({ messageId: 'om_s' }),
      getMessage: async () => []
    }

    const manager = new BotManager({
      store,
      secrets: { get: async () => 'sec_1', set: async () => undefined, delete: async () => undefined },
      dispatcher: { dispatch: async () => ({ accepted: true }) },
      clientFactory: () => stubClient,
      getSettings: () => liveSettings,
      usageTracker: spyTracker,
      startupUsageRefreshDelayMs: 60,
      now: () => NOW
    })

    // Initialize with enableUsageAttribution=true: startup scan timer is pending.
    await manager.initialize()
    assert.equal(manager.hasPendingStartupUsageTimer(), true)

    // Toggle to false BEFORE startup timer fires: timer MUST cancel immediately!
    liveSettings.enableUsageAttribution = false
    manager.syncUsageAttributionSetting()
    assert.equal(manager.hasPendingStartupUsageTimer(), false)

    // Wait past original 60ms startup delay: zero attribution happened.
    await new Promise((r) => setTimeout(r, 90))
    assert.equal(attributeCalls, 0)

    // Manual refresh while false: blocked with zero tracker calls.
    const disabledRefresh = await manager.refreshUsage({ windowHours: 24 })
    assert.equal(disabledRefresh.disabled, true)
    assert.equal(disabledRefresh.scanned, 0)
    assert.equal(attributeCalls, 0)

    // Toggle back to true: settled request & manual refresh resume cleanly!
    liveSettings.enableUsageAttribution = true
    manager.syncUsageAttributionSetting()

    const settledOutcome = await manager.handleBotComplete({ requestId: 'req_toggle_live', answer: 'recovered' })
    assert.equal(settledOutcome.ok, true)
    await new Promise((r) => setTimeout(r, 25))
    assert.ok(trackedIds.includes('req_toggle_live'))
    assert.equal(store.getRequest('req_toggle_live')?.usage?.total.total, 1200)

    const resumedRefresh = await manager.refreshUsage({ windowHours: 24 })
    assert.equal(resumedRefresh.disabled, undefined)
    assert.equal(resumedRefresh.updated, 1)
    assert.ok(trackedIds.includes('req_toggle_1'))
    assert.equal(resumedRefresh.report.totals.tokens.total, 2400)

    await manager.dispose()
  })

  test('ignores late in-flight attribution results if enableUsageAttribution is toggled off mid-scan', async () => {
    const store = new BridgeStore(new MemoryStorage())
    await store.load()
    const bot = makeBot('bot_1', 'Coder', 'CoderBot')
    await store.saveBot(bot)
    await store.saveRequest(
      makeRequest({
        requestId: 'req_inflight_cancel',
        createdAt: NOW - 3 * 60_000,
        completedAt: NOW - 2 * 60_000,
        postedAt: NOW - 2 * 60_000,
        usage: undefined
      })
    )

    const liveSettings = { ...DEFAULT_GLOBAL_SETTINGS, autoConnect: false, enableUsageAttribution: true }
    let releaseScan!: () => void
    let markStarted!: () => void
    const startedPromise = new Promise<void>((r) => { markStarted = r })

    const slowTracker = {
      clearCache: () => undefined,
      attributeRequest: async () => {
        markStarted()
        await new Promise<void>((r) => { releaseScan = r })
        return makeUsage({ primaryIn: 999, primaryOut: 1, costUsd: 0.05 })
      }
    } as unknown as UsageTracker

    const manager = new BotManager({
      store,
      secrets: { get: async () => null, set: async () => undefined, delete: async () => undefined },
      dispatcher: { dispatch: async () => ({ accepted: true }) },
      getSettings: () => liveSettings,
      usageTracker: slowTracker,
      now: () => NOW
    })

    const refreshPromise = manager.refreshUsage({ windowHours: 24 })
    await startedPromise

    // User toggles attribution off while the scan is in flight.
    liveSettings.enableUsageAttribution = false
    manager.syncUsageAttributionSetting()
    releaseScan()

    const res = await refreshPromise
    assert.equal(res.updated, 0)
    assert.equal(store.getRequest('req_inflight_cancel')?.usage, undefined)
    await manager.dispose()
  })

  test('shards usageRollup & usageLedger by month, migrates legacy v1 without data loss, and only rewrites dirty months', async () => {
    const storage = new MemoryStorage()
    const bot = makeBot('bot_1', 'Coder', 'CoderBot')

    // Seed legacy v1 usageRollup across 3 historical months (2025-10, 2025-11, 2025-12)
    const legacyBuckets = ['2025-10-15', '2025-11-15', '2025-12-15'].map((date) => ({
      key: `${date}|bot_1|CoderBot|p2p|0|claude-sonnet-4-5`,
      date,
      botId: 'bot_1',
      targetBot: 'CoderBot',
      chatType: 'p2p' as const,
      repliedToOwnerDm: false,
      model: 'claude-sonnet-4-5',
      requests: 2,
      completed: 2,
      failedOrTimeout: 0,
      notifications: 0,
      primaryTokens: makeTokenCounts({ input: 1000, output: 200 }),
      downstreamTokens: emptyTokenCounts(),
      costUsd: 0.05,
      unpricedTokens: 0
    }))
    await new BoundedCollection(storage, STORAGE_KEYS.usageRollup).save(legacyBuckets as unknown as JsonValue[])
    await new BoundedCollection(storage, STORAGE_KEYS.usageLedger).save([])

    const store = new BridgeStore(storage)
    await store.saveBot(bot)

    // Save a new posted request in 2026-12: triggers one-time v1 -> v2 sharded migration.
    await store.saveRequest(
      makeRequest({
        requestId: 'req_m_1',
        createdAt: NOW - 10_000,
        completedAt: NOW - 5_000,
        postedAt: NOW - 4_000,
        usage: makeUsage({ primaryIn: 500, primaryOut: 100, costUsd: 0.02 })
      })
    )
    await store.flush()

    // Reload from sharded storage and verify zero historical data loss.
    const reloaded = new BridgeStore(storage)
    await reloaded.load()
    assert.equal(reloaded.listUsageRollup().length, 4)
    const report1 = buildUsageReport(reloaded.listUsageRollup(), [bot], reloaded.getStorageStats(), { timeRange: 'all' }, NOW)
    assert.equal(report1.totals.requests, 7)

    // Spy on writes for a second request in 2026-12: ONLY 2026-12 month shards should be written!
    const writtenKeys: string[] = []
    const origSet = storage.set.bind(storage)
    storage.set = async (k, v) => { writtenKeys.push(k); return origSet(k, v) }

    await reloaded.saveRequest(
      makeRequest({
        requestId: 'req_m_2',
        messageId: 'om_m_2',
        createdAt: NOW - 2_000,
        completedAt: NOW - 1_000,
        postedAt: NOW - 500,
        usage: makeUsage({ primaryIn: 300, primaryOut: 50, costUsd: 0.01 })
      })
    )
    await reloaded.flush()

    assert.ok(writtenKeys.some((k) => k === `${STORAGE_KEYS.usageRollup}:m:2026-12`))
    assert.ok(writtenKeys.some((k) => k === `${STORAGE_KEYS.usageLedger}:m:2026-12`))
    assert.equal(writtenKeys.some((k) => k.includes(':m:2025-10') || k.includes(':m:2025-11') || k.includes(':m:2025-12')), false)

    const reloaded2 = new BridgeStore(storage)
    await reloaded2.load()
    const report2 = buildUsageReport(reloaded2.listUsageRollup(), [bot], reloaded2.getStorageStats(), { timeRange: 'all' }, NOW)
    assert.equal(report2.totals.requests, 8)
    assert.equal(report2.totals.costUsd, 0.18)
  })

  test('startup refreshUsageInternal skips already-final multi-node requests while manual refreshUsage still re-scans them', async () => {
    const store = new BridgeStore(new MemoryStorage())
    await store.load()
    await store.saveBot(makeBot('bot_1', 'Coder', 'CoderBot'))
    await store.saveRequest(
      makeRequest({
        requestId: 'req_final_multi',
        createdAt: NOW - 60_000,
        completedAt: NOW - 50_000,
        postedAt: NOW - 49_000,
        usage: makeUsage({ primaryIn: 1000, primaryOut: 200, downstreamIn: 500, downstreamOut: 100, costUsd: 0.05 })
      })
    )
    await store.saveRequest(
      makeRequest({
        requestId: 'req_partial_1',
        messageId: 'om_partial',
        createdAt: NOW - 30_000,
        completedAt: NOW - 20_000,
        postedAt: NOW - 19_000,
        usage: { ...makeUsage({ primaryIn: 400, primaryOut: 100, costUsd: 0.02 }), status: 'partial' }
      })
    )
    await store.flush()

    const scannedIds: string[] = []
    let startupDone!: () => void
    const startupDoneP = new Promise<void>((r) => { startupDone = r })
    const tracker = {
      clearCache: () => undefined,
      attributeRequest: async (target: { requestId: string }) => {
        scannedIds.push(target.requestId)
        if (target.requestId === 'req_partial_1') startupDone()
        return makeUsage({ primaryIn: 400, primaryOut: 100, downstreamIn: 200, downstreamOut: 50, costUsd: 0.03 })
      }
    } as unknown as UsageTracker

    const manager = new BotManager({
      store,
      secrets: { get: async () => null, set: async () => undefined, delete: async () => undefined },
      dispatcher: { dispatch: async () => ({ accepted: true }) },
      getSettings: () => ({ ...DEFAULT_GLOBAL_SETTINGS, autoConnect: false }),
      usageTracker: tracker,
      startupUsageRefreshDelayMs: 5,
      now: () => NOW
    })

    await manager.initialize()
    await startupDoneP
    await new Promise((r) => setTimeout(r, 20))

    // Startup scan MUST have processed req_partial_1 and skipped already-final req_final_multi.
    assert.deepEqual(scannedIds, ['req_partial_1'])

    // Manual refreshUsage() still re-scans multi-node final requests when explicitly requested.
    scannedIds.length = 0
    await manager.refreshUsage({ windowHours: 24 })
    assert.ok(scannedIds.includes('req_final_multi'))
    await manager.dispose()
  })
})
