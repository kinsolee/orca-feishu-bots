// Bounded persistent store backed by Orca `storage:own` (200 KiB value ceiling with automatic
// double-buffered paging, serialized mutation queue, and native multi-bot storage layout).
import type { JsonValue } from 'orca/host'
import { CARD_TEXT_LIMITS, truncateRunes } from '../feishu/cards'
import type {
  BotProfile,
  BridgeRequestRecord,
  ConversationBinding,
  OwnerPairingState
} from '../types'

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
  panelDraft: 'feishu-bots:panel-draft:v1'
} as const

// Orca rejects individual storage values above 262,144 bytes; leave safe headroom.
export const STORAGE_VALUE_BYTES = 200_000
const MAX_DEDUPE_ENTRIES = 1000
const MAX_BINDING_ENTRIES = 500
const MAX_REQUEST_RECORDS = 200
const MIN_HISTORY_SLOTS = 50
const EMPTY_OWNER_STATE: Readonly<OwnerPairingState> = Object.freeze({})

const encoder = new TextEncoder()

export function serializedBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).length
}

export async function writeBoundedValue(storage: KeyValueStorage, key: string, value: unknown): Promise<void> {
  const json = JSON.stringify(value)
  if (encoder.encode(json).length > STORAGE_VALUE_BYTES) {
    throw new Error(`Storage budget exceeded for ${key}`)
  }
  await storage.set(key, JSON.parse(json) as JsonValue)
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
    } catch {
      // Optional orphan cleanup.
    }
    return records
  }

  async save(records: readonly unknown[]): Promise<void> {
    const previousPages = this.activePages
    if (serializedBytes(records) <= STORAGE_VALUE_BYTES) {
      await writeBoundedValue(this.storage, this.key, records)
      this.activePages = []
    } else {
      const slot = previousPages[0]?.startsWith(`${this.pagePrefix}0:`) ? 1 : 0
      const nextPages: string[] = []
      let page: unknown[] = []
      let bytes = 2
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
            page = []
            bytes = 2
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

  private get pagePrefix(): string {
    return `${this.key}:page:`
  }

  private async removePages(keys: string[]): Promise<void> {
    await Promise.allSettled(keys.map(async (k) => this.storage.delete(k)))
  }
}

interface DedupeEntry {
  key: string
  seenAt: number
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function dedupeKey(botId: string, messageId: string): string {
  return `${botId}:${messageId}`
}

function prune<T>(items: T[], oldestFirst: T[], maxEntries: number): T[] {
  const kept = new Map(items.map((item) => [item, serializedBytes(item) + 1]))
  let bytes = 1
  for (const size of kept.values()) bytes += size
  for (const item of oldestFirst) {
    if (kept.size <= maxEntries && bytes <= STORAGE_VALUE_BYTES) break
    bytes -= kept.get(item)!
    kept.delete(item)
  }
  return Array.from(kept.keys())
}

function compactRequest(record: BridgeRequestRecord): BridgeRequestRecord {
  const posted = record.status === 'posted'
  const preview = (text: string | undefined, limit: number): string | undefined =>
    text === undefined ? undefined : truncateRunes(text.trim(), limit)
  const progressHistory =
    !record.outcome && !posted
      ? (record.progressHistory ?? []).slice(-CARD_TEXT_LIMITS.progressEntries).map((entry) => ({
          at: entry.at,
          stage: preview(entry.stage, CARD_TEXT_LIMITS.progressStage),
          text: preview(entry.text, CARD_TEXT_LIMITS.progressText) ?? ''
        }))
      : []
  return {
    ...record,
    rawText: posted ? '' : (preview(record.rawText, CARD_TEXT_LIMITS.prompt) ?? ''),
    promptText: preview(record.promptText || record.rawText, posted ? 80 : CARD_TEXT_LIMITS.prompt) ?? '',
    progressHistory,
    finalAnswer: preview(record.finalAnswer, posted ? 120 : CARD_TEXT_LIMITS.answer),
    errorMessage: preview(record.errorMessage, posted ? 200 : CARD_TEXT_LIMITS.error),
    deliveryError: preview(record.deliveryError, 240)
  }
}

export class BridgeStore {
  private readonly bindings: BoundedCollection
  private readonly requests: BoundedCollection
  private loading?: Promise<void>
  private botsMap = new Map<string, BotProfile>()
  private ownersMap = new Map<string, OwnerPairingState>()
  private dedupeMap = new Map<string, number>()
  private bindingsMap = new Map<string, ConversationBinding>()
  private requestsMap = new Map<string, BridgeRequestRecord>()
  private messageRequestKeys = new Set<string>()
  private setupState: PersistedSetupState = {}
  private writeChain: Promise<unknown> = Promise.resolve()

  constructor(private readonly storage: KeyValueStorage) {
    this.bindings = new BoundedCollection(storage, STORAGE_KEYS.bindings)
    this.requests = new BoundedCollection(storage, STORAGE_KEYS.requests)
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(fn, fn)
    this.writeChain = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  load(): Promise<void> {
    this.loading ??= this.loadState().catch((err) => {
      this.loading = undefined
      throw err
    })
    return this.loading
  }

  private async loadState(): Promise<void> {
    const [rawBots, rawOwners, rawDedupe, rawBindings, rawRequests, rawSetup] = await Promise.all([
      this.storage.get(STORAGE_KEYS.bots),
      this.storage.get(STORAGE_KEYS.owners),
      this.storage.get(STORAGE_KEYS.dedupe),
      this.bindings.load(),
      this.requests.load(),
      this.storage.get(STORAGE_KEYS.setup)
    ])

    this.botsMap.clear()
    if (Array.isArray(rawBots)) {
      for (const item of rawBots) {
        if (isObject(item) && typeof item.id === 'string' && item.id) {
          this.botsMap.set(item.id, item as unknown as BotProfile)
        }
      }
    }

    this.ownersMap.clear()
    if (isObject(rawOwners)) {
      for (const [botId, val] of Object.entries(rawOwners)) {
        if (botId && isObject(val)) {
          this.ownersMap.set(botId, val as unknown as OwnerPairingState)
        }
      }
    }

    this.dedupeMap.clear()
    if (Array.isArray(rawDedupe)) {
      for (const item of rawDedupe) {
        if (isObject(item) && typeof item.key === 'string' && typeof item.seenAt === 'number') {
          this.dedupeMap.set(item.key, item.seenAt)
        }
      }
    }

    this.bindingsMap.clear()
    for (const item of rawBindings) {
      if (isObject(item) && typeof item.conversationKey === 'string') {
        this.bindingsMap.set(item.conversationKey, item as unknown as ConversationBinding)
      }
    }

    this.requestsMap.clear()
    this.messageRequestKeys.clear()
    for (const item of rawRequests) {
      if (isObject(item) && typeof item.requestId === 'string') {
        const compacted = compactRequest(item as unknown as BridgeRequestRecord)
        this.requestsMap.set(item.requestId, compacted)
        if (compacted.botId && compacted.messageId) {
          this.messageRequestKeys.add(dedupeKey(compacted.botId, compacted.messageId))
        }
      }
    }

    this.setupState =
      isObject(rawSetup) && typeof rawSetup.mcpLastSeenAt === 'number'
        ? { mcpLastSeenAt: rawSetup.mcpLastSeenAt }
        : {}
  }

  // --- Bot Profiles ---

  listBots(): BotProfile[] {
    return Array.from(this.botsMap.values())
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((b) => structuredClone(b))
  }

  getBot(botId: string): BotProfile | undefined {
    const bot = this.botsMap.get(botId)
    return bot ? structuredClone(bot) : undefined
  }

  async saveBot(profile: BotProfile): Promise<BotProfile> {
    return this.enqueue(async () => {
      await this.load()
      const next = new Map(this.botsMap)
      const copy = structuredClone(profile)
      next.set(copy.id, copy)
      await writeBoundedValue(this.storage, STORAGE_KEYS.bots, Array.from(next.values()))
      this.botsMap = next
      return structuredClone(copy)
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

      if (this.ownersMap.has(botId)) {
        const nextOwners = new Map(this.ownersMap)
        nextOwners.delete(botId)
        await writeBoundedValue(this.storage, STORAGE_KEYS.owners, Object.fromEntries(nextOwners))
        this.ownersMap = nextOwners
      }
      return true
    })
  }

  // --- Owner States ---

  getOwnerState(botId: string): OwnerPairingState {
    const state = this.ownersMap.get(botId)
    return state ? structuredClone(state) : {}
  }

  /** Read-only view for snapshot projection without redundant cloning. */
  peekOwnerState(botId: string): Readonly<OwnerPairingState> {
    return this.ownersMap.get(botId) ?? EMPTY_OWNER_STATE
  }

  async saveOwnerState(botId: string, nextState: OwnerPairingState): Promise<OwnerPairingState> {
    return this.enqueue(async () => {
      await this.load()
      const next = new Map(this.ownersMap)
      const copy = structuredClone(nextState)
      next.set(botId, copy)
      await writeBoundedValue(this.storage, STORAGE_KEYS.owners, Object.fromEntries(next))
      this.ownersMap = next
      return structuredClone(copy)
    })
  }

  // --- Setup ---

  getSetupState(): PersistedSetupState {
    return { ...this.setupState }
  }

  async recordMcpSeen(at: number): Promise<void> {
    return this.enqueue(async () => {
      await this.load()
      if (this.setupState.mcpLastSeenAt && at - this.setupState.mcpLastSeenAt < 30_000) return
      const next = { ...this.setupState, mcpLastSeenAt: at }
      await writeBoundedValue(this.storage, STORAGE_KEYS.setup, next)
      this.setupState = next
    })
  }

  // --- Deduplication ---

  async claimMessageId(botId: string, messageId: string, now: number): Promise<boolean> {
    const key = dedupeKey(botId, messageId)
    return this.enqueue(async () => {
      await this.load()
      if (this.dedupeMap.has(key)) return false
      const next = new Map(this.dedupeMap)
      next.set(key, now)
      await this.commitDedupe(next, key)
      return true
    })
  }

  async releaseMessageId(botId: string, messageId: string): Promise<void> {
    const key = dedupeKey(botId, messageId)
    return this.enqueue(async () => {
      await this.load()
      if (!this.dedupeMap.has(key)) return
      const next = new Map(this.dedupeMap)
      next.delete(key)
      await this.commitDedupe(next)
    })
  }

  private async commitDedupe(next: Map<string, number>, claimedKey?: string): Promise<void> {
    const entries: DedupeEntry[] = Array.from(next, ([key, seenAt]) => ({ key, seenAt }))
    const oldest = entries.filter((e) => e.key !== claimedKey).sort((a, b) => a.seenAt - b.seenAt)
    const kept = prune(entries, oldest, MAX_DEDUPE_ENTRIES)
    await writeBoundedValue(this.storage, STORAGE_KEYS.dedupe, kept)
    this.dedupeMap = new Map(kept.map((e) => [e.key, e.seenAt]))
  }

  hasMessageId(botId: string, messageId: string): boolean {
    return this.dedupeMap.has(dedupeKey(botId, messageId))
  }

  dedupeCount(): number {
    return this.dedupeMap.size
  }

  // --- Conversation Bindings ---

  getBinding(conversationKey: string): ConversationBinding | undefined {
    const b = this.bindingsMap.get(conversationKey)
    return b ? structuredClone(b) : undefined
  }

  listBindings(): ConversationBinding[] {
    return Array.from(this.bindingsMap.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((item) => structuredClone(item))
  }

  bindingCount(): number {
    return this.bindingsMap.size
  }

  async upsertBinding(binding: ConversationBinding): Promise<ConversationBinding> {
    return this.enqueue(async () => {
      await this.load()
      await this.commitBinding(structuredClone(binding))
      return structuredClone(binding)
    })
  }

  async touchBinding(conversationKey: string, updatedAt: number): Promise<void> {
    return this.enqueue(async () => {
      await this.load()
      const binding = this.bindingsMap.get(conversationKey)
      if (binding && updatedAt > binding.updatedAt) {
        await this.commitBinding({ ...binding, updatedAt })
      }
    })
  }

  private async commitBinding(binding: ConversationBinding): Promise<void> {
    const next = new Map(this.bindingsMap)
    next.set(binding.conversationKey, binding)
    if (next.size > MAX_BINDING_ENTRIES) {
      const active = new Set([binding.conversationKey])
      for (const req of this.requestsMap.values()) {
        if (req.status !== 'posted') active.add(req.conversationKey)
      }
      const oldest = Array.from(next.values())
        .filter((item) => !active.has(item.conversationKey))
        .sort((a, b) => a.updatedAt - b.updatedAt)
        .slice(0, next.size - MAX_BINDING_ENTRIES)
      for (const item of oldest) next.delete(item.conversationKey)
    }
    await this.bindings.save(Array.from(next.values()))
    this.bindingsMap = next
  }

  // --- Requests ---

  getRequest(requestId: string): BridgeRequestRecord | undefined {
    const rec = this.requestsMap.get(requestId)
    return rec ? structuredClone(rec) : undefined
  }

  hasRequestForMessage(botId: string, messageId: string): boolean {
    return this.messageRequestKeys.has(dedupeKey(botId, messageId))
  }

  listAllRequests(): BridgeRequestRecord[] {
    return Array.from(this.requestsMap.values())
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((item) => structuredClone(item))
  }

  listRequests(limit = MAX_REQUEST_RECORDS): BridgeRequestRecord[] {
    return Array.from(this.requestsMap.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit)
      .map((item) => structuredClone(item))
  }

  /** Read-only recent requests slice for snapshot projection without redundant cloning. */
  peekRequests(limit = MAX_REQUEST_RECORDS): readonly BridgeRequestRecord[] {
    return Array.from(this.requestsMap.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit)
  }

  private async commitRequests(next: Map<string, BridgeRequestRecord>): Promise<void> {
    const records = Array.from(next.values())
    const history = records
      .filter((r) => r.status === 'posted')
      .sort((a, b) => (a.postedAt ?? a.createdAt) - (b.postedAt ?? b.createdAt))
    const maxEntries = Math.max(MAX_REQUEST_RECORDS, records.length - history.length + MIN_HISTORY_SLOTS)
    const kept = prune(records, history, maxEntries)
    await this.requests.save(kept)
    const nextMap = new Map<string, BridgeRequestRecord>()
    const nextKeys = new Set<string>()
    for (const r of kept) {
      nextMap.set(r.requestId, r)
      if (r.botId && r.messageId) {
        nextKeys.add(dedupeKey(r.botId, r.messageId))
      }
    }
    this.requestsMap = nextMap
    this.messageRequestKeys = nextKeys
  }

  async saveRequest(record: BridgeRequestRecord): Promise<BridgeRequestRecord> {
    return this.enqueue(async () => {
      await this.load()
      const next = new Map(this.requestsMap)
      const compacted = compactRequest(structuredClone(record))
      next.set(record.requestId, compacted)
      await this.commitRequests(next)
      return structuredClone(compacted)
    })
  }

  async updateRequest(
    requestId: string,
    updater: (current: BridgeRequestRecord) => BridgeRequestRecord
  ): Promise<BridgeRequestRecord | null> {
    return this.enqueue(async () => {
      await this.load()
      const current = this.requestsMap.get(requestId)
      if (!current) return null
      const updated = compactRequest(updater(structuredClone(current)))
      const next = new Map(this.requestsMap)
      next.set(requestId, structuredClone(updated))
      await this.commitRequests(next)
      return structuredClone(updated)
    })
  }
}
