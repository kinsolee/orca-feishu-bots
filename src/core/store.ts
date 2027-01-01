// Bounded persistent store backed by Orca `storage:own` (200 KiB single-key ceiling with
// double-buffered atomic paging, per-bot dedupe partitioning, sharded bindings/history,
// incremental byte accounting, O(1) LRU eviction, and 80ms write-behind coalescing).
import type { JsonValue } from 'orca/host'
import { CARD_TEXT_LIMITS, truncateRunes } from '../feishu/cards'
import { assertValidNeedsYouMode, resolveNeedsYouMode } from '../types'
import type {
  BotProfile,
  BridgeRequestRecord,
  ConversationBinding,
  DailyUsageBucket,
  HistoryPruneRetention,
  OwnerPairingState,
  MemberRejection,
  StorageStats
} from '../types'
import { applyRollupDelta, buildRequestRollupEntries, cloneBucket } from './usage-rollup'
import { createSerialQueue, isPlainObject, unrefTimer } from './utils'

export interface KeyValueStorage {
  get(key: string): Promise<JsonValue | null>
  set(key: string, value: JsonValue): Promise<void>
  delete(key: string): Promise<void>
  keys?(): Promise<string[]>
}

export interface PersistedSetupState {
  mcpLastSeenAt?: number
}

export const STORAGE_KEYS = {
  bots: 'feishu-bots:bots:v1',
  owners: 'feishu-bots:owners:v1',
  dedupe: 'feishu-bots:dedupe:v1',
  bindings: 'feishu-bots:bindings:v1',
  requests: 'feishu-bots:requests:v1',
  setup: 'feishu-bots:setup:v1',
  panelDraft: 'feishu-bots:panel-draft:v1',
  usageRollup: 'feishu-bots:usage-rollup:v1',
  usageLedger: 'feishu-bots:usage-ledger:v1'
} as const

// Orca rejects individual storage values above 262,144 bytes; leave safe headroom.
export const STORAGE_VALUE_BYTES = 200_000
const MAX_DEDUPE_PER_BOT = 250
const MAX_BINDING_ENTRIES = 500
const MAX_REQUEST_RECORDS = 500
const MIN_HISTORY_SLOTS = 50
const SHARD_COUNT = 16
const COALESCE_WINDOW_MS = 80
const EMPTY_OWNER_STATE: Readonly<OwnerPairingState> = Object.freeze({})

function utf8ByteLength(str: string): number {
  let bytes = 0
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) { bytes += 4; i++ }
    else bytes += 3
  }
  return bytes
}

export const serializedBytes = (value: unknown): number => utf8ByteLength(JSON.stringify(value) ?? 'null')

export const toStrictJson = <T>(value: T): JsonValue => JSON.parse(JSON.stringify(value) ?? 'null') as JsonValue

const cloneBinding = (b: ConversationBinding): ConversationBinding => ({ ...b })
const cloneRequest = (r: BridgeRequestRecord): BridgeRequestRecord => ({
  ...r,
  ...(r.topicSession ? { topicSession: { ...r.topicSession } } : {}),
  ...(r.ownerDm ? { ownerDm: { ...r.ownerDm } } : {}),
  ...(r.relayPath ? { relayPath: [...r.relayPath] } : {}),
  ...(r.relayChain ? { relayChain: [...r.relayChain] } : {}),
  ...(r.usage ? { usage: structuredClone(r.usage) } : {}),
  progressHistory: r.progressHistory.length ? r.progressHistory.map((e) => ({ ...e })) : []
})

export async function writeBoundedValue(
  storage: KeyValueStorage,
  key: string,
  value: unknown,
  knownBytes?: number
): Promise<void> {
  const json = JSON.stringify(value) ?? 'null'
  if ((knownBytes ?? utf8ByteLength(json)) > STORAGE_VALUE_BYTES) throw new Error(`Storage budget exceeded for ${key}`)
  await storage.set(key, JSON.parse(json) as JsonValue)
}

function shardOf(key: string): number {
  let h = 2166136261
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619)
  return (h >>> 0) & (SHARD_COUNT - 1)
}

/** Keeps an array in one key when it fits; otherwise writes pages into an inactive slot before flipping root. */
export class BoundedCollection {
  private activePages: string[] = []

  constructor(private readonly storage: KeyValueStorage, private readonly key: string) {}

  async load(knownKeys?: readonly string[], prefetchedRoot?: JsonValue | null): Promise<JsonValue[]> {
    const root = prefetchedRoot !== undefined ? prefetchedRoot : await this.storage.get(this.key)
    let records: JsonValue[] = []
    if (Array.isArray(root)) {
      records = root
    } else if (root && typeof root === 'object' && 'pages' in root) {
      const keys = root.pages
      if (!Array.isArray(keys) || !keys.every((k): k is string => typeof k === 'string' && k.startsWith(this.pagePrefix))) {
        throw new Error(`Invalid storage page index for ${this.key}`)
      }
      const pages = await Promise.all(keys.map((k) => this.storage.get(k)))
      let chunks: string[] = []
      for (const page of pages) {
        if (Array.isArray(page) && !chunks.length) records.push(...page)
        else if (isPlainObject(page) && typeof page.relayChunk === 'string' && page.index === chunks.length) {
          chunks.push(page.relayChunk)
          if (page.last === true) {
            records.push(JSON.parse(chunks.join('')))
            chunks = []
          }
        } else throw new Error(`Missing storage page for ${this.key}`)
      }
      if (chunks.length) throw new Error(`Incomplete storage record for ${this.key}`)
      this.activePages = keys
    }
    try {
      const keys = knownKeys ?? (await this.storage.keys?.()) ?? []
      if (keys.length) {
        await this.removePages(keys.filter((k) => k.startsWith(this.pagePrefix) && !this.activePages.includes(k)))
      }
    } catch { /* optional orphan cleanup */ }
    return records
  }

  async save(records: readonly unknown[], knownBytes?: number): Promise<void> {
    const previousPages = this.activePages
    const totalBytes = knownBytes ?? serializedBytes(records)
    if (totalBytes <= STORAGE_VALUE_BYTES) {
      await writeBoundedValue(this.storage, this.key, records, totalBytes)
      this.activePages = []
    } else {
      const slot = previousPages[0]?.startsWith(`${this.pagePrefix}0:`) ? 1 : 0
      const nextPages: string[] = []
      let page: unknown[] = [], bytes = 2
      const flushPage = async (value: unknown = page) => {
        const pageKey = `${this.pagePrefix}${slot}:${nextPages.length}`
        nextPages.push(pageKey)
        await writeBoundedValue(this.storage, pageKey, value)
      }
      try {
        for (const record of records) {
          const size = serializedBytes(record)
          if (page.length > 0 && bytes + size + 1 > STORAGE_VALUE_BYTES) {
            await flushPage()
            page = []; bytes = 2
          }
          // An active reply can exceed a key by itself. Keep its pages in the
          // same inactive slot as the rest of the request or relay journal.
          if (size + 2 > STORAGE_VALUE_BYTES && isPlainObject(record) &&
              (record.relayBinding || (isPlainObject(record.job) && isPlainObject(record.job.source) && record.job.source.relayBinding))) {
            const json = JSON.stringify(record)
            const width = 30_000 // JSON escaping takes at most six bytes per UTF-16 unit.
            for (let i = 0; i < json.length; i += width) {
              await flushPage({ relayChunk: json.slice(i, i + width), index: i / width, last: i + width >= json.length })
            }
            continue
          }
          bytes += size + (page.length ? 1 : 0)
          page.push(record)
        }
        if (page.length) await flushPage()
        await writeBoundedValue(this.storage, this.key, { pages: nextPages })
      } catch (err) {
        await this.removePages(nextPages)
        throw err
      }
      this.activePages = nextPages
    }
    await this.removePages(previousPages)
  }

  private get pagePrefix(): string { return `${this.key}:page:` }
  private async removePages(keys: string[]): Promise<void> {
    if (keys.length) await Promise.allSettled(keys.map((k) => this.storage.delete(k)))
  }
}

export const dedupeKey = (botId: string, messageId: string): string => `${botId}:${messageId}`

const STORED_POSTED_TEXT_LIMIT = 8_000

function compactRequest(record: BridgeRequestRecord): BridgeRequestRecord {
  const posted = record.status === 'posted'
  const preview = (text: string | undefined, limit: number): string | undefined =>
    text === undefined ? undefined : truncateRunes(text.trim(), limit)
  const progressHistory = !record.outcome && !posted
    ? (record.progressHistory ?? []).slice(-CARD_TEXT_LIMITS.progressEntries).map((e) => {
        const stage = preview(e.stage, CARD_TEXT_LIMITS.progressStage)
        return { at: e.at, ...(stage !== undefined ? { stage } : {}), text: preview(e.text, CARD_TEXT_LIMITS.progressText) ?? '' }
      })
    : []
  const { finalAnswer: rawFinal, errorMessage: rawError, deliveryError: rawDelivery, relayError: rawRelayError, ...rest } = record
  const isDeepCompact = Boolean(record.compacted)
  const finalAnswer = record.relayBinding && !isDeepCompact ? rawFinal :
    preview(rawFinal, isDeepCompact ? 48 : posted ? STORED_POSTED_TEXT_LIMIT : CARD_TEXT_LIMITS.answer)
  const errorMessage = preview(rawError, isDeepCompact ? 80 : posted ? 200 : CARD_TEXT_LIMITS.error)
  const deliveryError = preview(rawDelivery, isDeepCompact ? 120 : 240)
  const relayError = preview(rawRelayError, isDeepCompact ? 120 : 240)
  return {
    ...rest,
    rawText: posted || isDeepCompact ? '' : (preview(record.rawText, CARD_TEXT_LIMITS.prompt) ?? ''),
    promptText: preview(record.promptText || record.rawText, isDeepCompact ? 40 : posted ? STORED_POSTED_TEXT_LIMIT : CARD_TEXT_LIMITS.prompt) ?? '',
    progressHistory: isDeepCompact ? [] : progressHistory,
    ...(finalAnswer !== undefined ? { finalAnswer } : {}),
    ...(errorMessage !== undefined ? { errorMessage } : {}),
    ...(deliveryError !== undefined ? { deliveryError } : {}),
    ...(relayError !== undefined ? { relayError } : {})
  }
}

