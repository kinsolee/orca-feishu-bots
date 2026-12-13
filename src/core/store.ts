// Bounded persistent store backed by Orca `storage:own` (200 KiB single-key ceiling with
// double-buffered atomic paging, per-bot dedupe partitioning, sharded bindings/history,
// incremental byte accounting, O(1) LRU eviction, and 80ms write-behind coalescing).
import type { JsonValue } from 'orca/host'
import { CARD_TEXT_LIMITS, truncateRunes } from '../feishu/cards'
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
  ...(r.ownerDm ? { ownerDm: { ...r.ownerDm } } : {}),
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

  async load(): Promise<JsonValue[]> {
    const root = await this.storage.get(this.key)
    let records: JsonValue[] = []
    if (Array.isArray(root)) {
      records = root
    } else if (root && typeof root === 'object' && 'pages' in root) {
      const keys = root.pages
      if (!Array.isArray(keys) || !keys.every((k): k is string => typeof k === 'string' && k.startsWith(this.pagePrefix))) {
        throw new Error(`Invalid storage page index for ${this.key}`)
      }
      const pages = await Promise.all(keys.map((k) => this.storage.get(k)))
      for (const page of pages) {
        if (!Array.isArray(page)) throw new Error(`Missing storage page for ${this.key}`)
        records.push(...page)
      }
      this.activePages = keys
    }
    try {
      const keys = (await this.storage.keys?.()) ?? []
      await this.removePages(keys.filter((k) => k.startsWith(this.pagePrefix) && !this.activePages.includes(k)))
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
      const flushPage = async () => {
        const pageKey = `${this.pagePrefix}${slot}:${nextPages.length}`
        nextPages.push(pageKey)
        await writeBoundedValue(this.storage, pageKey, page)
      }
      try {
        for (const record of records) {
          const size = serializedBytes(record)
          if (page.length > 0 && bytes + size + 1 > STORAGE_VALUE_BYTES) {
            await flushPage()
            page = []; bytes = 2
          }
          bytes += size + (page.length ? 1 : 0)
          page.push(record)
        }
        await flushPage()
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
  const finalAnswer = preview(rawFinal, isDeepCompact ? 48 : posted ? STORED_POSTED_TEXT_LIMIT : CARD_TEXT_LIMITS.answer)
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
  private dirtyUsageRollup = false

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

  private dedupeBotKey(botId: string): string { return `${STORAGE_KEYS.dedupe}:b:${botId}` }

  load(): Promise<void> {
    this.loading ??= this.loadState().catch((err) => { this.loading = undefined; throw err })
    return this.loading
  }

  private async loadState(): Promise<void> {
    this.attachmentCursors.clear()
    for (const entry of (await this.attachmentCursorsCol.load()).slice(-5000)) {
      if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'number' && Number.isFinite(entry[1]) && entry[1] >= 0) this.attachmentCursors.set(entry[0], entry[1])
    }
    this.memberRejections = (await this.memberRejectionsCol.load()).filter((entry) => isPlainObject(entry) && typeof entry.botId === 'string' && typeof entry.openId === 'string') as unknown as MemberRejection[]
    const [rawBots, rawOwners, rawDedupeRoot, rawBindingsRoot, rawRequestsRoot, rawSetup] = await Promise.all([
      this.storage.get(STORAGE_KEYS.bots),
      this.storage.get(STORAGE_KEYS.owners),
      this.storage.get(STORAGE_KEYS.dedupe),
      this.storage.get(STORAGE_KEYS.bindings),
      this.storage.get(STORAGE_KEYS.requests),
      this.storage.get(STORAGE_KEYS.setup)
    ])

    this.dirtyDedupeBots.clear(); this.dirtyBindingShards.clear(); this.dirtyHistoryShards.clear()
    this.dirtyActive = false; this.dirtyDedupeRoot = false; this.dirtyBindingsRoot = false; this.dirtyRequestsRoot = false
    this.requestsRootIsV2 = false

    this.botsMap.clear()
    if (Array.isArray(rawBots)) {
      for (const item of rawBots) if (isPlainObject(item) && typeof item.id === 'string' && item.id) this.botsMap.set(item.id, item as unknown as BotProfile)
    }

    this.ownersMap.clear()
    if (isPlainObject(rawOwners)) {
      for (const [botId, val] of Object.entries(rawOwners)) if (botId && isPlainObject(val)) this.ownersMap.set(botId, val as unknown as OwnerPairingState)
    }

    // Load dedupe (v2 per-bot partitioned OR legacy v1 flat array)
    this.dedupeByBot.clear(); this.persistedDedupeBots.clear(); this.totalDedupeCount = 0
    if (isPlainObject(rawDedupeRoot) && rawDedupeRoot.v === 2 && Array.isArray(rawDedupeRoot.bots)) {
      const botIds = rawDedupeRoot.bots.filter((b): b is string => typeof b === 'string' && b.length > 0)
      const buckets = await Promise.all(botIds.map((id) => this.storage.get(this.dedupeBotKey(id))))
      for (let i = 0; i < botIds.length; i++) {
        const botId = botIds[i], raw = buckets[i]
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
    let loadedBindings: JsonValue[] = []
    let isV2Bindings = false
    if (isPlainObject(rawBindingsRoot) && rawBindingsRoot.v === 2 && Array.isArray(rawBindingsRoot.shards)) {
      isV2Bindings = true
      const shards = rawBindingsRoot.shards.filter((n): n is number => typeof n === 'number' && n >= 0 && n < SHARD_COUNT)
      for (const s of shards) this.persistedBindingShards.add(s)
      const parts = await Promise.all(shards.map((s) => this.bindingCol(s).load()))
      for (const p of parts) loadedBindings.push(...p)
    } else {
      loadedBindings = await this.legacyBindings.load()
    }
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
    let loadedRequests: JsonValue[] = []
    let isV2Requests = false
    if (isPlainObject(rawRequestsRoot) && rawRequestsRoot.v === 2 && Array.isArray(rawRequestsRoot.shards)) {
      isV2Requests = true
      this.requestsRootIsV2 = true
      const shards = rawRequestsRoot.shards.filter((n): n is number => typeof n === 'number' && n >= 0 && n < SHARD_COUNT)
      for (const s of shards) this.persistedHistoryShards.add(s)
      const [activeItems, ...histParts] = await Promise.all([this.activeRequestsCol.load(), ...shards.map((s) => this.historyCol(s).load())])
      loadedRequests.push(...activeItems)
      for (const p of histParts) loadedRequests.push(...p)
    } else {
      loadedRequests = await this.legacyRequests.load()
    }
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

    // Load daily usage rollup & per-request delta ledger
    this.usageRollupMap.clear()
    this.usageLedgerMap.clear()
    this.dirtyUsageRollup = false
    const [rawRollup, rawLedger] = await Promise.all([
      this.usageRollupCol.load().catch(() => []),
      this.usageLedgerCol.load().catch(() => [])
    ])
    for (const item of rawRollup) {
      if (isPlainObject(item) && typeof item.key === 'string' && typeof item.date === 'string') {
        this.usageRollupMap.set(item.key, cloneBucket(item as unknown as DailyUsageBucket))
      }
    }
    for (const item of rawLedger) {
      if (isPlainObject(item) && typeof item.requestId === 'string' && Array.isArray(item.entries)) {
        const entries = (item.entries as unknown[])
          .filter((e): e is DailyUsageBucket => isPlainObject(e) && typeof e.key === 'string')
          .map(cloneBucket)
        if (entries.length > 0) this.usageLedgerMap.set(item.requestId, entries)
      }
    }
    // Backfill rollup once from existing requests when upgrading from pre-rollup storage.
    if (this.usageRollupMap.size === 0 && this.usageLedgerMap.size === 0 && this.requestsMap.size > 0) {
      for (const req of this.requestsMap.values()) {
        this.syncRequestRollupInMemory(req, false)
      }
      if (this.usageRollupMap.size > 0) this.dirtyUsageRollup = true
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

    if (this.dirtyUsageRollup) {
      const rollupItems = Array.from(this.usageRollupMap.values())
      const ledgerItems: RollupLedgerRow[] = Array.from(this.usageLedgerMap.entries()).map(([requestId, entries]) => ({
        requestId,
        entries
      }))
      ops.push(
        settleWrites([this.usageRollupCol.save(rollupItems), this.usageLedgerCol.save(ledgerItems)]).then(() => {
          this.dirtyUsageRollup = false
        })
      )
    }

    if (ops.length) await settleWrites(ops)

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
    if (rootOps.length) await settleWrites(rootOps)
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
        if (this.usageLedgerMap.delete(oldestId) && markDirty) this.dirtyUsageRollup = true
      }
    }
  }

  private syncRequestRollupInMemory(record: BridgeRequestRecord, markDirty = true): void {
    const prevEntries = this.usageLedgerMap.get(record.requestId) ?? []
    const nextEntries = buildRequestRollupEntries(record)
    applyRollupDelta(this.usageRollupMap, prevEntries, nextEntries)
    this.usageLedgerMap.set(record.requestId, nextEntries)
    if (markDirty) this.dirtyUsageRollup = true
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
      dirtyUsageRollup: this.dirtyUsageRollup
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
    this.dirtyUsageRollup = snap.dirtyUsageRollup
  }

  private captureDirtyMarks() {
    return { active: this.dirtyActive, history: new Set(this.dirtyHistoryShards), rollup: this.dirtyUsageRollup }
  }

  /**
   * Restores pre-write memory after a failed flush. `flushLocked` writes in parallel, so some parts may already hold the
   * rolled-back data on disk: re-mark everything that was pending as dirty so memory wins on the next flush.
   */
  private rollbackFailedFlush(snap: ReturnType<BridgeStore['snapshotRequestState']>, pending: ReturnType<BridgeStore['captureDirtyMarks']>): void {
    // The root may be missing because only its own write failed; the next flush writes the rolled-back payload first, then the root.
    const pendingRoot = this.dirtyRequestsRoot && !this.requestsRootIsV2
    this.restoreRequestState(snap)
    if (pendingRoot) this.dirtyRequestsRoot = true
    if (pending.active) this.dirtyActive = true
    for (const shard of pending.history) this.dirtyHistoryShards.add(shard)
    if (pending.rollup) this.dirtyUsageRollup = true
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
          if (this.dirtyUsageRollup) this.scheduleFlush()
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
    opts?: { keepOnWriteFailure?: boolean }
  ): Promise<BridgeRequestRecord | null> {
    return this.enqueue(async () => {
      await this.load()
      const current = this.requestsMap.get(requestId)
      if (!current) return null
      const updated = compactRequest(updater(cloneRequest(current)))
      // Snapshot only when this call awaits a flush (superset of the branches below); coalesced writes never throw here.
      const syncFlush = updated.status === 'posted' || current.status === 'posted' || updated.deliveryBlocked ||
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
        } else if (updated.outcome || updated.deliveryError) {
          await this.flushActiveOnly()
          if (this.dirtyUsageRollup) this.scheduleFlush()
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
        if (this.usageLedgerMap.delete(id)) this.dirtyUsageRollup = true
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

      this.usageRollupMap.clear()
      this.usageLedgerMap.clear()
      this.dirtyUsageRollup = true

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
      await Promise.allSettled(dedupeBotsToDelete.map((id) => this.storage.delete(this.dedupeBotKey(id))))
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