/** Waits for EVERY parallel write before reporting a failure, so no late write can land (or clear a dirty mark) after a rollback. */
async function settleWrites(ops: readonly Promise<unknown>[]): Promise<void> {
  const failed = (await Promise.allSettled(ops)).find((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (failed) throw failed.reason
}

interface DedupeBucket {
  entries: Map<string, number> // messageId -> seenAt (insertion order = oldest first)
  bytes: number
}

interface RollupLedgerRow {
  requestId: string
  entries: DailyUsageBucket[]
}

function bucketMonth(date: string): string {
  return date.length >= 7 && date[4] === '-' ? date.slice(0, 7) : 'unknown'
}

function rollupEntriesEqual(a: readonly DailyUsageBucket[], b: readonly DailyUsageBucket[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i]
    if (
      x.key !== y.key ||
      x.requests !== y.requests ||
      x.completed !== y.completed ||
      x.failedOrTimeout !== y.failedOrTimeout ||
      x.notifications !== y.notifications ||
      x.costUsd !== y.costUsd ||
      x.unpricedTokens !== y.unpricedTokens ||
      x.primaryTokens.input !== y.primaryTokens.input ||
      x.primaryTokens.output !== y.primaryTokens.output ||
      x.primaryTokens.cacheRead !== y.primaryTokens.cacheRead ||
      x.primaryTokens.cacheWrite !== y.primaryTokens.cacheWrite ||
      (x.primaryTokens.cacheWrite5m ?? 0) !== (y.primaryTokens.cacheWrite5m ?? 0) ||
      (x.primaryTokens.cacheWrite1h ?? 0) !== (y.primaryTokens.cacheWrite1h ?? 0) ||
      (x.primaryTokens.reasoning ?? 0) !== (y.primaryTokens.reasoning ?? 0) ||
      x.downstreamTokens.input !== y.downstreamTokens.input ||
      x.downstreamTokens.output !== y.downstreamTokens.output ||
      x.downstreamTokens.cacheRead !== y.downstreamTokens.cacheRead ||
      x.downstreamTokens.cacheWrite !== y.downstreamTokens.cacheWrite ||
      (x.downstreamTokens.cacheWrite5m ?? 0) !== (y.downstreamTokens.cacheWrite5m ?? 0) ||
      (x.downstreamTokens.cacheWrite1h ?? 0) !== (y.downstreamTokens.cacheWrite1h ?? 0) ||
      (x.downstreamTokens.reasoning ?? 0) !== (y.downstreamTokens.reasoning ?? 0)
    ) return false
  }
  return true
}

export interface HistoryMaintenanceStats {
  beforeCount: number
  afterCount: number
  beforeBytes: number
  afterBytes: number
  freedBytes: number
  affectedCount: number
  storage: StorageStats
}

export class BridgeStore {
  private readonly attachmentCursorsCol: BoundedCollection
  private attachmentCursors = new Map<string, number>()
  private readonly memberRejectionsCol: BoundedCollection
  private memberRejections: MemberRejection[] = []
  private readonly legacyBindings: BoundedCollection
  private readonly legacyRequests: BoundedCollection
  private readonly activeRequestsCol: BoundedCollection
  private readonly usageRollupCol: BoundedCollection
  private readonly usageLedgerCol: BoundedCollection
  private readonly bindingCols = new Map<number, BoundedCollection>()
  private readonly historyCols = new Map<number, BoundedCollection>()
  private readonly usageRollupMonthCols = new Map<string, BoundedCollection>()
  private readonly usageLedgerMonthCols = new Map<string, BoundedCollection>()

  private loading?: Promise<void>
  private botsMap = new Map<string, BotProfile>()
  private ownersMap = new Map<string, OwnerPairingState>()
  private dedupeByBot = new Map<string, DedupeBucket>()
  private persistedDedupeBots = new Set<string>()
  private totalDedupeCount = 0

  private bindingsMap = new Map<string, ConversationBinding>() // insertion order = LRU (oldest first)
  private bindingBytes = new Map<string, number>()
  private bindingShardBytes = new Array<number>(SHARD_COUNT).fill(2)
  private bindingShards = Array.from({ length: SHARD_COUNT }, () => new Set<string>())
  private persistedBindingShards = new Set<number>()
  private activeBindingRefs = new Map<string, number>()

  private requestsMap = new Map<string, BridgeRequestRecord>()
  private requestBytes = new Map<string, number>()
  private totalRequestBytes = 0
  private activeRequestIds = new Set<string>()
  private postedOrder = new Map<string, number>() // requestId -> postedAt (oldest first)
  private historyShards = Array.from({ length: SHARD_COUNT }, () => new Set<string>())
  private persistedHistoryShards = new Set<number>()
  private messageRequestKeys = new Set<string>()
  private setupState: PersistedSetupState = {}

  private usageRollupMap = new Map<string, DailyUsageBucket>()
  private usageLedgerMap = new Map<string, DailyUsageBucket[]>()
  private rollupBucketsByMonth = new Map<string, Set<string>>()
  private ledgerRequestsByMonth = new Map<string, Set<string>>()
  private persistedRollupMonths = new Set<string>()
  private persistedLedgerMonths = new Set<string>()
  private dirtyRollupMonths = new Set<string>()
  private dirtyLedgerMonths = new Set<string>()
  private dirtyRollupRoot = false
  private dirtyLedgerRoot = false
  private rollupRootIsV2 = false
  private ledgerRootIsV2 = false

  private readonly enqueue = createSerialQueue()
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private dirtyDedupeBots = new Set<string>()
  private dirtyBindingShards = new Set<number>()
  private dirtyHistoryShards = new Set<number>()
  private dirtyActive = false
  private dirtyDedupeRoot = false
  private dirtyBindingsRoot = false
  private dirtyRequestsRoot = false
  private requestsRootIsV2 = false

  collection(key: string) { return new BoundedCollection(this.storage, key) }

  constructor(private readonly storage: KeyValueStorage) {
    this.attachmentCursorsCol = new BoundedCollection(storage, 'feishu-bots:attachment-cursors:v1')
    this.memberRejectionsCol = new BoundedCollection(storage, 'feishu-bots:member-rejections:v1')
    this.legacyBindings = new BoundedCollection(storage, STORAGE_KEYS.bindings)
    this.legacyRequests = new BoundedCollection(storage, STORAGE_KEYS.requests)
    this.activeRequestsCol = new BoundedCollection(storage, `${STORAGE_KEYS.requests}:active`)
    this.usageRollupCol = new BoundedCollection(storage, STORAGE_KEYS.usageRollup)
    this.usageLedgerCol = new BoundedCollection(storage, STORAGE_KEYS.usageLedger)
  }

  private bindingCol(shard: number): BoundedCollection {
    let col = this.bindingCols.get(shard)
    if (!col) { col = new BoundedCollection(this.storage, `${STORAGE_KEYS.bindings}:s:${shard}`); this.bindingCols.set(shard, col) }
    return col
  }

  private historyCol(shard: number): BoundedCollection {
    let col = this.historyCols.get(shard)
    if (!col) { col = new BoundedCollection(this.storage, `${STORAGE_KEYS.requests}:h:${shard}`); this.historyCols.set(shard, col) }
    return col
  }

  private usageRollupMonthCol(month: string): BoundedCollection {
    let col = this.usageRollupMonthCols.get(month)
    if (!col) { col = new BoundedCollection(this.storage, `${STORAGE_KEYS.usageRollup}:m:${month}`); this.usageRollupMonthCols.set(month, col) }
    return col
  }

  private usageLedgerMonthCol(month: string): BoundedCollection {
    let col = this.usageLedgerMonthCols.get(month)
    if (!col) { col = new BoundedCollection(this.storage, `${STORAGE_KEYS.usageLedger}:m:${month}`); this.usageLedgerMonthCols.set(month, col) }
    return col
  }

  private dedupeBotKey(botId: string): string { return `${STORAGE_KEYS.dedupe}:b:${botId}` }

  load(): Promise<void> {
    this.loading ??= this.loadState().catch((err) => { this.loading = undefined; throw err })
    return this.loading
  }

  private async loadState(): Promise<void> {
    const [allKeys, rawBots, rawOwners, rawDedupeRoot, rawBindingsRoot, rawRequestsRoot, rawSetup, rawRollupRoot, rawLedgerRoot] = await Promise.all([
      this.storage.keys?.().catch(() => undefined) ?? Promise.resolve(undefined),
      this.storage.get(STORAGE_KEYS.bots),
      this.storage.get(STORAGE_KEYS.owners),
      this.storage.get(STORAGE_KEYS.dedupe),
      this.storage.get(STORAGE_KEYS.bindings),
      this.storage.get(STORAGE_KEYS.requests),
      this.storage.get(STORAGE_KEYS.setup),
      this.storage.get(STORAGE_KEYS.usageRollup),
      this.storage.get(STORAGE_KEYS.usageLedger)
    ])
    const pageKeys = allKeys ? allKeys.filter((k) => k.includes(':page:')) : undefined

    this.dirtyDedupeBots.clear(); this.dirtyBindingShards.clear(); this.dirtyHistoryShards.clear()
    this.dirtyActive = false; this.dirtyDedupeRoot = false; this.dirtyBindingsRoot = false; this.dirtyRequestsRoot = false
    this.requestsRootIsV2 = false
    this.dirtyRollupMonths.clear(); this.dirtyLedgerMonths.clear()
    this.dirtyRollupRoot = false; this.dirtyLedgerRoot = false
    this.rollupRootIsV2 = false; this.ledgerRootIsV2 = false

    this.botsMap.clear()
    if (Array.isArray(rawBots)) {
      for (const item of rawBots) {
        if (!isPlainObject(item) || typeof item.id !== 'string' || !item.id) continue
        const bot = item as unknown as BotProfile
        if (bot.needsYouMode !== undefined) bot.enableNeedsYou = resolveNeedsYouMode(bot) !== 'off'
        this.botsMap.set(item.id, bot)
      }
    }

    this.ownersMap.clear()
    if (isPlainObject(rawOwners)) {
      for (const [botId, val] of Object.entries(rawOwners)) if (botId && isPlainObject(val)) this.ownersMap.set(botId, val as unknown as OwnerPairingState)
    }

    // Prepare Wave 2 parallel loads across cursors, rejections, dedupe, bindings, requests, and rollup/ledger.
    const dedupeBotIds =
      isPlainObject(rawDedupeRoot) && rawDedupeRoot.v === 2 && Array.isArray(rawDedupeRoot.bots)
        ? rawDedupeRoot.bots.filter((b): b is string => typeof b === 'string' && b.length > 0)
        : null

    const isV2Bindings = Boolean(isPlainObject(rawBindingsRoot) && rawBindingsRoot.v === 2 && Array.isArray(rawBindingsRoot.shards))
    const bindingShardsList = isV2Bindings
      ? (rawBindingsRoot as { shards: unknown[] }).shards.filter((n): n is number => typeof n === 'number' && n >= 0 && n < SHARD_COUNT)
      : []

    const isV2Requests = Boolean(isPlainObject(rawRequestsRoot) && rawRequestsRoot.v === 2 && Array.isArray(rawRequestsRoot.shards))
    const requestShardsList = isV2Requests
      ? (rawRequestsRoot as { shards: unknown[] }).shards.filter((n): n is number => typeof n === 'number' && n >= 0 && n < SHARD_COUNT)
      : []

    const isV2Rollup = Boolean(isPlainObject(rawRollupRoot) && rawRollupRoot.v === 2 && Array.isArray(rawRollupRoot.months))
    const rollupMonthsList = isV2Rollup
      ? (rawRollupRoot as { months: unknown[] }).months.filter((m): m is string => typeof m === 'string' && m.length > 0)
      : []

    const isV2Ledger = Boolean(isPlainObject(rawLedgerRoot) && rawLedgerRoot.v === 2 && Array.isArray(rawLedgerRoot.months))
    const ledgerMonthsList = isV2Ledger
      ? (rawLedgerRoot as { months: unknown[] }).months.filter((m): m is string => typeof m === 'string' && m.length > 0)
      : []

    const [
      rawCursors,
      rawRejections,
      dedupeBucketsRaw,
      bindingParts,
      activeReqItems,
      historyParts,
      rollupParts,
      ledgerParts
    ] = await Promise.all([
      this.attachmentCursorsCol.load(pageKeys),
      this.memberRejectionsCol.load(pageKeys),
      dedupeBotIds ? Promise.all(dedupeBotIds.map((id) => this.storage.get(this.dedupeBotKey(id)))) : Promise.resolve([]),
      isV2Bindings
        ? Promise.all(bindingShardsList.map((s) => this.bindingCol(s).load(pageKeys)))
        : rawBindingsRoot !== null
          ? this.legacyBindings.load(pageKeys, rawBindingsRoot).then((items) => [items])
          : Promise.resolve([]),
      isV2Requests ? this.activeRequestsCol.load(pageKeys) : Promise.resolve([]),
      isV2Requests
        ? Promise.all(requestShardsList.map((s) => this.historyCol(s).load(pageKeys)))
        : rawRequestsRoot !== null
          ? this.legacyRequests.load(pageKeys, rawRequestsRoot).then((items) => [items])
          : Promise.resolve([]),
      isV2Rollup
        ? Promise.all(rollupMonthsList.map((m) => this.usageRollupMonthCol(m).load(pageKeys).catch(() => [])))
        : rawRollupRoot !== null
          ? this.usageRollupCol.load(pageKeys, rawRollupRoot).then((items) => [items]).catch(() => [])
          : Promise.resolve([]),
      isV2Ledger
        ? Promise.all(ledgerMonthsList.map((m) => this.usageLedgerMonthCol(m).load(pageKeys).catch(() => [])))
        : rawLedgerRoot !== null
          ? this.usageLedgerCol.load(pageKeys, rawLedgerRoot).then((items) => [items]).catch(() => [])
          : Promise.resolve([])
    ])

    this.attachmentCursors.clear()
    for (const entry of rawCursors.slice(-5000)) {
      if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'number' && Number.isFinite(entry[1]) && entry[1] >= 0) this.attachmentCursors.set(entry[0], entry[1])
    }
    this.memberRejections = rawRejections.filter((entry) => isPlainObject(entry) && typeof entry.botId === 'string' && typeof entry.openId === 'string') as unknown as MemberRejection[]

    // Load dedupe (v2 per-bot partitioned OR legacy v1 flat array)
    this.dedupeByBot.clear(); this.persistedDedupeBots.clear(); this.totalDedupeCount = 0
    if (dedupeBotIds) {
      for (let i = 0; i < dedupeBotIds.length; i++) {
        const botId = dedupeBotIds[i], raw = dedupeBucketsRaw[i]
        this.persistedDedupeBots.add(botId)
        if (!Array.isArray(raw)) continue
        const bucket: DedupeBucket = { entries: new Map(), bytes: 2 }
        for (const row of raw) {
          if (Array.isArray(row) && typeof row[0] === 'string' && typeof row[1] === 'number') {
            bucket.entries.set(row[0], row[1])
            bucket.bytes += serializedBytes(row) + 1
          }
        }
        if (bucket.entries.size) { this.dedupeByBot.set(botId, bucket); this.totalDedupeCount += bucket.entries.size }
      }
    } else if (Array.isArray(rawDedupeRoot)) {
      const sorted = rawDedupeRoot
        .filter((e): e is { key: string; seenAt: number } => isPlainObject(e) && typeof e.key === 'string' && typeof e.seenAt === 'number')
        .sort((a, b) => a.seenAt - b.seenAt)
      for (const { key, seenAt } of sorted) {
        const idx = key.indexOf(':')
        if (idx <= 0) continue
        this.insertDedupeInMemory(key.slice(0, idx), key.slice(idx + 1), seenAt)
      }
      for (const botId of this.dedupeByBot.keys()) this.dirtyDedupeBots.add(botId)
      if (this.dedupeByBot.size > 0) this.dirtyDedupeRoot = true
    }

    // Load bindings (v2 16-shard OR legacy v1 BoundedCollection / plain array)
    this.bindingsMap.clear(); this.bindingBytes.clear(); this.bindingShardBytes.fill(2); this.persistedBindingShards.clear()
    for (const s of this.bindingShards) s.clear()
    if (isV2Bindings) {
      for (const s of bindingShardsList) this.persistedBindingShards.add(s)
    }
    const loadedBindings: JsonValue[] = []
    for (const p of bindingParts) loadedBindings.push(...p)
    const validBindings = loadedBindings
      .filter((x): x is JsonValue & ConversationBinding => isPlainObject(x) && typeof x.conversationKey === 'string')
      .sort((a, b) => a.updatedAt - b.updatedAt)
    for (const b of validBindings) {
      const s = shardOf(b.conversationKey), sz = serializedBytes(b) + 1
      this.bindingsMap.set(b.conversationKey, b)
      this.bindingBytes.set(b.conversationKey, sz)
      this.bindingShardBytes[s] += sz
      this.bindingShards[s].add(b.conversationKey)
      if (!isV2Bindings) this.dirtyBindingShards.add(s)
    }
    if (!isV2Bindings && validBindings.length > 0) this.dirtyBindingsRoot = true

    // Load requests (v2 active + 16 history shards OR legacy v1 BoundedCollection)
    this.requestsMap.clear(); this.requestBytes.clear(); this.totalRequestBytes = 0
    this.activeRequestIds.clear(); this.postedOrder.clear(); this.activeBindingRefs.clear(); this.messageRequestKeys.clear()
    this.persistedHistoryShards.clear()
    for (const s of this.historyShards) s.clear()
    if (isV2Requests) {
      this.requestsRootIsV2 = true
      for (const s of requestShardsList) this.persistedHistoryShards.add(s)
    }
    const loadedRequests: JsonValue[] = [...activeReqItems]
    for (const p of historyParts) loadedRequests.push(...p)
    const validReqs = loadedRequests
      .filter((x): x is JsonValue & BridgeRequestRecord => isPlainObject(x) && typeof x.requestId === 'string')
      .map((x) => compactRequest(x))
    const postedReqs: BridgeRequestRecord[] = []
    for (const r of validReqs) {
      if (r.status === 'posted') postedReqs.push(r)
      else this.indexRequestInMemory(r, !isV2Requests)
    }
    postedReqs.sort((a, b) => (a.postedAt ?? a.createdAt) - (b.postedAt ?? b.createdAt))
    for (const r of postedReqs) this.indexRequestInMemory(r, !isV2Requests)
    if (!isV2Requests && validReqs.length > 0) this.dirtyRequestsRoot = true

    this.setupState = isPlainObject(rawSetup) && typeof rawSetup.mcpLastSeenAt === 'number' ? { mcpLastSeenAt: rawSetup.mcpLastSeenAt } : {}

    // Load daily usage rollup & per-request delta ledger (v2 monthly-sharded OR legacy v1 BoundedCollection)
    this.usageRollupMap.clear()
    this.usageLedgerMap.clear()
    this.rollupBucketsByMonth.clear()
    this.ledgerRequestsByMonth.clear()
    this.persistedRollupMonths.clear()
    this.persistedLedgerMonths.clear()
    if (isV2Rollup) {
      this.rollupRootIsV2 = true
      for (const m of rollupMonthsList) this.persistedRollupMonths.add(m)
    }
    if (isV2Ledger) {
      this.ledgerRootIsV2 = true
      for (const m of ledgerMonthsList) this.persistedLedgerMonths.add(m)
    }
    for (const part of rollupParts) {
      for (const item of part) {
        if (isPlainObject(item) && typeof item.key === 'string' && typeof item.date === 'string') {
          const bucket = cloneBucket(item as unknown as DailyUsageBucket)
          this.usageRollupMap.set(bucket.key, bucket)
          const month = bucketMonth(bucket.date)
          let set = this.rollupBucketsByMonth.get(month)
          if (!set) { set = new Set(); this.rollupBucketsByMonth.set(month, set) }
          set.add(bucket.key)
          if (!isV2Rollup) this.dirtyRollupMonths.add(month)
        }
      }
    }
    if (!isV2Rollup && this.usageRollupMap.size > 0) this.dirtyRollupRoot = true

    for (const part of ledgerParts) {
      for (const item of part) {
        if (isPlainObject(item) && typeof item.requestId === 'string' && Array.isArray(item.entries)) {
          const entries = (item.entries as unknown[])
            .filter((e): e is DailyUsageBucket => isPlainObject(e) && typeof e.key === 'string' && typeof e.date === 'string')
            .map(cloneBucket)
          if (entries.length > 0) {
            this.usageLedgerMap.set(item.requestId, entries)
            const month = bucketMonth(entries[0].date)
            let set = this.ledgerRequestsByMonth.get(month)
            if (!set) { set = new Set(); this.ledgerRequestsByMonth.set(month, set) }
            set.add(item.requestId)
            if (!isV2Ledger) this.dirtyLedgerMonths.add(month)
          }
        }
      }
    }
    if (!isV2Ledger && this.usageLedgerMap.size > 0) this.dirtyLedgerRoot = true

    // Backfill rollup once from existing requests when upgrading from pre-rollup storage.
    if (this.usageRollupMap.size === 0 && this.usageLedgerMap.size === 0 && this.requestsMap.size > 0) {
      for (const req of this.requestsMap.values()) {
        this.syncRequestRollupInMemory(req, false)
      }
      if (this.usageRollupMap.size > 0) {
        for (const m of this.rollupBucketsByMonth.keys()) this.dirtyRollupMonths.add(m)
        for (const m of this.ledgerRequestsByMonth.keys()) this.dirtyLedgerMonths.add(m)
        this.dirtyRollupRoot = true
        this.dirtyLedgerRoot = true
      }
    }
  }

  // --- Write-Behind Coalescing & Flush ---

  private scheduleFlush(): void {
    if (this.flushTimer) return
    this.flushTimer = unrefTimer(setTimeout(() => {
      this.flushTimer = null
      void this.flush().catch(() => undefined)
    }, COALESCE_WINDOW_MS))
  }

  private cancelFlushTimer(): void {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null }
  }

  flush(): Promise<void> {
    this.cancelFlushTimer()
    return this.enqueue(() => this.flushLocked())
  }

  private collectNonEmptyShards(shards: readonly Set<string>[], persisted: ReadonlySet<number>): number[] {
    const out = new Set<number>(persisted)
    for (let s = 0; s < shards.length; s++) if (shards[s].size > 0) out.add(s)
    return Array.from(out)
  }

  private async flushDedupeAll(): Promise<void> {
    if (this.dirtyDedupeBots.size) {
      const ops: Promise<void>[] = []
      for (const botId of Array.from(this.dirtyDedupeBots)) {
        const bucket = this.dedupeByBot.get(botId)
        const tuples = bucket ? Array.from(bucket.entries.entries()) : []
        ops.push(
          writeBoundedValue(this.storage, this.dedupeBotKey(botId), tuples, bucket?.bytes ?? 2).then(() => {
            this.dirtyDedupeBots.delete(botId)
            if (!this.persistedDedupeBots.has(botId)) this.dirtyDedupeRoot = true
          })
        )
      }
      await settleWrites(ops)
    }
    if (this.dirtyDedupeRoot && this.dirtyDedupeBots.size === 0) {
      const nextBots = Array.from(this.dedupeByBot.keys())
      await writeBoundedValue(this.storage, STORAGE_KEYS.dedupe, { v: 2, bots: nextBots })
      this.persistedDedupeBots = new Set(nextBots)
      this.dirtyDedupeRoot = false
    }
  }

  private async flushLocked(): Promise<void> {
    const ops: Promise<void>[] = []

    if (this.dirtyDedupeBots.size) {
      for (const botId of Array.from(this.dirtyDedupeBots)) {
        const bucket = this.dedupeByBot.get(botId)
        const tuples = bucket ? Array.from(bucket.entries.entries()) : []
        ops.push(
          writeBoundedValue(this.storage, this.dedupeBotKey(botId), tuples, bucket?.bytes ?? 2).then(() => {
            this.dirtyDedupeBots.delete(botId)
            if (!this.persistedDedupeBots.has(botId)) this.dirtyDedupeRoot = true
          })
        )
      }
    }

    if (this.dirtyBindingShards.size) {
      for (const s of Array.from(this.dirtyBindingShards)) {
        const items: ConversationBinding[] = []
        for (const k of this.bindingShards[s]) { const b = this.bindingsMap.get(k); if (b) items.push(b) }
        ops.push(
          this.bindingCol(s).save(items, this.bindingShardBytes[s]).then(() => {
            this.dirtyBindingShards.delete(s)
            if (!this.persistedBindingShards.has(s)) this.dirtyBindingsRoot = true
          })
        )
      }
    }

    if (this.dirtyActive) {
      const activeItems: BridgeRequestRecord[] = []
      let activeBytes = 2
      for (const id of this.activeRequestIds) {
        const r = this.requestsMap.get(id)
        if (r) { activeItems.push(r); activeBytes += (this.requestBytes.get(id) ?? serializedBytes(r)) + 1 }
      }
      ops.push(this.activeRequestsCol.save(activeItems, activeBytes).then(() => { this.dirtyActive = false }))
    }

    if (this.dirtyHistoryShards.size) {
      for (const s of Array.from(this.dirtyHistoryShards)) {
        const items: BridgeRequestRecord[] = []
        let bytes = 2
        for (const id of this.historyShards[s]) {
          const r = this.requestsMap.get(id)
          if (r) { items.push(r); bytes += (this.requestBytes.get(id) ?? serializedBytes(r)) + 1 }
        }
        ops.push(
          this.historyCol(s).save(items, bytes).then(() => {
            this.dirtyHistoryShards.delete(s)
            if (!this.persistedHistoryShards.has(s)) this.dirtyRequestsRoot = true
          })
        )
      }
    }

    const emptyRollupMonths = new Set<string>()
    if (this.dirtyRollupMonths.size) {
      for (const m of Array.from(this.dirtyRollupMonths)) {
        const keys = this.rollupBucketsByMonth.get(m)
        const items: DailyUsageBucket[] = []
        if (keys) {
          for (const k of keys) {
            const b = this.usageRollupMap.get(k)
            if (b) items.push(b)
          }
        }
        if (items.length === 0) {
          if (this.persistedRollupMonths.has(m)) {
            emptyRollupMonths.add(m)
          } else {
            this.dirtyRollupMonths.delete(m)
          }
          continue
        }
        ops.push(
          this.usageRollupMonthCol(m).save(items).then(() => {
            this.dirtyRollupMonths.delete(m)
            if (!this.persistedRollupMonths.has(m)) this.dirtyRollupRoot = true
          })
        )
      }
    }

    const emptyLedgerMonths = new Set<string>()
    if (this.dirtyLedgerMonths.size) {
      for (const m of Array.from(this.dirtyLedgerMonths)) {
        const reqIds = this.ledgerRequestsByMonth.get(m)
        const items: RollupLedgerRow[] = []
        if (reqIds) {
          for (const requestId of reqIds) {
            const entries = this.usageLedgerMap.get(requestId)
            if (entries && entries.length > 0) items.push({ requestId, entries })
          }
        }
        if (items.length === 0) {
          if (this.persistedLedgerMonths.has(m)) {
            emptyLedgerMonths.add(m)
          } else {
            this.dirtyLedgerMonths.delete(m)
          }
          continue
        }
        ops.push(
          this.usageLedgerMonthCol(m).save(items).then(() => {
            this.dirtyLedgerMonths.delete(m)
            if (!this.persistedLedgerMonths.has(m)) this.dirtyLedgerRoot = true
          })
        )
      }
    }

    if (ops.length) await settleWrites(ops)

    if (emptyRollupMonths.size > 0) this.dirtyRollupRoot = true
    if (emptyLedgerMonths.size > 0) this.dirtyLedgerRoot = true

    const rootOps: Promise<void>[] = []
    if (this.dirtyDedupeRoot && this.dirtyDedupeBots.size === 0) {
      const nextBots = Array.from(this.dedupeByBot.keys())
      rootOps.push(writeBoundedValue(this.storage, STORAGE_KEYS.dedupe, { v: 2, bots: nextBots }).then(() => {
        this.persistedDedupeBots = new Set(nextBots)
        this.dirtyDedupeRoot = false
      }))
    }
    if (this.dirtyBindingsRoot && this.dirtyBindingShards.size === 0) {
      const nextShards = this.collectNonEmptyShards(this.bindingShards, this.persistedBindingShards)
      rootOps.push(writeBoundedValue(this.storage, STORAGE_KEYS.bindings, { v: 2, shards: nextShards }).then(() => {
        for (const s of nextShards) this.persistedBindingShards.add(s)
        this.dirtyBindingsRoot = false
      }))
    }
    if (this.dirtyRequestsRoot && this.dirtyHistoryShards.size === 0 && !this.dirtyActive) {
      const nextShards = this.collectNonEmptyShards(this.historyShards, this.persistedHistoryShards)
      rootOps.push(writeBoundedValue(this.storage, STORAGE_KEYS.requests, { v: 2, shards: nextShards }).then(() => {
        for (const s of nextShards) this.persistedHistoryShards.add(s)
        this.dirtyRequestsRoot = false
        this.requestsRootIsV2 = true
      }))
    }
    const rollupOnlyEmptyDirty = Array.from(this.dirtyRollupMonths).every((m) => emptyRollupMonths.has(m))
    if (this.dirtyRollupRoot && rollupOnlyEmptyDirty) {
      const nextMonths = Array.from(this.rollupBucketsByMonth.keys())
        .filter((m) => (this.rollupBucketsByMonth.get(m)?.size ?? 0) > 0)
        .sort()
      rootOps.push(
        writeBoundedValue(this.storage, STORAGE_KEYS.usageRollup, { v: 2, months: nextMonths }).then(async () => {
          this.persistedRollupMonths = new Set(nextMonths)
          for (const m of emptyRollupMonths) this.dirtyRollupMonths.delete(m)
          this.dirtyRollupRoot = false
          this.rollupRootIsV2 = true
          if (emptyRollupMonths.size > 0) {
            await Promise.allSettled(Array.from(emptyRollupMonths, (m) => this.storage.delete(`${STORAGE_KEYS.usageRollup}:m:${m}`)))
          }
        })
      )
    }
    const ledgerOnlyEmptyDirty = Array.from(this.dirtyLedgerMonths).every((m) => emptyLedgerMonths.has(m))
    if (this.dirtyLedgerRoot && ledgerOnlyEmptyDirty) {
      const nextMonths = Array.from(this.ledgerRequestsByMonth.keys())
        .filter((m) => (this.ledgerRequestsByMonth.get(m)?.size ?? 0) > 0)
        .sort()
      rootOps.push(
        writeBoundedValue(this.storage, STORAGE_KEYS.usageLedger, { v: 2, months: nextMonths }).then(async () => {
          this.persistedLedgerMonths = new Set(nextMonths)
          for (const m of emptyLedgerMonths) this.dirtyLedgerMonths.delete(m)
          this.dirtyLedgerRoot = false
          this.ledgerRootIsV2 = true
          if (emptyLedgerMonths.size > 0) {
            await Promise.allSettled(Array.from(emptyLedgerMonths, (m) => this.storage.delete(`${STORAGE_KEYS.usageLedger}:m:${m}`)))
          }
        })
      )
    }
    if (rootOps.length) await settleWrites(rootOps)
  }

  // Append-only send intents. Never evict an old id to make room for a new send.
  reserveActiveSend(digest: string): Promise<boolean> {
    return this.enqueue(async () => {
      const key = `feishu-bots:active:v1:${digest.slice(0, 2)}`
      const entries = (await this.storage.get(key)) ?? []
      if (!Array.isArray(entries) || !entries.every((v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v))) {
        throw new Error('Invalid send ledger')
      }
      if (entries.includes(digest)) return false
      await writeBoundedValue(this.storage, key, [...entries, digest])
      return true
    })
  }

  // --- Bot Profiles ---

  listBots(): BotProfile[] {
    return Array.from(this.botsMap.values()).sort((a, b) => a.createdAt - b.createdAt).map((b) => structuredClone(b))
  }

  getBot(botId: string): BotProfile | undefined {
    const bot = this.botsMap.get(botId)
    return bot ? structuredClone(bot) : undefined
  }

  async saveBot(profile: BotProfile): Promise<BotProfile> {
    return this.enqueue(async () => {
      await this.load()
      const next = new Map(this.botsMap), copy = structuredClone(profile)
      assertValidNeedsYouMode(copy.needsYouMode)
      const mode = resolveNeedsYouMode(copy)
      if (copy.needsYouMode !== undefined) copy.enableNeedsYou = mode !== 'off'
      if (mode === 'off') delete copy.needsYouSince
      else if (!copy.needsYouSince) {
        const previous = next.get(copy.id)
        copy.needsYouSince = previous?.autoConnect && resolveNeedsYouMode(previous) !== 'off' && previous.needsYouSince || Date.now()
      }
      next.set(copy.id, copy)
      await writeBoundedValue(this.storage, STORAGE_KEYS.bots, Array.from(next.values()))
      this.botsMap = next
      return structuredClone(copy)
    })
  }

  getMemberRejections(botId: string, appId: string): MemberRejection[] {
    return structuredClone(this.memberRejections.filter((entry) => entry.botId === botId && entry.appId === appId))
  }

  async saveMemberRejection(entry: MemberRejection): Promise<void> {
    return this.enqueue(async () => {
      await this.load()
      const sameGroup = this.memberRejections.filter((item) => item.botId === entry.botId && item.chatId === entry.chatId).slice(0, 19)
      const others = this.memberRejections.filter((item) => item.botId !== entry.botId || item.chatId !== entry.chatId)
      const next = [entry, ...sameGroup, ...others].sort((left, right) => right.at - left.at).slice(0, 1000)
      await this.memberRejectionsCol.save(next as unknown as JsonValue[])
      this.memberRejections = next
    })
  }

  async clearMemberRejections(botId: string): Promise<void> {
    return this.enqueue(async () => {
      await this.load()
      const next = this.memberRejections.filter((entry) => entry.botId !== botId)
      await this.memberRejectionsCol.save(next as unknown as JsonValue[])
      this.memberRejections = next
    })
  }

  async clearAllMemberRejections(): Promise<void> {
    return this.enqueue(async () => {
      await this.load()
      await this.memberRejectionsCol.save([])
      this.memberRejections = []
    })
  }

  async deleteBot(botId: string): Promise<boolean> {
    return this.enqueue(async () => {
      await this.load()
      if (!this.botsMap.has(botId)) return false
      const nextBots = new Map(this.botsMap)
      nextBots.delete(botId)
      await writeBoundedValue(this.storage, STORAGE_KEYS.bots, Array.from(nextBots.values()))
      this.botsMap = nextBots
      const cursorPrefix = JSON.stringify([botId]).slice(0, -1) + ','
      const remainingCursors = new Map([...this.attachmentCursors].filter(([key]) => !key.startsWith(cursorPrefix)))
      await this.attachmentCursorsCol.save([...remainingCursors])
      this.attachmentCursors = remainingCursors
      const remainingRejections = this.memberRejections.filter((entry) => entry.botId !== botId)
      await this.memberRejectionsCol.save(remainingRejections)
      this.memberRejections = remainingRejections
      if (this.ownersMap.has(botId)) {
        const nextOwners = new Map(this.ownersMap)
        nextOwners.delete(botId)
        await writeBoundedValue(this.storage, STORAGE_KEYS.owners, Object.fromEntries(nextOwners))
        this.ownersMap = nextOwners
      }
      const bucket = this.dedupeByBot.get(botId)
      if (bucket) { this.totalDedupeCount -= bucket.entries.size; this.dedupeByBot.delete(botId) }
      this.dirtyDedupeBots.delete(botId)
      if (this.persistedDedupeBots.has(botId)) {
        await this.storage.delete(this.dedupeBotKey(botId)).catch(() => undefined)
        this.dirtyDedupeRoot = true
        await this.flushDedupeAll().catch(() => undefined)
      } else if (bucket && this.dirtyDedupeRoot) {
        await this.flushDedupeAll().catch(() => undefined)
      }
      return true
    })
  }

  // --- Owner States ---

  getOwnerState(botId: string): OwnerPairingState {
    const state = this.ownersMap.get(botId)
    return state ? structuredClone(state) : {}
  }

  peekOwnerState(botId: string): Readonly<OwnerPairingState> {
    return this.ownersMap.get(botId) ?? EMPTY_OWNER_STATE
  }

  async saveOwnerState(botId: string, nextState: OwnerPairingState): Promise<OwnerPairingState> {
    return this.enqueue(async () => {
      await this.load()
      const next = new Map(this.ownersMap), copy = structuredClone(nextState)
      next.set(botId, copy)
      await writeBoundedValue(this.storage, STORAGE_KEYS.owners, Object.fromEntries(next))
      this.ownersMap = next
      return structuredClone(copy)
    })
  }

  // --- Setup ---

  getSetupState(): PersistedSetupState { return { ...this.setupState } }

  async recordMcpSeen(at: number): Promise<void> {
    return this.enqueue(async () => {
      await this.load()
      if (this.setupState.mcpLastSeenAt && at - this.setupState.mcpLastSeenAt < 30_000) return
      const next = { ...this.setupState, mcpLastSeenAt: at }
      await writeBoundedValue(this.storage, STORAGE_KEYS.setup, next)
      this.setupState = next
    })
  }

  // --- Deduplication (per-bot partitioned, O(1) FIFO eviction, incremental byte ledger) ---

  private insertDedupeInMemory(botId: string, messageId: string, seenAt: number): boolean {
    let bucket = this.dedupeByBot.get(botId)
    if (!bucket) { bucket = { entries: new Map(), bytes: 2 }; this.dedupeByBot.set(botId, bucket) }
    if (bucket.entries.has(messageId)) return false
    const entrySize = serializedBytes([messageId, seenAt]) + 1
    bucket.entries.set(messageId, seenAt)
    bucket.bytes += entrySize
    this.totalDedupeCount++
    while (bucket.entries.size > MAX_DEDUPE_PER_BOT || bucket.bytes > STORAGE_VALUE_BYTES) {
      const oldestKey = bucket.entries.keys().next().value
      if (oldestKey === undefined || oldestKey === messageId) break
      const oldestAt = bucket.entries.get(oldestKey)!
      bucket.entries.delete(oldestKey)
      bucket.bytes -= serializedBytes([oldestKey, oldestAt]) + 1
      this.totalDedupeCount--
    }
    return true
  }

  async claimMessageId(botId: string, messageId: string, now: number): Promise<boolean> {
    return this.enqueue(async () => {
      await this.load()
      if (!this.insertDedupeInMemory(botId, messageId, now)) return false
      this.dirtyDedupeBots.add(botId)
      if (!this.persistedDedupeBots.has(botId)) this.dirtyDedupeRoot = true
      await this.flushSingleDedupeBot(botId)
      return true
    })
  }

  private async flushSingleDedupeBot(botId: string): Promise<void> {
    if (this.dirtyDedupeBots.size > 1 || (this.dirtyDedupeBots.size === 1 && !this.dirtyDedupeBots.has(botId))) {
      await this.flushDedupeAll()
      return
    }
    const bucket = this.dedupeByBot.get(botId)
    const tuples = bucket ? Array.from(bucket.entries.entries()) : []
    await writeBoundedValue(this.storage, this.dedupeBotKey(botId), tuples, bucket?.bytes ?? 2)
    this.dirtyDedupeBots.delete(botId)
    if (!this.persistedDedupeBots.has(botId) || this.dirtyDedupeRoot) {
      const nextBots = Array.from(this.dedupeByBot.keys())
      await writeBoundedValue(this.storage, STORAGE_KEYS.dedupe, { v: 2, bots: nextBots })
      this.persistedDedupeBots = new Set(nextBots)
      this.dirtyDedupeRoot = false
    }
  }

  async releaseMessageId(botId: string, messageId: string): Promise<void> {
    return this.enqueue(async () => {
      await this.load()
      const bucket = this.dedupeByBot.get(botId)
      const seenAt = bucket?.entries.get(messageId)
      if (!bucket || seenAt === undefined) return
      bucket.entries.delete(messageId)
      bucket.bytes -= serializedBytes([messageId, seenAt]) + 1
      this.totalDedupeCount--
      this.dirtyDedupeBots.add(botId)
      await this.flushSingleDedupeBot(botId)
    })
  }

  hasMessageId = (botId: string, messageId: string): boolean => Boolean(this.dedupeByBot.get(botId)?.entries.has(messageId))
  dedupeCount = (): number => this.totalDedupeCount

  // --- Conversation Bindings (16 shards, O(1) LRU eviction, write-behind coalesced) ---

  getBinding(conversationKey: string): ConversationBinding | undefined {
    const b = this.bindingsMap.get(conversationKey)
    return b ? cloneBinding(b) : undefined
  }

  listBindings(): ConversationBinding[] {
    return Array.from(this.bindingsMap.values()).sort((a, b) => b.updatedAt - a.updatedAt).map(cloneBinding)
  }

  bindingCount = (): number => this.bindingsMap.size

  async upsertBinding(binding: ConversationBinding): Promise<ConversationBinding> {
    return this.enqueue(async () => {
      await this.load()
      this.applyBindingInMemory(cloneBinding(binding))
      this.scheduleFlush()
      return cloneBinding(binding)
    })
  }

  async bindTopic(row: BridgeRequestRecord): Promise<void> {
    if (!row.topicSession && !(row.decisionTopic && row.progressMessageId && row.threadId && row.repliedInThread === true)) return
    await this.enqueue(async () => {
      const binding = this.bindingsMap.get(row.conversationKey)
      if (binding?.lastRequestId !== row.requestId) return
      // Only upgrade an unthreaded anchor. Never replace an existing thread with a different receipt.
      if (!row.topicSession && (binding.lastMessageId !== row.messageId ||
          binding.threadOrRootId !== (row.rootId ? 'root:' + row.rootId : 'msg:' + row.messageId))) return
      const anchor = row.rootId || row.messageId
      const threadOrRootId = row.repliedInThread === false ? 'root:' + anchor : 'thread:' + (row.threadId || anchor)
      this.applyBindingInMemory({ ...binding, threadOrRootId })
      this.scheduleFlush()
    })
  }

  async touchBinding(conversationKey: string, updatedAt: number): Promise<void> {
    return this.enqueue(async () => {
      await this.load()
      const binding = this.bindingsMap.get(conversationKey)
      if (binding && updatedAt > binding.updatedAt) {
        this.applyBindingInMemory({ ...binding, updatedAt })
        this.scheduleFlush()
      }
    })
  }

  private applyBindingInMemory(binding: ConversationBinding): void {
    const key = binding.conversationKey
    const shard = shardOf(key)
    const prevSz = this.bindingBytes.get(key) ?? 0
    const nextSz = serializedBytes(binding) + 1
    this.bindingShardBytes[shard] += nextSz - prevSz
    this.bindingBytes.set(key, nextSz)
    this.bindingsMap.delete(key)
    this.bindingsMap.set(key, binding)
    this.bindingShards[shard].add(key)
    this.dirtyBindingShards.add(shard)
    if (!this.persistedBindingShards.has(shard)) this.dirtyBindingsRoot = true

    if (this.bindingsMap.size > MAX_BINDING_ENTRIES) {
      let excess = this.bindingsMap.size - MAX_BINDING_ENTRIES
      for (const candidateKey of this.bindingsMap.keys()) {
        if (excess <= 0) break
        if (candidateKey === key || (this.activeBindingRefs.get(candidateKey) ?? 0) > 0) continue
        this.bindingsMap.delete(candidateKey)
        const s = shardOf(candidateKey)
        this.bindingShardBytes[s] -= this.bindingBytes.get(candidateKey) ?? 0
        this.bindingBytes.delete(candidateKey)
        this.bindingShards[s].delete(candidateKey)
        this.dirtyBindingShards.add(s)
        excess--
      }
    }
  }

  // --- Requests (hot active key + 16 history shards, O(1) eviction, coalesced intermediate writes) ---

  getRequest(requestId: string): BridgeRequestRecord | undefined {
    const rec = this.requestsMap.get(requestId)
    return rec ? cloneRequest(rec) : undefined
  }

  peekRequest(requestId: string): Readonly<BridgeRequestRecord> | undefined {
    return this.requestsMap.get(requestId)
  }

  hasRequestForMessage = (botId: string, messageId: string): boolean => this.messageRequestKeys.has(dedupeKey(botId, messageId))

  getAttachmentCursor(scope: string): number {
    return this.attachmentCursors.get(scope) ?? 0
  }

  async advanceAttachmentCursor(scope: string, timestamp: number): Promise<void> {
    return this.enqueue(async () => {
      await this.load()
      if (!Number.isFinite(timestamp) || timestamp < 0 || timestamp <= this.getAttachmentCursor(scope)) return
      const next = new Map(this.attachmentCursors)
      next.delete(scope)
      next.set(scope, timestamp)
      while (next.size > 5000) next.delete(next.keys().next().value!)
      await this.attachmentCursorsCol.save([...next])
      this.attachmentCursors = next
    })
  }

  listAllRequests(): BridgeRequestRecord[] {
    return Array.from(this.requestsMap.values()).sort((a, b) => a.createdAt - b.createdAt).map(cloneRequest)
  }

  peekAllRequests(): readonly BridgeRequestRecord[] {
    return Array.from(this.requestsMap.values())
  }

  peekActiveRequests(): readonly BridgeRequestRecord[] {
    if (this.activeRequestIds.size === 0) return []
    const out: BridgeRequestRecord[] = []
    for (const id of this.activeRequestIds) {
      const r = this.requestsMap.get(id)
      if (r) out.push(r)
    }
    return out
  }

  listRequests(limit = MAX_REQUEST_RECORDS): BridgeRequestRecord[] {
    return Array.from(this.requestsMap.values()).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit).map(cloneRequest)
  }

  peekRequests(limit = MAX_REQUEST_RECORDS): readonly BridgeRequestRecord[] {
    return Array.from(this.requestsMap.values()).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit)
  }

  private adjustActiveBindingRef(conversationKey: string, delta: 1 | -1): void {
    const next = (this.activeBindingRefs.get(conversationKey) ?? 0) + delta
    if (next <= 0) this.activeBindingRefs.delete(conversationKey)
    else this.activeBindingRefs.set(conversationKey, next)
  }

  private indexRequestInMemory(record: BridgeRequestRecord, markDirty = true): void {
    const id = record.requestId
    const prev = this.requestsMap.get(id)
    const prevBytes = this.requestBytes.get(id) ?? 0
    const nextBytes = serializedBytes(record) + 1
    this.totalRequestBytes += nextBytes - prevBytes
    this.requestBytes.set(id, nextBytes)
    this.requestsMap.set(id, record)
    if (record.botId && record.messageId) this.messageRequestKeys.add(dedupeKey(record.botId, record.messageId))

    const wasPosted = prev?.status === 'posted'
    const isPosted = record.status === 'posted'
    const shard = shardOf(id)
    if (isPosted) {
      if (prev && !wasPosted) {
        this.activeRequestIds.delete(id)
        this.adjustActiveBindingRef(prev.conversationKey, -1)
        if (markDirty) this.dirtyActive = true
      }
      this.postedOrder.delete(id)
      this.postedOrder.set(id, record.postedAt ?? record.createdAt)
      this.historyShards[shard].add(id)
      if (markDirty) {
        this.dirtyHistoryShards.add(shard)
        if (!this.persistedHistoryShards.has(shard)) this.dirtyRequestsRoot = true
      }
    } else {
      if (!prev || wasPosted) {
        if (wasPosted) {
          this.postedOrder.delete(id)
          this.historyShards[shard].delete(id)
          if (markDirty) this.dirtyHistoryShards.add(shard)
        }
        this.activeRequestIds.add(id)
        this.adjustActiveBindingRef(record.conversationKey, 1)
      }
      if (markDirty) this.dirtyActive = true
    }

    // O(1) oldest-first eviction of posted history records (only when writing posted records)
    if (isPosted) {
      const maxEntries = Math.max(MAX_REQUEST_RECORDS, this.activeRequestIds.size + MIN_HISTORY_SLOTS)
      while (this.requestsMap.size > maxEntries || this.totalRequestBytes > STORAGE_VALUE_BYTES * SHARD_COUNT) {
        const oldestId = this.postedOrder.keys().next().value
        if (oldestId === undefined || oldestId === id) break
        this.postedOrder.delete(oldestId)
        const old = this.requestsMap.get(oldestId)
        this.requestsMap.delete(oldestId)
        this.totalRequestBytes -= this.requestBytes.get(oldestId) ?? 0
        this.requestBytes.delete(oldestId)
        const oldShard = shardOf(oldestId)
        this.historyShards[oldShard].delete(oldestId)
        if (markDirty) this.dirtyHistoryShards.add(oldShard)
        if (old?.botId && old.messageId) this.messageRequestKeys.delete(dedupeKey(old.botId, old.messageId))
        // Evicting an old request detail drops its ledger entry while preserving its accumulated totals in usageRollupMap!
        this.deleteUsageLedgerEntry(oldestId, markDirty)
      }
    }
  }

  private deleteUsageLedgerEntry(requestId: string, markDirty: boolean): void {
    const prev = this.usageLedgerMap.get(requestId)
    if (!prev) return
    this.usageLedgerMap.delete(requestId)
    if (prev.length > 0) {
      const m = bucketMonth(prev[0].date)
      const set = this.ledgerRequestsByMonth.get(m)
      if (set) {
        set.delete(requestId)
        if (set.size === 0) this.ledgerRequestsByMonth.delete(m)
      }
      if (markDirty) this.dirtyLedgerMonths.add(m)
    }
  }

  private rebuildRollupMonthIndexes(): void {
    this.rollupBucketsByMonth.clear()
    for (const bucket of this.usageRollupMap.values()) {
      const m = bucketMonth(bucket.date)
      let set = this.rollupBucketsByMonth.get(m)
      if (!set) { set = new Set(); this.rollupBucketsByMonth.set(m, set) }
      set.add(bucket.key)
    }
    this.ledgerRequestsByMonth.clear()
    for (const [requestId, entries] of this.usageLedgerMap.entries()) {
      if (entries.length === 0) continue
      const m = bucketMonth(entries[0].date)
      let set = this.ledgerRequestsByMonth.get(m)
      if (!set) { set = new Set(); this.ledgerRequestsByMonth.set(m, set) }
      set.add(requestId)
    }
  }

  private hasPendingRollupFlush(): boolean {
    return this.dirtyRollupMonths.size > 0 || this.dirtyLedgerMonths.size > 0 || this.dirtyRollupRoot || this.dirtyLedgerRoot
  }

  private syncRequestRollupInMemory(record: BridgeRequestRecord, markDirty = true): void {
    const prevEntries = this.usageLedgerMap.get(record.requestId) ?? []
    const nextEntries = buildRequestRollupEntries(record)
    if (rollupEntriesEqual(prevEntries, nextEntries)) return

    applyRollupDelta(this.usageRollupMap, prevEntries, nextEntries)
    if (nextEntries.length > 0) {
      this.usageLedgerMap.set(record.requestId, nextEntries)
    } else {
      this.usageLedgerMap.delete(record.requestId)
    }

    for (const e of prevEntries) {
      const m = bucketMonth(e.date)
      const set = this.rollupBucketsByMonth.get(m)
      if (set) {
        if (this.usageRollupMap.has(e.key)) set.add(e.key)
        else {
          set.delete(e.key)
          if (set.size === 0) this.rollupBucketsByMonth.delete(m)
        }
      }
      if (markDirty) this.dirtyRollupMonths.add(m)
    }
    for (const e of nextEntries) {
      const m = bucketMonth(e.date)
      if (this.usageRollupMap.has(e.key)) {
        let set = this.rollupBucketsByMonth.get(m)
        if (!set) { set = new Set(); this.rollupBucketsByMonth.set(m, set) }
        set.add(e.key)
      } else {
        const set = this.rollupBucketsByMonth.get(m)
        if (set) {
          set.delete(e.key)
          if (set.size === 0) this.rollupBucketsByMonth.delete(m)
        }
      }
      if (markDirty) this.dirtyRollupMonths.add(m)
    }

    const prevMonth = prevEntries.length > 0 ? bucketMonth(prevEntries[0].date) : null
    const nextMonth = nextEntries.length > 0 ? bucketMonth(nextEntries[0].date) : null
    if (prevMonth && prevMonth !== nextMonth) {
      const set = this.ledgerRequestsByMonth.get(prevMonth)
      if (set) {
        set.delete(record.requestId)
        if (set.size === 0) this.ledgerRequestsByMonth.delete(prevMonth)
      }
      if (markDirty) this.dirtyLedgerMonths.add(prevMonth)
    }
    if (nextMonth) {
      let set = this.ledgerRequestsByMonth.get(nextMonth)
      if (!set) { set = new Set(); this.ledgerRequestsByMonth.set(nextMonth, set) }
      set.add(record.requestId)
      if (markDirty) this.dirtyLedgerMonths.add(nextMonth)
    }
  }

  private snapshotRequestState() {
    return {
      requestsMap: new Map(this.requestsMap),
      requestBytes: new Map(this.requestBytes),
      totalRequestBytes: this.totalRequestBytes,
      activeRequestIds: new Set(this.activeRequestIds),
      postedOrder: new Map(this.postedOrder),
      historyShards: this.historyShards.map((s) => new Set(s)),
      messageRequestKeys: new Set(this.messageRequestKeys),
      activeBindingRefs: new Map(this.activeBindingRefs),
      dirtyActive: this.dirtyActive,
      dirtyHistoryShards: new Set(this.dirtyHistoryShards),
      dirtyRequestsRoot: this.dirtyRequestsRoot,
      usageRollupMap: new Map(Array.from(this.usageRollupMap.entries()).map(([k, v]) => [k, cloneBucket(v)])),
      usageLedgerMap: new Map(Array.from(this.usageLedgerMap.entries()).map(([k, v]) => [k, v.map(cloneBucket)])),
      dirtyRollupMonths: new Set(this.dirtyRollupMonths),
      dirtyLedgerMonths: new Set(this.dirtyLedgerMonths),
      dirtyRollupRoot: this.dirtyRollupRoot,
      dirtyLedgerRoot: this.dirtyLedgerRoot
    }
  }

  private restoreRequestState(snap: ReturnType<BridgeStore['snapshotRequestState']>): void {
    this.requestsMap = snap.requestsMap
    this.requestBytes = snap.requestBytes
    this.totalRequestBytes = snap.totalRequestBytes
    this.activeRequestIds = snap.activeRequestIds
    this.postedOrder = snap.postedOrder
    this.historyShards = snap.historyShards
    this.messageRequestKeys = snap.messageRequestKeys
    this.activeBindingRefs = snap.activeBindingRefs
    this.dirtyActive = snap.dirtyActive
    this.dirtyHistoryShards = snap.dirtyHistoryShards
    this.dirtyRequestsRoot = snap.dirtyRequestsRoot
    this.usageRollupMap = snap.usageRollupMap
    this.usageLedgerMap = snap.usageLedgerMap
    this.dirtyRollupMonths = snap.dirtyRollupMonths
    this.dirtyLedgerMonths = snap.dirtyLedgerMonths
    this.dirtyRollupRoot = snap.dirtyRollupRoot
    this.dirtyLedgerRoot = snap.dirtyLedgerRoot
    this.rebuildRollupMonthIndexes()
  }

  private captureDirtyMarks() {
    return {
      active: this.dirtyActive,
      history: new Set(this.dirtyHistoryShards),
      rollupMonths: new Set(this.dirtyRollupMonths),
      ledgerMonths: new Set(this.dirtyLedgerMonths)
    }
  }

  /**
   * Restores pre-write memory after a failed flush. `flushLocked` writes in parallel, so some parts may already hold the
   * rolled-back data on disk: re-mark everything that was pending as dirty so memory wins on the next flush.
   */
  private rollbackFailedFlush(snap: ReturnType<BridgeStore['snapshotRequestState']>, pending: ReturnType<BridgeStore['captureDirtyMarks']>): void {
    // The root may be missing because only its own write failed; the next flush writes the rolled-back payload first, then the root.
    const pendingRequestsRoot = this.dirtyRequestsRoot && !this.requestsRootIsV2
    const pendingRollupRoot = this.dirtyRollupRoot && !this.rollupRootIsV2
    const pendingLedgerRoot = this.dirtyLedgerRoot && !this.ledgerRootIsV2
    this.restoreRequestState(snap)
    if (pendingRequestsRoot) this.dirtyRequestsRoot = true
    if (pendingRollupRoot) this.dirtyRollupRoot = true
    if (pendingLedgerRoot) this.dirtyLedgerRoot = true
    if (pending.active) this.dirtyActive = true
    for (const shard of pending.history) this.dirtyHistoryShards.add(shard)
    for (const m of pending.rollupMonths) this.dirtyRollupMonths.add(m)
    for (const m of pending.ledgerMonths) this.dirtyLedgerMonths.add(m)
    this.scheduleFlush()
  }

  async saveRequest(record: BridgeRequestRecord): Promise<BridgeRequestRecord> {
    return this.enqueue(async () => {
      await this.load()
      const snap = this.snapshotRequestState()
      const compacted = compactRequest(cloneRequest(record))
      this.syncRequestRollupInMemory(compacted, true)
      this.indexRequestInMemory(compacted, true)
      if (!this.requestsRootIsV2) this.dirtyRequestsRoot = true
      const pendingDirty = this.captureDirtyMarks()
      try {
        // Durable boundary: immediately flush new received/notify record (and complete v1->v2 migration if pending).
        if (compacted.status === 'posted' || this.dirtyHistoryShards.size > 0) await this.flushLocked()
        else {
          await this.flushActiveOnly()
          if (this.hasPendingRollupFlush()) this.scheduleFlush()
        }
      } catch (err) {
        this.rollbackFailedFlush(snap, pendingDirty)
        throw err
      }
      return cloneRequest(compacted)
    })
  }

  /**
   * `keepOnWriteFailure`: for facts that already happened outside (the reply is in Feishu). A failed write still throws,
   * but memory keeps the new state and retries the flush; rolling back would make the next reconnect send it again.
   */
  async updateRequest(
    requestId: string,
    updater: (current: BridgeRequestRecord) => BridgeRequestRecord,
    opts?: { keepOnWriteFailure?: boolean; flush?: boolean }
  ): Promise<BridgeRequestRecord | null> {
    return this.enqueue(async () => {
      await this.load()
      const current = this.requestsMap.get(requestId)
      if (!current) return null
      const updated = compactRequest(updater(cloneRequest(current)))
      // Snapshot only when this call awaits a flush (superset of the branches below); coalesced writes never throw here.
      const syncFlush = opts?.flush || updated.status === 'posted' || current.status === 'posted' || updated.deliveryBlocked ||
        updated.outcome || updated.deliveryError || this.dirtyHistoryShards.size > 0
      const snap = syncFlush ? this.snapshotRequestState() : undefined
      this.syncRequestRollupInMemory(updated, true)
      this.indexRequestInMemory(updated, true)
      if (!this.requestsRootIsV2) this.dirtyRequestsRoot = true
      const pendingDirty = this.captureDirtyMarks()
      // Critical persistence boundary: flush immediately on terminal/posted/error states;
      // coalesce high-frequency intermediate states (`dispatched`, `progress`, reactionId) in 80ms window.
      try {
        if (updated.status === 'posted' || updated.deliveryBlocked || this.dirtyHistoryShards.size > 0) {
          this.cancelFlushTimer()
          await this.flushLocked()
        } else if (opts?.flush || updated.outcome || updated.deliveryError) {
          await this.flushActiveOnly()
          if (this.hasPendingRollupFlush()) this.scheduleFlush()
        } else {
          this.scheduleFlush()
        }
      } catch (err) {
        if (opts?.keepOnWriteFailure) this.scheduleFlush()
        else if (snap) this.rollbackFailedFlush(snap, pendingDirty)
        throw err
      }
      return cloneRequest(updated)
    })
  }

  // --- Daily Usage Rollup & Storage Maintenance ---

  listUsageRollup(): DailyUsageBucket[] {
    return Array.from(this.usageRollupMap.values()).map(cloneBucket)
  }

  getStorageStats(): StorageStats {
    let compactedRequestCount = 0
    for (const r of this.requestsMap.values()) {
      if (r.compacted) compactedRequestCount++
    }
    const rollupDaysSet = new Set<string>()
    for (const b of this.usageRollupMap.values()) rollupDaysSet.add(b.date)

    const rollupBytes =
      serializedBytes(Array.from(this.usageRollupMap.values())) +
      serializedBytes(Array.from(this.usageLedgerMap.entries()).map(([requestId, entries]) => ({ requestId, entries })))

    let dedupeBytes = 0
    for (const bucket of this.dedupeByBot.values()) dedupeBytes += bucket.bytes

    let bindingsBytes = 0
    for (const sz of this.bindingShardBytes) if (sz > 2) bindingsBytes += sz

    const requestsBytes = Math.max(0, this.totalRequestBytes)
    const totalBytes = requestsBytes + rollupBytes + dedupeBytes + bindingsBytes

    return {
      requestCount: this.requestsMap.size,
      activeRequestCount: this.activeRequestIds.size,
      compactedRequestCount,
      requestsBytes,
      rollupDays: rollupDaysSet.size,
      rollupBuckets: this.usageRollupMap.size,
      rollupBytes,
      dedupeCount: this.totalDedupeCount,
      dedupeBytes,
      bindingsCount: this.bindingsMap.size,
      bindingsBytes,
      totalBytes
    }
  }

  async compactHistory(): Promise<HistoryMaintenanceStats> {
    return this.enqueue(async () => {
      await this.load()
      const beforeStats = this.getStorageStats()
      let affectedCount = 0

      for (const [id, rec] of Array.from(this.requestsMap.entries())) {
        const isSettled = rec.status === 'posted' || Boolean(rec.outcome)
        if (!isSettled) continue
        const nextUsage = rec.usage ? { ...structuredClone(rec.usage), nodes: undefined } : undefined
        if (nextUsage && 'nodes' in nextUsage) delete nextUsage.nodes
        const nextRec = compactRequest({
          ...cloneRequest(rec),
          rawText: '',
          promptText: truncateRunes((rec.promptText || rec.rawText).trim(), 40),
          progressHistory: [],
          ...(rec.finalAnswer !== undefined ? { finalAnswer: truncateRunes(rec.finalAnswer.trim(), 48) } : {}),
          ...(rec.errorMessage !== undefined ? { errorMessage: truncateRunes(rec.errorMessage.trim(), 80) } : {}),
          ...(nextUsage ? { usage: nextUsage } : {}),
          compacted: true
        })
        const prevBytes = this.requestBytes.get(id) ?? 0
        const nextBytes = serializedBytes(nextRec) + 1
        if (!rec.compacted || nextBytes < prevBytes) {
          affectedCount++
          this.indexRequestInMemory(nextRec, true)
        }
      }

      if (affectedCount > 0) {
        this.cancelFlushTimer()
        await this.flushLocked()
      }
      const afterStats = this.getStorageStats()
      return {
        beforeCount: beforeStats.requestCount,
        afterCount: afterStats.requestCount,
        beforeBytes: beforeStats.totalBytes,
        afterBytes: afterStats.totalBytes,
        freedBytes: Math.max(0, beforeStats.totalBytes - afterStats.totalBytes),
        affectedCount,
        storage: afterStats
      }
    })
  }

  async pruneHistory(retention: HistoryPruneRetention, now = Date.now()): Promise<HistoryMaintenanceStats> {
    return this.enqueue(async () => {
      await this.load()
      const beforeStats = this.getStorageStats()
      const cutoff =
        retention === '7d'
          ? now - 7 * 86_400_000
          : retention === '30d'
            ? now - 30 * 86_400_000
            : Number.POSITIVE_INFINITY

      let affectedCount = 0
      for (const [id, rec] of Array.from(this.requestsMap.entries())) {
        const isSettled = rec.status === 'posted' || Boolean(rec.outcome)
        if (!isSettled) continue
        const settledAt = rec.postedAt ?? rec.completedAt ?? rec.createdAt
        if (settledAt >= cutoff) continue

        affectedCount++
        this.requestsMap.delete(id)
        this.totalRequestBytes -= this.requestBytes.get(id) ?? 0
        this.requestBytes.delete(id)
        this.postedOrder.delete(id)
        if (this.activeRequestIds.delete(id)) {
          this.adjustActiveBindingRef(rec.conversationKey, -1)
          this.dirtyActive = true
        }
        const shard = shardOf(id)
        if (this.historyShards[shard].delete(id)) this.dirtyHistoryShards.add(shard)
        if (rec.botId && rec.messageId) this.messageRequestKeys.delete(dedupeKey(rec.botId, rec.messageId))
        // Drop ledger entry for pruned request while KEEPING usageRollupMap totals permanently!
        this.deleteUsageLedgerEntry(id, true)
      }

      if (affectedCount > 0) {
        if (this.totalRequestBytes < 0) this.totalRequestBytes = 0
        this.cancelFlushTimer()
        await this.flushLocked()
      }
      const afterStats = this.getStorageStats()
      return {
        beforeCount: beforeStats.requestCount,
        afterCount: afterStats.requestCount,
        beforeBytes: beforeStats.totalBytes,
        afterBytes: afterStats.totalBytes,
        freedBytes: Math.max(0, beforeStats.totalBytes - afterStats.totalBytes),
        affectedCount,
        storage: afterStats
      }
    })
  }

  /**
   * Clears all request details, daily usage rollup, ledger, and message dedupe cache.
   * NEVER deletes bot profiles, App Secrets, Owner pairing states, or setup state.
   */
  async clearHistoryAndStats(): Promise<HistoryMaintenanceStats> {
    return this.enqueue(async () => {
      await this.load()
      const beforeStats = this.getStorageStats()
      const affectedCount = this.requestsMap.size + this.usageRollupMap.size

      this.requestsMap.clear()
      this.requestBytes.clear()
      this.totalRequestBytes = 0
      this.activeRequestIds.clear()
      this.postedOrder.clear()
      this.activeBindingRefs.clear()
      this.messageRequestKeys.clear()
      for (let s = 0; s < SHARD_COUNT; s++) {
        if (this.historyShards[s].size > 0 || this.persistedHistoryShards.has(s)) {
          this.historyShards[s].clear()
          this.dirtyHistoryShards.add(s)
        }
      }
      this.dirtyActive = true
      this.dirtyRequestsRoot = true

      const rollupMonthsToDelete = Array.from(new Set([...this.rollupBucketsByMonth.keys(), ...this.persistedRollupMonths]))
      const ledgerMonthsToDelete = Array.from(new Set([...this.ledgerRequestsByMonth.keys(), ...this.persistedLedgerMonths]))
      this.usageRollupMap.clear()
      this.usageLedgerMap.clear()
      this.rollupBucketsByMonth.clear()
      this.ledgerRequestsByMonth.clear()
      this.dirtyRollupMonths.clear()
      this.dirtyLedgerMonths.clear()
      this.persistedRollupMonths.clear()
      this.persistedLedgerMonths.clear()
      this.dirtyRollupRoot = true
      this.dirtyLedgerRoot = true

      if (this.memberRejections.length > 0) {
        await this.memberRejectionsCol.save([])
        this.memberRejections = []
      }

      const dedupeBotsToDelete = Array.from(new Set([...this.dedupeByBot.keys(), ...this.persistedDedupeBots]))
      for (const botId of dedupeBotsToDelete) {
        this.dedupeByBot.delete(botId)
        this.dirtyDedupeBots.delete(botId)
      }
      this.totalDedupeCount = 0
      this.dirtyDedupeRoot = true

      this.cancelFlushTimer()
      await Promise.allSettled([
        ...dedupeBotsToDelete.map((id) => this.storage.delete(this.dedupeBotKey(id))),
        ...rollupMonthsToDelete.map((m) => this.storage.delete(`${STORAGE_KEYS.usageRollup}:m:${m}`)),
        ...ledgerMonthsToDelete.map((m) => this.storage.delete(`${STORAGE_KEYS.usageLedger}:m:${m}`))
      ])
      await this.flushLocked()
      const afterStats = this.getStorageStats()
      return {
        beforeCount: beforeStats.requestCount,
        afterCount: afterStats.requestCount,
        beforeBytes: beforeStats.totalBytes,
        afterBytes: afterStats.totalBytes,
        freedBytes: Math.max(0, beforeStats.totalBytes - afterStats.totalBytes),
        affectedCount,
        storage: afterStats
      }
    })
  }

  private async flushActiveOnly(): Promise<void> {
    if (this.dirtyHistoryShards.size > 0) {
      await this.flushLocked()
      return
    }
    if (!this.dirtyActive && !this.dirtyRequestsRoot) return
    if (this.dirtyActive) {
      const activeItems: BridgeRequestRecord[] = []
      let activeBytes = 2
      for (const id of this.activeRequestIds) {
        const r = this.requestsMap.get(id)
        if (r) { activeItems.push(r); activeBytes += (this.requestBytes.get(id) ?? serializedBytes(r)) + 1 }
      }
      await this.activeRequestsCol.save(activeItems, activeBytes)
      this.dirtyActive = false
    }
    if (this.dirtyRequestsRoot) {
      const nextShards = this.collectNonEmptyShards(this.historyShards, this.persistedHistoryShards)
      await writeBoundedValue(this.storage, STORAGE_KEYS.requests, { v: 2, shards: nextShards })
      for (const s of nextShards) this.persistedHistoryShards.add(s)
      this.dirtyRequestsRoot = false
      this.requestsRootIsV2 = true
    }
  }
}
