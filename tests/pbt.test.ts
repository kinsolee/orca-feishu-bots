// Property-Based Testing (PBT) suite covering all 15 historical Git bugs (B1–B15)
// and all 10 newly audited counterexamples (CE-1–CE-10).
// Dual-runtime compatible: runs in < 200ms via `bun run test:pbt` AND passes under `orca plugin test . --json`.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import * as fc from 'fast-check'
import type { JsonValue } from 'orca/host'
import { COMPACT_MCP_TOOLS, LocalCallbackServer } from '../src/bridge/callback-server'
import { BotManager, type SecretStore } from '../src/core/bot-manager'
import {
  buildConfigBackup,
  parseAndValidateConfigBackup,
  serializeConfigBackup
} from '../src/core/config-backup'
import { PanelDraftStore } from '../src/core/draft-store'
import { evaluateIncomingMessage, extractBotRouteCommand, generatePairingCode } from '../src/core/guard'
import { AUTOMATION_PROMPT } from '../src/core/setup-commands'
import {
  isValidBotName,
  lookupKnownWebhookBot,
  parseExtraBotRoutes,
  serializeExtraBotRoutes
} from '../src/core/routes'
import { BridgeStore, STORAGE_KEYS, type KeyValueStorage } from '../src/core/store'
import { buildCacheFriendlyPayload, OrcaWebhookDispatcher, type BotDispatchPayload, type BotDispatchResult } from '../src/core/webhook'
import { buildRelayHandoffPrompt, PREV_ANSWER_INLINE_MAX_RUNES } from '../src/core/group-relay'
import { isLightweightTextMessage } from '../src/core/request-engine'
import {
  buildNoticeCard,
  buildNotifyCard,
  buildStageCard,
  jsonByteLength,
  MAX_CARD_BYTES,
  truncateUtf8
} from '../src/feishu/cards'
import {
  LAZY_CONTEXT_THRESHOLD_RUNES,
  preparePromptWithContext,
  runeLength,
  UNTRUSTED_CONTEXT_CLOSE,
  UNTRUSTED_CONTEXT_OPEN
} from '../src/feishu/context'
import {
  FRAME_METHOD_CONTROL,
  FRAME_METHOD_DATA,
  FrameFragmentAssembler,
  marshalPbbp2Frame,
  MAX_FRAGMENT_MESSAGE_BYTES,
  MAX_FRAGMENT_PARTIALS,
  MAX_FRAGMENT_SUM,
  unmarshalPbbp2Frame,
  type Pbbp2Frame
} from '../src/feishu/pbbp2'
import type {
  FeishuBotInfo,
  FeishuClient,
  FeishuIncomingMessage,
  FeishuMessageHandler,
  FeishuStatusHandler
} from '../src/feishu/types'
import {
  DEFAULT_GLOBAL_SETTINGS,
  FEISHU_OPEN_DOMAIN,
  LARK_OPEN_DOMAIN,
  type BotConnectionSnapshot,
  type BotProfile,
  type BotProfileSnapshot,
  type BotRouteEntry,
  type BridgeSnapshot,
  type KnownWebhookBotInfo,
  type OwnerPairingState,
  type PanelDraftState
} from '../src/types'

const IS_BUN = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined'
const ENV_RUNS = Number(process.env.PBT_RUNS ?? '')
const PURE_RUNS = Number.isFinite(ENV_RUNS) && ENV_RUNS > 0 ? Math.floor(ENV_RUNS) : 60
const STATEFUL_RUNS = Number.isFinite(ENV_RUNS) && ENV_RUNS > 0 ? Math.floor(ENV_RUNS) : 15
const HTTP_RUNS = Number.isFinite(ENV_RUNS) && ENV_RUNS > 0 ? Math.min(Math.floor(ENV_RUNS), 200) : 12

// --- Shared In-Memory Fakes for Stateful PBTs ---

function assertStrictJson(value: unknown): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') { if (!Number.isFinite(value)) throw new Error('value: Invalid input'); return }
  if (Array.isArray(value)) { for (let i = 0; i < value.length; i++) assertStrictJson(value[i]); return }
  if (typeof value === 'object') { for (const k of Object.keys(value as Record<string, unknown>)) assertStrictJson((value as Record<string, unknown>)[k]); return }
  throw new Error('value: Invalid input')
}

class MemoryStorage implements KeyValueStorage {
  readonly data = new Map<string, JsonValue>()
  async get(key: string): Promise<JsonValue | null> {
    return this.data.has(key) ? structuredClone(this.data.get(key)!) : null
  }
  async set(key: string, value: JsonValue): Promise<void> {
    assertStrictJson(value)
    this.data.set(key, structuredClone(value))
  }
  async delete(key: string): Promise<void> {
    this.data.delete(key)
  }
  async keys(): Promise<string[]> {
    return Array.from(this.data.keys())
  }
}

class MemorySecrets implements SecretStore {
  readonly map = new Map<string, string>()
  onGet?: () => Promise<void>
  async get(key: string): Promise<string | null> {
    if (this.onGet) await this.onGet()
    return this.map.get(key) ?? null
  }
  async set(key: string, value: string): Promise<void> {
    this.map.set(key, value)
  }
  async delete(key: string): Promise<void> {
    this.map.delete(key)
  }
}

class MockFeishuClient implements FeishuClient {
  status: BotConnectionSnapshot
  onStatus?: FeishuStatusHandler
  replies: Array<{ kind: 'card' | 'text'; messageId: string; replyInThread: boolean; card?: Record<string, unknown> }> = []
  patches: Array<{ messageId: string; card: Record<string, unknown> }> = []
  sentCards: Array<{ target: { receiveIdType: string; receiveId: string }; card: Record<string, unknown> }> = []
  reactionsAdded: Array<{ messageId: string; emoji: string }> = []
  reactionsDeleted: Array<{ messageId: string; reactionId: string }> = []
  private msgSeq = 1

  constructor(botOpenId = 'ou_bot_mock') {
    this.status = { state: 'offline', since: 0, botOpenId, botInfoStatus: 'ok', botInfoRetryCount: 0 }
  }

  async start(_onMessage: FeishuMessageHandler, onStatus?: FeishuStatusHandler): Promise<void> {
    this.onStatus = onStatus
    this.status = { ...this.status, state: 'connected', since: Date.now() }
    this.onStatus?.(this.getStatus())
  }

  async stop(): Promise<void> {
    this.status = { ...this.status, state: 'offline', since: Date.now() }
    this.onStatus?.(this.getStatus())
  }

  getStatus(): BotConnectionSnapshot {
    return { ...this.status }
  }

  async refreshBotInfo(): Promise<FeishuBotInfo> {
    return { openId: this.status.botOpenId }
  }

  async addReaction(messageId: string, emojiType: string): Promise<string | null> {
    this.reactionsAdded.push({ messageId, emoji: emojiType })
    return `rx_${this.reactionsAdded.length}`
  }

  async deleteReaction(messageId: string, reactionId: string): Promise<void> {
    this.reactionsDeleted.push({ messageId, reactionId })
  }

  async replyCard(params: { messageId: string; card: Record<string, unknown>; replyInThread: boolean }) {
    const id = `reply_${this.msgSeq++}`
    this.replies.push({ kind: 'card', messageId: params.messageId, replyInThread: params.replyInThread, card: params.card })
    return { messageId: id, repliedInThread: params.replyInThread }
  }

  async patchCard(messageId: string, card: Record<string, unknown>): Promise<void> {
    this.patches.push({ messageId, card })
  }

  async replyText(params: { messageId: string; text: string; replyInThread: boolean }) {
    const id = `text_${this.msgSeq++}`
    this.replies.push({ kind: 'text', messageId: params.messageId, replyInThread: params.replyInThread })
    return { messageId: id, repliedInThread: params.replyInThread }
  }

  async sendCard(params: { target: { receiveIdType: 'chat_id' | 'open_id'; receiveId: string }; card: Record<string, unknown> }) {
    const id = `sent_${this.msgSeq++}`
    this.sentCards.push({ target: params.target, card: params.card })
    return { messageId: id }
  }

  async getMessage() {
    return []
  }
}

let msgCounter = 1
function makeIncomingMsg(overrides: Partial<FeishuIncomingMessage> = {}): FeishuIncomingMessage {
  const id = overrides.messageId ?? `om_pbt_${msgCounter++}`
  return {
    messageId: id,
    chatId: 'oc_dm_owner',
    chatType: 'p2p',
    senderOpenId: 'ou_owner_1',
    senderUnionId: 'on_owner_1',
    senderType: 'user',
    messageType: 'text',
    rawContent: JSON.stringify({ text: overrides.text ?? 'hello' }),
    text: 'hello',
    mentions: [],
    createTimeMs: 1000,
    ...overrides
  }
}

// --- Shared Arbitraries ---

const VALID_BOT_NAME_CHARS = [
  ...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 _-./:@+!?',
  '管', '家', '助', '手', '研', '发', '测', '试', '🤖', '🚀'
]

const arbValidBotName = (): fc.Arbitrary<string> =>
  fc
    .array(fc.constantFrom(...VALID_BOT_NAME_CHARS), { minLength: 1, maxLength: 32 })
    .map((chars) => chars.join('').trim())
    .filter((s) => s.length >= 1 && s.length <= 80 && !s.startsWith('#') && !s.includes('=') && isValidBotName(s))

const arbInvalidBotName = (): fc.Arbitrary<string> =>
  fc.oneof(
    fc.string({ minLength: 0, maxLength: 20 }).map((s) => `#${s}`),
    fc.tuple(fc.string({ minLength: 1, maxLength: 10 }), fc.string({ minLength: 1, maxLength: 10 })).map(([a, b]) => `${a}=${b}`),
    fc.constant('bot\nname'),
    fc.constant('bot\rname'),
    fc.constant('bot\x00name'),
    fc.constant('a'.repeat(81))
  )

const arbHttpUrl = (): fc.Arbitrary<string> =>
  fc
    .tuple(
      fc.constantFrom('http', 'https'),
      fc.stringMatching(/^[a-z0-9]{2,12}$/),
      fc.constantFrom('local', 'example.com', 'hooks.dev'),
      fc.stringMatching(/^[a-zA-Z0-9_-]{1,20}$/)
    )
    .map(([proto, sub, tld, path]) => `${proto}://${sub}.${tld}/wh/${path}`)

const arbIdentifier = (prefix: string): fc.Arbitrary<string> =>
  fc.stringMatching(/^[a-zA-Z0-9_-]{3,20}$/).map((s) => `${prefix}${s}`)

// --- Dual-Runtime `orca` Loader for P8 (Bun mock.module vs Node orca/testing) ---

type AtomRef<T> = { __atom: symbol; init: T }
const bunAtomValues = new Map<symbol, unknown>()
let bunPluginRequestImpl: (name: string, input?: unknown) => Promise<unknown> = async () => null
const bunPanelListeners = new Map<string, Set<(payload: unknown) => void>>()

if (IS_BUN) {
  const bunTest = await import('bun:test')
  bunTest.mock.module('orca', () => ({
    atom: <T>(...args: unknown[]): AtomRef<T> => {
      const init = (typeof args[0] === 'string' ? args[1] : args[0]) as T
      const sym = Symbol('atom')
      bunAtomValues.set(sym, structuredClone(init))
      return { __atom: sym, init }
    },
    read: <T>(a: AtomRef<T>): T => {
      if (!bunAtomValues.has(a.__atom)) bunAtomValues.set(a.__atom, structuredClone(a.init))
      return bunAtomValues.get(a.__atom) as T
    },
    set: <T>(a: AtomRef<T>, value: T): void => {
      bunAtomValues.set(a.__atom, value)
    },
    update: <T>(a: AtomRef<T>, fn: (prev: T) => T): void => {
      const prev = bunAtomValues.has(a.__atom) ? (bunAtomValues.get(a.__atom) as T) : structuredClone(a.init)
      bunAtomValues.set(a.__atom, fn(prev))
    },
    plugin: {
      request: (name: string, input?: unknown) => bunPluginRequestImpl(name, input),
      on: (event: string, handler: (payload: unknown) => void) => {
        let set = bunPanelListeners.get(event)
        if (!set) {
          set = new Set()
          bunPanelListeners.set(event, set)
        }
        set.add(handler)
        return { dispose: () => set!.delete(handler) }
      }
    },
    files: { saveAs: async () => undefined },
    shell: { openExternal: async () => undefined }
  }))
}

const orcaRuntime = await import('orca')
const panelState = await import('../src/panel/state')

// ============================================================================
// P1–P11 Property-Based Tests
// ============================================================================

describe('PBT Suite (P1–P11): 15 Historical Bugs + 10 Audit Counterexamples', () => {
  // P1: Route serialization lossless roundtrip + targetBot validation (B8, B14)
  test('P1: extra bot routes serialize/parse roundtrip & targetBot validation (B8, B14)', async () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ name: arbValidBotName(), webhookUrl: arbHttpUrl() }, { noNullPrototype: true }), { maxLength: 10 }),
        (routes) => {
          const serialized = serializeExtraBotRoutes(routes)
          const parsed = parseExtraBotRoutes(serialized)
          assert.deepEqual(parsed, routes)
        }
      ),
      { numRuns: PURE_RUNS }
    )

    // B14: BotManager createBot & updateBot reject every invalid targetBot and accept valid ones.
    await fc.assert(
      fc.asyncProperty(arbInvalidBotName(), arbValidBotName(), async (badName, goodName) => {
        const manager = new BotManager({
          store: new BridgeStore(new MemoryStorage()),
          secrets: new MemorySecrets(),
          dispatcher: { dispatch: async () => ({ accepted: true }) },
          getSettings: () => ({ ...DEFAULT_GLOBAL_SETTINGS, autoConnect: false }),
          clientFactory: () => new MockFeishuClient()
        })
        let threwCreate = false
        try {
          await manager.createBot({
            name: 'ValidBot',
            appId: 'cli_valid',
            appSecret: 'sec_valid',
            targetBot: badName,
            autoConnect: false
          })
        } catch {
          threwCreate = true
        }
        assert.equal(threwCreate, true)

        const created = await manager.createBot({
          name: 'ValidBot',
          appId: 'cli_valid',
          appSecret: 'sec_valid',
          targetBot: goodName,
          autoConnect: false
        })
        assert.equal(created.targetBot, goodName)

        let threwUpdate = false
        try {
          await manager.updateBot({ botId: created.id, targetBot: badName })
        } catch {
          threwUpdate = true
        }
        assert.equal(threwUpdate, true)
        await manager.dispose()
      }),
      { numRuns: Math.min(PURE_RUNS, 20) }
    )
  })

  // P2: Longest-prefix route disambiguation (B12)
  test('P2: extractBotRouteCommand resolves longest multi-word prefix without false boundary matches (B12)', () => {
    const arbWord = fc.stringMatching(/^[A-Za-z0-9\u4e00-\u9fa5]{1,8}$/)
    fc.assert(
      fc.property(
        arbWord,
        arbWord,
        arbWord,
        fc.constantFrom(' ', '  ', ':', '：', ' : ', ' ： '),
        fc.array(fc.stringMatching(/^@[A-Za-z0-9_]{1,8}$/), { maxLength: 3 }),
        fc.string({ minLength: 1, maxLength: 60 }).map((s) => s.replace(/^[\s:：]+/, 'x')),
        fc.boolean(),
        (w1, w2, w3, sep, mentions, rawPrompt, upperQuery) => {
          const shortName = w1
          const midName = `${w1} ${w2}`
          const longName = `${w1} ${w2} ${w3}`
          const routes: BotRouteEntry[] = [
            { name: shortName, webhookUrl: 'https://hooks.local/1', isDefault: true },
            { name: midName, webhookUrl: 'https://hooks.local/2', isDefault: false },
            { name: longName, webhookUrl: 'https://hooks.local/3', isDefault: false }
          ]
          const prompt = rawPrompt.trim() || 'task'
          const prefix = mentions.length > 0 ? `${mentions.join(' ')} ` : ''
          const queryName = upperQuery ? longName.toUpperCase() : longName.toLowerCase()
          const res = extractBotRouteCommand(`${prefix}/${queryName}${sep}${prompt}`, routes)
          assert.equal(res.matched, true)
          if (res.matched) {
            assert.equal(res.route.name, longName)
            assert.equal(res.prompt, prompt)
          }

          // No boundary separator -> must not falsely match shorter prefix!
          const glued = extractBotRouteCommand(`/${shortName}NoBoundarySuffix arg`, [
            { name: shortName, webhookUrl: 'https://hooks.local/1', isDefault: true }
          ])
          assert.equal(glued.matched, false)
        }
      ),
      { numRuns: PURE_RUNS }
    )
  })

  // P3: Prototype pollution immunity (B13)
  test('P3: lookupKnownWebhookBot never returns Object.prototype properties (B13)', () => {
    const protoKeys = Object.getOwnPropertyNames(Object.prototype).concat(['__proto__', 'constructor', 'toString'])
    fc.assert(
      fc.property(
        fc.oneof(fc.constantFrom(...protoKeys), fc.string({ maxLength: 24 })),
        fc.array(
          fc.record({
            botName: arbValidBotName(),
            sourceLabel: fc.string({ minLength: 1, maxLength: 16 }),
            maskedUrl: arbHttpUrl()
          }),
          { maxLength: 5 }
        ),
        (query, entries) => {
          const map: Record<string, KnownWebhookBotInfo> = {}
          for (const e of entries) map[e.botName] = e
          const res = lookupKnownWebhookBot(map, query)
          if (res !== undefined) {
            assert.equal(typeof res, 'object')
            assert.equal(typeof res.maskedUrl, 'string')
            assert.equal(typeof res.botName, 'string')
            const existsOwn = Object.entries(map).some(
              ([k, v]) => Object.prototype.hasOwnProperty.call(map, k) && v === res
            )
            assert.equal(existsOwn, true)
          }
        }
      ),
      { numRuns: PURE_RUNS }
    )
  })

  // P4: Config backup export-validate-import roundtrip & mismatch rejection (B8, B9)
  test('P4: config backup roundtrips without secrets and rejects appSecret or mismatched expectedOwnerAppId (B8, B9)', () => {
    const arbBotWithOwner = fc.record({
      id: arbIdentifier('bot_'),
      name: arbValidBotName(),
      appId: arbIdentifier('cli_'),
      appSecret: arbIdentifier('SUPER_SECRET_'),
      domain: fc.constantFrom(FEISHU_OPEN_DOMAIN, LARK_OPEN_DOMAIN),
      targetBot: arbValidBotName(),
      webhookUrl: fc.oneof(fc.constant(''), arbHttpUrl()),
      fastWebhookUrl: fc.oneof(fc.constant(''), arbHttpUrl()),
      extraRoutes: fc.array(fc.record({ name: arbValidBotName(), webhookUrl: arbHttpUrl() }), { maxLength: 3 }),
      allowedGroups: fc.array(arbIdentifier('oc_'), { maxLength: 3 }),
      allowGroupPrefixWithoutMention: fc.boolean(),
      groupReplyMode: fc.constantFrom<'in-place' | 'owner-dm'>('in-place', 'owner-dm'),
      sessionMode: fc.constantFrom<'chat' | 'new'>('chat', 'new'),
      autoConnect: fc.boolean(),
      ownerKind: fc.constantFrom<'none' | 'paired' | 'prebound'>('none', 'paired', 'prebound')
    })

    fc.assert(
      fc.property(fc.array(arbBotWithOwner, { minLength: 1, maxLength: 6 }), (rawList) => {
        const seenAppIds = new Set<string>()
        const seenBotIds = new Set<string>()
        const profiles: BotProfile[] = []
        const owners = new Map<string, OwnerPairingState>()
        const secrets: string[] = []

        for (const item of rawList) {
          if (seenAppIds.has(item.appId) || seenBotIds.has(item.id)) continue
          seenAppIds.add(item.appId)
          seenBotIds.add(item.id)
          secrets.push(item.appSecret)

          const seenRouteLower = new Set<string>()
          const uniqueRoutes = item.extraRoutes.filter((r) => {
            const k = r.name.toLowerCase()
            if (seenRouteLower.has(k)) return false
            seenRouteLower.add(k)
            return true
          })

          profiles.push({
            id: item.id,
            name: item.name,
            appId: item.appId,
            domain: item.domain,
            targetBot: item.targetBot,
            webhookUrl: item.webhookUrl,
            ...(item.fastWebhookUrl ? { fastWebhookUrl: item.fastWebhookUrl } : {}),
            botRoutes: serializeExtraBotRoutes(uniqueRoutes),
            allowedChatIds: item.allowedGroups.join('\n'),
            allowGroupPrefixWithoutMention: item.allowGroupPrefixWithoutMention,
            groupReplyMode: item.groupReplyMode,
            sessionMode: item.sessionMode,
            autoConnect: item.autoConnect,
            createdAt: 1000,
            updatedAt: 2000
          })

          if (item.ownerKind === 'paired') {
            owners.set(item.id, {
              ownerOpenId: `ou_${item.appId}`,
              ownerDmChatId: `oc_dm_${item.appId}`,
              ownerUnionId: `on_${item.appId}`,
              ownerName: 'Owner',
              pairedAt: 1500
            })
          } else if (item.ownerKind === 'prebound') {
            owners.set(item.id, {
              expectedOwnerOpenId: `ou_pre_${item.appId}`,
              expectedOwnerAppId: item.appId,
              expectedOwnerSetAt: 1500
            })
          }
        }
        if (profiles.length === 0) return

        const backup = buildConfigBackup(profiles, (id) => owners.get(id) ?? {}, 5000)
        const json = serializeConfigBackup(backup)

        for (const sec of secrets) {
          assert.equal(json.includes(sec), false)
        }

        const validated = parseAndValidateConfigBackup(json)
        assert.equal(validated.bots.length, profiles.length)
        for (let idx = 0; idx < profiles.length; idx++) {
          assert.equal(validated.bots[idx].sessionMode, profiles[idx].sessionMode)
          assert.equal(validated.bots[idx].fastWebhookUrl ?? '', profiles[idx].fastWebhookUrl ?? '')
        }

        // Mutate 1: inject appSecret -> must throw
        const withSecret = structuredClone(backup) as unknown as { bots: Array<Record<string, unknown>> }
        withSecret.bots[0].appSecret = 'leaked_secret'
        let threwSecret = false
        try {
          parseAndValidateConfigBackup(JSON.stringify(withSecret))
        } catch {
          threwSecret = true
        }
        assert.equal(threwSecret, true)

        // Mutate 2: mismatched expectedOwnerAppId -> must throw (B9)
        const withBadApp = structuredClone(backup)
        withBadApp.bots[0].owner = {
          expectedOwnerOpenId: 'ou_mismatch',
          expectedOwnerAppId: `${withBadApp.bots[0].appId}_DIFFERENT`
        }
        let threwMismatch = false
        try {
          parseAndValidateConfigBackup(JSON.stringify(withBadApp))
        } catch {
          threwMismatch = true
        }
        assert.equal(threwMismatch, true)
      }),
      { numRuns: PURE_RUNS }
    )
  })

  // P5: Cross-region isolation & credential change resets (Stateful — B2, B3, B4, B5, CE-3)
  test('P5: stateful cross-region isolation, owner reset on appId/domain change, and prebind-before-connect (B2-B5, CE-3)', async () => {
    interface P5Model {
      botIds: string[]
      domains: Map<string, string>
      paired: Set<string>
    }
    interface P5Real {
      clock: number
      storage: MemoryStorage
      secrets: MemorySecrets
      store: BridgeStore
      manager: BotManager
      clients: Map<string, MockFeishuClient>
      botSeq: number
    }

    type P5Cmd = fc.AsyncCommand<P5Model, P5Real>

    const createBotCmd = (domain: string): P5Cmd => ({
      check: (m) => m.botIds.length < 4,
      run: async (m, r) => {
        const idx = ++r.botSeq
        const bot = await r.manager.createBot({
          name: `Bot${idx}`,
          appId: `cli_p5_${idx}`,
          appSecret: `sec_p5_${idx}`,
          domain,
          targetBot: `Target${idx}`,
          webhookUrl: `https://hooks.local/p5/${idx}`,
          allowedChatIds: 'oc_grp_p5'
        })
        m.botIds.push(bot.id)
        m.domains.set(bot.id, domain)
      },
      toString: () => `CreateBot(${domain})`
    })

    const pairOwnerCmd = (botIdx: number): P5Cmd => ({
      check: (m) => m.botIds.length > 0,
      run: async (m, r) => {
        const botId = m.botIds[botIdx % m.botIds.length]
        const { code } = await r.manager.createPairingCode(botId)
        const res = await r.manager.handleIncomingMessage(
          botId,
          makeIncomingMsg({
            chatId: `oc_dm_${botId}`,
            senderOpenId: `ou_owner_${botId}`,
            senderUnionId: `on_owner_${botId}`,
            text: `/pair ${code}`
          })
        )
        const expectedReason = m.paired.has(botId) ? 'already_paired' : 'pair_success'
        assert.equal(res.reason, expectedReason)
        m.paired.add(botId)
      },
      toString: () => `PairOwner(${botIdx})`
    })

    const copyOwnerCmd = (fromIdx: number, toIdx: number): P5Cmd => ({
      check: (m) => m.botIds.length >= 2,
      run: async (m, r) => {
        const fromId = m.botIds[fromIdx % m.botIds.length]
        const toId = m.botIds[toIdx % m.botIds.length]
        if (fromId === toId) return
        const fromDom = m.domains.get(fromId)!
        const toDom = m.domains.get(toId)!
        let failed = false
        try {
          await r.manager.copyOwnerFromBot(fromId, toId)
        } catch {
          failed = true
        }
        if (fromDom !== toDom) {
          assert.equal(failed, true)
        } else if (m.paired.has(fromId)) {
          assert.equal(failed, false)
          m.paired.delete(toId)
        }
      },
      toString: () => `CopyOwner(${fromIdx}->${toIdx})`
    })

    const updateCredsCmd = (botIdx: number, changeAppId: boolean, changeDomain: boolean): P5Cmd => ({
      check: (m) => m.botIds.length > 0 && (changeAppId || changeDomain),
      run: async (m, r) => {
        const botId = m.botIds[botIdx % m.botIds.length]
        const current = r.store.getBot(botId)!
        const nextDomain = changeDomain
          ? current.domain === FEISHU_OPEN_DOMAIN
            ? LARK_OPEN_DOMAIN
            : FEISHU_OPEN_DOMAIN
          : current.domain
        const nextAppId = changeAppId ? `${current.appId}_r${++r.botSeq}` : current.appId
        await r.manager.updateBot({ botId, appId: nextAppId, domain: nextDomain })
        m.domains.set(botId, nextDomain)
        m.paired.delete(botId)
        assert.deepEqual(r.store.getOwnerState(botId), {})
      },
      toString: () => `UpdateCreds(${botIdx}, app=${changeAppId}, dom=${changeDomain})`
    })

    const evictedLateDomainChangeCmd = (botIdx: number, changeDomainOnly: boolean): P5Cmd => ({
      check: (m) => m.botIds.length > 0 && m.paired.size > 0,
      run: async (m, r) => {
        const pairedIds = Array.from(m.paired)
        const botId = pairedIds[botIdx % pairedIds.length]
        const bot = r.store.getBot(botId)!
        const req = await r.manager.handleIncomingMessage(
          botId,
          makeIncomingMsg({
            chatId: 'oc_grp_p5',
            chatType: 'group',
            senderOpenId: `ou_owner_${botId}`,
            senderUnionId: `on_owner_${botId}`,
            text: '@_user_1 slow work',
            mentions: [{ key: '@_user_1', openId: `ou_bot_${bot.appId}`, name: bot.name }]
          })
        )
        if (!req.requestId) return
        r.clock += 35_000
        await r.manager.sweepTimeouts()

        // Evict all bindings from storage & reload!
        await r.storage.set(STORAGE_KEYS.bindings, [])
        const reloadedStore = new BridgeStore(r.storage)
        await reloadedStore.load()

        const nextDomain = bot.domain === FEISHU_OPEN_DOMAIN ? LARK_OPEN_DOMAIN : FEISHU_OPEN_DOMAIN
        const nextAppId = changeDomainOnly ? bot.appId : `${bot.appId}_rot${++r.botSeq}`
        const tempMgr = new BotManager({
          store: reloadedStore,
          secrets: r.secrets,
          dispatcher: { dispatch: async () => ({ accepted: true }) },
          getSettings: () => ({ callbackPort: 0, requestTimeoutSec: 20, autoConnect: true, enableUsageAttribution: true }),
          clientFactory: (b) => new MockFeishuClient(`ou_bot_${b.appId}`),
          now: () => r.clock
        })
        await tempMgr.initialize()
        await tempMgr.updateBot({ botId, appId: nextAppId, domain: nextDomain })
        const { code } = await tempMgr.createPairingCode(botId)
        await tempMgr.handleIncomingMessage(
          botId,
          makeIncomingMsg({ chatId: 'oc_dm_new', senderOpenId: `ou_owner_${botId}`, text: `/pair ${code}` })
        )

        // B5 + CE-3: Even after binding eviction & domain-only change, late result MUST be forbidden!
        const late = await tempMgr.handleBotComplete({ requestId: req.requestId, answer: 'stale' })
        assert.equal(late.ok, false)
        assert.equal(late.code, 'forbidden')
        await tempMgr.dispose()
      },
      toString: () => `EvictedLateScopeCheck(${botIdx}, domainOnly=${changeDomainOnly})`
    })

    const oneClickPrebindCmd = (domain: string): P5Cmd => ({
      check: (m) => m.botIds.length < 4,
      run: async (m, r) => {
        const idx = ++r.botSeq
        const bot = await r.manager.createBot(
          {
            name: `Quick${idx}`,
            appId: `cli_q_${idx}`,
            appSecret: `sec_q_${idx}`,
            domain,
            targetBot: `QuickTarget${idx}`
          },
          { deferConnect: true }
        )
        m.botIds.push(bot.id)
        m.domains.set(bot.id, domain)
        await r.manager.prebindOwner(bot.id, bot.appId, `ou_creator_${idx}`)
        assert.equal(r.store.getOwnerState(bot.id).expectedOwnerOpenId, `ou_creator_${idx}`)
        await r.manager.connectBot(bot.id)
        assert.equal(r.store.getOwnerState(bot.id).expectedOwnerOpenId, `ou_creator_${idx}`)
        assert.equal(r.clients.has(bot.id), true)
      },
      toString: () => `OneClickPrebind(${domain})`
    })

    const arbCmd = fc.oneof(
      fc.constantFrom(FEISHU_OPEN_DOMAIN, LARK_OPEN_DOMAIN).map(createBotCmd),
      fc.nat(5).map(pairOwnerCmd),
      fc.tuple(fc.nat(5), fc.nat(5)).map(([a, b]) => copyOwnerCmd(a, b)),
      fc.tuple(fc.nat(5), fc.boolean(), fc.boolean()).filter(([, a, d]) => a || d).map(([i, a, d]) => updateCredsCmd(i, a, d)),
      fc.tuple(fc.nat(5), fc.boolean()).map(([i, dOnly]) => evictedLateDomainChangeCmd(i, dOnly)),
      fc.constantFrom(FEISHU_OPEN_DOMAIN, LARK_OPEN_DOMAIN).map(oneClickPrebindCmd)
    )

    await fc.assert(
      fc.asyncProperty(fc.commands([arbCmd], { maxCommands: 8 }), async (cmds) => {
        const storage = new MemoryStorage()
        const secrets = new MemorySecrets()
        const store = new BridgeStore(storage)
        const clients = new Map<string, MockFeishuClient>()
        const real: P5Real = {
          clock: 1_000_000,
          storage,
          secrets,
          store,
          clients,
          botSeq: 0,
          manager: null as unknown as BotManager
        }
        real.manager = new BotManager({
          store,
          secrets,
          dispatcher: { dispatch: async () => ({ accepted: true, statusCode: 200 }) },
          getSettings: () => ({ callbackPort: 0, requestTimeoutSec: 20, autoConnect: true, enableUsageAttribution: true }),
          clientFactory: (b) => {
            const c = new MockFeishuClient(`ou_bot_${b.appId}`)
            clients.set(b.id, c)
            return c
          },
          now: () => real.clock
        })
        try {
          await fc.asyncModelRun(
            () => ({ model: { botIds: [] as string[], domains: new Map<string, string>(), paired: new Set<string>() }, real }),
            cmds
          )
        } finally {
          await real.manager.dispose()
        }
      }),
      { numRuns: STATEFUL_RUNS }
    )
  })

  // P6: Callback server body size ceiling (413) & auth boundary (B1)
  test('P6: LocalCallbackServer enforces 401 auth and clean 413 Connection: close over >1 MiB bodies (B1)', async () => {
    const server = new LocalCallbackServer({
      port: 0,
      runtimeFilePath: null,
      handlers: {
        onProgress: async () => ({ ok: true }),
        onComplete: async () => ({ ok: true }),
        onFail: async () => ({ ok: true }),
        onNotify: async () => ({ ok: true })
      }
    })
    const { callbackUrl, token } = await server.start()
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.oneof(
            fc.integer({ min: 16, max: 2048 }),
            fc.integer({ min: 1024 * 1024 + 64, max: 1024 * 1024 + 128 * 1024 })
          ),
          fc.boolean(),
          async (bodySize, validToken) => {
            const payload =
              bodySize <= 2048
                ? JSON.stringify({ request_id: 'req_1', text: 'x'.repeat(bodySize) })
                : `{"request_id":"req_1","text":"${'a'.repeat(bodySize)}"}`
            const res = await fetch(`${callbackUrl}/callback/progress`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${validToken ? token : 'wrong_token'}`,
                'Content-Type': 'application/json'
              },
              body: payload
            })
            if (!validToken) {
              assert.equal(res.status, 401)
              await res.text()
            } else if (Buffer.from(payload, 'utf8').length > 1024 * 1024) {
              assert.equal(res.status, 413)
              assert.equal(res.headers.get('connection')?.toLowerCase(), 'close')
              const json = (await res.json()) as { ok: boolean; error: string }
              assert.deepEqual(json, { ok: false, error: 'payload_too_large' })
            } else {
              assert.equal(res.status, 200)
              const json = (await res.json()) as { ok: boolean }
              assert.equal(json.ok, true)
            }
          }
        ),
        { numRuns: HTTP_RUNS }
      )
    } finally {
      await server.stop()
    }
  })

  // P7: pbbp2 frame codec roundtrip, ArrayBuffer invariant, fragment assembly & bounds (B7, CE-10)
  test('P7: pbbp2 marshal/unmarshal roundtrip, ArrayBuffer backing, out-of-order assembly & DoS bounds (B7, CE-10)', () => {
    const arbFrame: fc.Arbitrary<Pbbp2Frame> = fc.record({
      seqId: fc.bigInt({ min: 0n, max: (1n << 64n) - 1n }),
      logId: fc.bigInt({ min: 0n, max: (1n << 64n) - 1n }),
      service: fc.integer({ min: -2147483648, max: 2147483647 }),
      method: fc.constantFrom(FRAME_METHOD_CONTROL, FRAME_METHOD_DATA),
      headers: fc.array(
        fc.record({ key: fc.string({ maxLength: 24 }), value: fc.string({ maxLength: 48 }) }, { noNullPrototype: true }),
        { maxLength: 10 }
      ),
      payloadEncoding: fc.constantFrom('', 'utf8', 'gzip'),
      payloadType: fc.constantFrom('', 'json', 'pb'),
      payload: fc.option(fc.uint8Array({ minLength: 0, maxLength: 2048 }), { nil: undefined }),
      logIdNew: fc.string({ maxLength: 32 })
    })

    fc.assert(
      fc.property(arbFrame, (frame) => {
        const wire = marshalPbbp2Frame(frame)
        assert.equal(wire.buffer instanceof ArrayBuffer, true)
        const decoded = unmarshalPbbp2Frame(wire)
        assert.ok(decoded !== null)
        assert.equal(decoded.seqId, frame.seqId)
        assert.equal(decoded.logId, frame.logId)
        assert.equal(decoded.service, frame.service)
        assert.equal(decoded.method, frame.method)
        assert.deepEqual(decoded.headers, frame.headers)
        assert.equal(decoded.payloadEncoding, frame.payloadEncoding)
        assert.equal(decoded.payloadType, frame.payloadType)
        assert.equal(decoded.logIdNew, frame.logIdNew)
        if (frame.payload === undefined) {
          assert.equal(decoded.payload, undefined)
        } else {
          assert.deepEqual(Array.from(decoded.payload ?? []), Array.from(frame.payload))
        }
      }),
      { numRuns: PURE_RUNS }
    )

    // Out-of-order fragment reassembly
    fc.assert(
      fc.property(
        fc.array(fc.uint8Array({ minLength: 1, maxLength: 128 }), { minLength: 1, maxLength: 12 }).chain((chunks) =>
          fc.shuffledSubarray(
            chunks.map((_, idx) => idx),
            { minLength: chunks.length, maxLength: chunks.length }
          ).map((order) => ({ chunks, order }))
        ),
        ({ chunks, order }) => {
          const asm = new FrameFragmentAssembler(10_000)
          const sum = chunks.length
          let result: Uint8Array | null = null
          for (let i = 0; i < order.length; i++) {
            const seq = order[i]
            const out = asm.push('msg_p7', sum, seq, chunks[seq], 1000 + i)
            if (i < order.length - 1) {
              assert.equal(out, null)
            } else {
              result = out
            }
          }
          assert.ok(result !== null)
          const expected = Buffer.concat(chunks)
          assert.deepEqual(Array.from(result), Array.from(expected))
        }
      ),
      { numRuns: PURE_RUNS }
    )

    // CE-10: Hard DoS bounds (sum > 64, partials > 128, totalBytes > 4 MiB)
    const asm = new FrameFragmentAssembler(60_000)
    assert.equal(asm.push('huge_sum', 10_000_000, 0, new Uint8Array([1, 2, 3]), 1000), null)
    assert.equal(asm.push('over_sum', MAX_FRAGMENT_SUM + 1, 0, new Uint8Array([1]), 1000), null)
    assert.equal(asm.partialCount, 0)

    for (let i = 0; i < MAX_FRAGMENT_PARTIALS + 20; i++) {
      assert.equal(asm.push(`m_${i}`, 2, 0, new Uint8Array([i & 0xff]), 1000), null)
    }
    assert.ok(asm.partialCount <= MAX_FRAGMENT_PARTIALS)

    const asmBytes = new FrameFragmentAssembler(60_000)
    const twoMb = new Uint8Array(Math.floor(MAX_FRAGMENT_MESSAGE_BYTES / 2) + 1)
    assert.equal(asmBytes.push('oversize', 2, 0, twoMb, 1000), null)
    assert.equal(asmBytes.push('oversize', 2, 1, twoMb, 1001), null)
    assert.equal(asmBytes.partialCount, 0)
  })

  // P8: Panel draft state machine (Stateful — B6, B10, B11, B15)
  test('P8: panel draft state machine preserves drafts across dispose/remount, clears on bot switch, never persists appSecret (B6, B10, B11, B15)', async () => {
    // B15: targetBot === 'MyBot' must NOT be treated as empty add draft!
    assert.equal(panelState.isAddDraftEmpty({ ...panelState.EMPTY_ADD_DRAFT, targetBot: 'MyBot' }), false)
    assert.equal(panelState.isAddDraftEmpty({ ...panelState.EMPTY_ADD_DRAFT }), true)

    const makeSnapBot = (id: string, name: string, hasPrimaryWebhook: boolean, hasSecondaryWebhook: boolean): BotProfileSnapshot => ({
      id,
      name,
      appId: `cli_${id}`,
      domain: FEISHU_OPEN_DOMAIN,
      targetBot: `${name}Target`,
      hasAppSecret: true,
      webhookConfigured: hasPrimaryWebhook || hasSecondaryWebhook,
      webhookUrlPreview: hasPrimaryWebhook ? 'https://hooks.local/…' : '',
      routes: [
        { name: `${name}Target`, webhookConfigured: hasPrimaryWebhook, webhookUrlPreview: hasPrimaryWebhook ? 'https://hooks.local/…' : '', isDefault: true },
        ...(hasSecondaryWebhook
          ? [{ name: 'SecondaryBot', webhookConfigured: true, webhookUrlPreview: 'https://hooks.local/…', isDefault: false }]
          : [])
      ],
      allowedChatIds: [],
      allowGroupPrefixWithoutMention: false,
      groupReplyMode: 'in-place',
      autoConnect: true,
      connection: { state: 'connected', since: 1000, botInfoStatus: 'ok', botInfoRetryCount: 0 },
      ownerStatus: 'paired',
      ownerPairing: { ownerOpenId: 'ou_1…2' },
      stats: { totalRequests: 0, inFlight: 0, completed: 0, failedOrTimeout: 0, notifications: 0 },
      createdAt: 1000,
      updatedAt: 1000
    })

    const orcaTesting = IS_BUN ? null : await import('orca/testing')

    const flushMicrotasks = async (): Promise<void> => {
      for (let i = 0; i < 32; i++) {
        await Promise.resolve()
      }
    }

    interface P8Model {
      selectedBotId: string
      editingBotId: string | null
      editName: string
      editClearRoutes: boolean
      addTargetBot: string
      ownerNameDraft: string
      copyOwnerSource: string
      secretsEntered: string[]
    }

    interface P8Real {
      storage: MemoryStorage
      draftStore: PanelDraftStore
      snap: BridgeSnapshot
      disposables: Array<{ dispose(): void }>
      mountedPanel: { unmount(): Promise<void> } | null
      updateCalls: Array<Record<string, unknown>>
      mountPanel: () => Promise<void>
      disposePanel: () => Promise<void>
    }

    type P8Cmd = fc.AsyncCommand<P8Model, P8Real>

    const selectBotCmd = (botId: string): P8Cmd => ({
      check: () => true,
      run: async (m) => {
        const changed = botId !== m.selectedBotId
        panelState.selectBot(botId)
        await flushMicrotasks()
        m.selectedBotId = botId
        m.editingBotId = null
        if (changed) {
          m.ownerNameDraft = ''
          m.copyOwnerSource = ''
          assert.equal(orcaRuntime.read(panelState.draftsAtom).ownerName, '')
          assert.equal(orcaRuntime.read(panelState.draftsAtom).copyOwnerSource, '')
        }
      },
      toString: () => `SelectBot(${botId})`
    })

    const enterEditCmd = (): P8Cmd => ({
      check: () => true,
      run: async (m, r) => {
        const bot = r.snap.bots.find((b) => b.id === m.selectedBotId)!
        panelState.enterEditMode(bot)
        m.editingBotId = bot.id
        m.editName = bot.name
        m.editClearRoutes = false
      },
      toString: () => 'EnterEdit'
    })

    const typeEditCmd = (name: string, secret: string, clearRoutes: boolean): P8Cmd => ({
      check: (m) => m.editingBotId !== null,
      run: async (m) => {
        panelState.updateEditDraft((prev) => ({
          ...prev,
          name,
          appSecret: secret,
          clearBotRoutes: clearRoutes
        }))
        m.editName = name
        m.editClearRoutes = clearRoutes
        if (secret) m.secretsEntered.push(secret)
      },
      toString: () => `TypeEdit(${name}, clear=${clearRoutes})`
    })

    const typeOwnerCmd = (ownerName: string, copySrc: string): P8Cmd => ({
      check: () => true,
      run: async (m) => {
        panelState.updateOwnerNameDraft(ownerName)
        panelState.setCopyOwnerSource(copySrc)
        m.ownerNameDraft = ownerName
        m.copyOwnerSource = copySrc
      },
      toString: () => `TypeOwner(${ownerName})`
    })

    const typeAddCmd = (targetBot: string, secret: string): P8Cmd => ({
      check: () => true,
      run: async (m) => {
        panelState.updateAddDraft((prev) => ({ ...prev, targetBot, appSecret: secret }))
        m.addTargetBot = targetBot
        if (secret) m.secretsEntered.push(secret)
      },
      toString: () => `TypeAdd(${targetBot})`
    })

    const submitEditCmd = (): P8Cmd => ({
      check: (m) => m.editingBotId !== null,
      run: async (m, r) => {
        const botId = m.editingBotId!
        const expectedClear = m.editClearRoutes
        const beforeLen = r.updateCalls.length
        await panelState.submitUpdateBot(botId)
        assert.equal(r.updateCalls.length, beforeLen + 1)
        const lastCall = r.updateCalls[r.updateCalls.length - 1]
        if (expectedClear) {
          assert.equal(lastCall.botRoutes, '')
        }
        const botSnap = r.snap.bots.find((b) => b.id === botId)!
        if (!botSnap.webhookUrlPreview && botSnap.webhookConfigured) {
          assert.equal(lastCall.reuseWebhookFromBot, botSnap.targetBot)
        }
        m.editingBotId = null
        m.editClearRoutes = false
      },
      toString: () => 'SubmitEdit'
    })

    const disposeRemountCmd = (): P8Cmd => ({
      check: () => true,
      run: async (m, r) => {
        await r.disposePanel()
        await flushMicrotasks()

        // I-1: Disk storage MUST NEVER contain any entered appSecret!
        const storageDump = JSON.stringify(Array.from(r.storage.data.entries()))
        for (const sec of m.secretsEntered) {
          assert.equal(storageDump.includes(sec), false)
        }

        // Remount fresh panel state and verify trailing edits were flushed (B10)!
        await r.mountPanel()
        const restoredDrafts = orcaRuntime.read(panelState.draftsAtom)
        if (m.addTargetBot.trim()) {
          assert.equal(restoredDrafts.add.targetBot, m.addTargetBot)
        }
        if (m.editingBotId) {
          assert.equal(restoredDrafts.edit.name, m.editName)
        }
      },
      toString: () => 'DisposeAndRemount'
    })

    const arbCmd = fc.oneof(
      fc.constantFrom('bot_1', 'bot_2').map(selectBotCmd),
      fc.constant(enterEditCmd()),
      fc.tuple(fc.stringMatching(/^[A-Za-z0-9]{1,10}$/), fc.constantFrom('', 'SECRET_VAL_999'), fc.boolean()).map(([n, s, c]) =>
        typeEditCmd(n, s, c)
      ),
      fc.tuple(fc.stringMatching(/^[A-Za-z]{1,8}$/), fc.constantFrom('', 'bot_1')).map(([o, c]) => typeOwnerCmd(o, c)),
      fc.tuple(fc.constantFrom('MyBot', 'CoderBot', 'Issue 管家'), fc.constantFrom('', 'ADD_SECRET_888')).map(([t, s]) =>
        typeAddCmd(t, s)
      ),
      fc.constant(submitEditCmd()),
      fc.constant(disposeRemountCmd())
    )

    await fc.assert(
      fc.asyncProperty(fc.commands([arbCmd], { maxCommands: 10 }), async (cmds) => {
        const storage = new MemoryStorage()
        const draftStore = new PanelDraftStore(storage)
        const bot1 = makeSnapBot('bot_1', 'Alpha', true, false)
        const bot2 = makeSnapBot('bot_2', 'Beta', false, true)
        const snap: BridgeSnapshot = {
          bots: [bot1, bot2],
          localOrcaBots: [],
          knownWebhookBots: {
            BetaTarget: { botName: 'BetaTarget', sourceLabel: 'Other', maskedUrl: 'https://hooks.local/…' }
          },
          settings: { ...DEFAULT_GLOBAL_SETTINGS },
          registration: { state: 'idle' },
          setup: { pluginDir: '/tmp', mcpBridgePath: '/tmp/mcp.ts', pluginDirSource: 'cwd' },
          recentRequests: [],
          stats: { totalRequests: 0, inFlight: 0, completed: 0, failedOrTimeout: 0, notifications: 0, connectedBots: 2, totalBots: 2, dedupedMessages: 0, bindingsCount: 0 }
        }
        const updateCalls: Array<Record<string, unknown>> = []

        const requestsHandler = {
          'bridge.getSnapshot': () => snap,
          'draft.get': () => draftStore.get(),
          'draft.save': async (input: PanelDraftState) => {
            await draftStore.save(input)
            return { ok: true as const }
          },
          'draft.clear': async (input?: { scope?: 'all' | 'add' | 'edit' | 'import' | 'owner' | 'route' }) => {
            await draftStore.clear(input?.scope)
            return { ok: true as const }
          },
          'bot.update': async (input: Record<string, unknown>) => {
            updateCalls.push(input)
            return snap
          }
        }

        bunPluginRequestImpl = async (name, input) => {
          const fn = (requestsHandler as Record<string, (arg: unknown) => unknown>)[name]
          return fn ? fn(input) : snap
        }

        const real: P8Real = {
          storage,
          draftStore,
          snap,
          disposables: [],
          mountedPanel: null,
          updateCalls,
          mountPanel: async () => {
            if (IS_BUN) {
              bunAtomValues.clear()
              real.disposables = []
              panelState.setupPanelState({ subscriptions: real.disposables } as unknown as Parameters<typeof panelState.setupPanelState>[0])
              await flushMicrotasks()
            } else {
              const host = orcaTesting!.mockHost({
                requests: requestsHandler as unknown as Record<string, unknown>
              })
              real.mountedPanel = await orcaTesting!.mount(
                { setup: (ctx) => panelState.setupPanelState(ctx), default: () => null },
                { host }
              )
              await flushMicrotasks()
            }
          },
          disposePanel: async () => {
            if (IS_BUN) {
              for (const d of real.disposables) d.dispose()
              real.disposables = []
            } else if (real.mountedPanel) {
              await real.mountedPanel.unmount()
              real.mountedPanel = null
            }
          }
        }

        await real.mountPanel()
        try {
          await fc.asyncModelRun(
            () => ({
              model: {
                selectedBotId: 'bot_1',
                editingBotId: null,
                editName: '',
                editClearRoutes: false,
                addTargetBot: '',
                ownerNameDraft: '',
                copyOwnerSource: '',
                secretsEntered: []
              },
              real
            }),
            cmds
          )
        } finally {
          await real.disposePanel()
        }
      }),
      { numRuns: STATEFUL_RUNS }
    )
  })

  // P9: Card 28 KiB ceiling & Markdown fence integrity (CE-8)
  test('P9: cards always fit <= 28 KiB, keep balanced ``` fences, and preserve content with heavy JSON escapes (CE-8)', () => {
    const countFences = (s: string): number => (s.match(/```/g) ?? []).length

    // CE-8a explicit check: 12,000 control characters must NOT wipe body to "…"
    const ctrlCard = buildStageCard({
      stage: 'completed',
      botName: 'Bot',
      requestId: 'req_ctrl',
      promptPreview: 'test',
      finalAnswer: '\u0001'.repeat(12_000)
    })
    assert.ok(jsonByteLength(ctrlCard) <= MAX_CARD_BYTES)
    const ctrlElements = (ctrlCard.body as { elements: Array<{ tag: string; content?: string }> }).elements
    const ctrlMain = ctrlElements.find((e) => e.tag === 'markdown' && e.content?.includes('\u0001'))?.content ?? ''
    assert.ok(ctrlMain.length > 1000)

    // CE-8c explicit check: huge metadata never breaks 28 KiB
    const hugeMetaCard = buildStageCard({
      stage: 'completed',
      botName: 'B'.repeat(5000),
      requestId: 'req_' + 'x'.repeat(35_000),
      promptPreview: 'p',
      finalAnswer: 'ok',
      note: 'n'.repeat(5000) + '```',
      source: { chatId: 'oc_' + 'z'.repeat(35_000), domain: FEISHU_OPEN_DOMAIN }
    })
    assert.ok(jsonByteLength(hugeMetaCard) <= MAX_CARD_BYTES)

    const arbSegment = fc.oneof(
      fc.constant('```ts\nconst x = 1;\n'),
      fc.constant('\n```\n'),
      fc.constant('\u0001\u0002\u0003\\"\t\n'),
      fc.constant('中文卡片内容测试🚀🎉'),
      fc.string({ minLength: 1, maxLength: 80 })
    )
    const arbHugeText = fc
      .tuple(fc.array(arbSegment, { minLength: 1, maxLength: 8 }), fc.integer({ min: 1, max: 120 }))
      .map(([segs, repeat]) => segs.join('').repeat(repeat))

    fc.assert(
      fc.property(
        arbHugeText,
        fc.string({ maxLength: 500 }),
        fc.string({ maxLength: 500 }),
        fc.boolean(),
        (answer, reqId, chatId, withSource) => {
          const card = buildStageCard({
            stage: 'completed',
            botName: 'P9Bot',
            requestId: reqId || 'req_p9',
            promptPreview: 'preview',
            finalAnswer: answer,
            note: '```unclosed note',
            source: withSource ? { chatId: chatId || 'oc_grp', domain: FEISHU_OPEN_DOMAIN } : undefined
          })
          assert.ok(jsonByteLength(card) <= MAX_CARD_BYTES)
          const elements = (card.body as { elements: Array<{ tag: string; content?: string }> }).elements
          for (const el of elements) {
            if (el.tag === 'markdown' && typeof el.content === 'string') {
              assert.equal(countFences(el.content) % 2, 0)
            }
          }

          const notify = buildNotifyCard({
            botName: 'P9Bot',
            notifyId: reqId || 'ntf_p9',
            text: answer,
            source: withSource ? { chatId: chatId || 'oc_grp', domain: LARK_OPEN_DOMAIN } : undefined
          })
          assert.ok(jsonByteLength(notify) <= MAX_CARD_BYTES)

          const notice = buildNoticeCard(answer, { chatId: chatId || 'oc_grp', domain: FEISHU_OPEN_DOMAIN })
          assert.ok(jsonByteLength(notice) <= MAX_CARD_BYTES)

          const cut = truncateUtf8(answer.slice(0, 500), 64)
          assert.ok(Buffer.from(cut, 'utf8').length <= 64)
        }
      ),
      { numRuns: PURE_RUNS }
    )
  })

  // P10: Request lifecycle state machine & permission monotonicity (Stateful — CE-1, CE-2, CE-4, CE-5, CE-6, CE-9)
  test('P10: request lifecycle invariants: owner-dm zero-leak, post-revoke block, live dispatch survival, timer liveness, CE-6 & CE-9', async () => {
    interface P10Model {
      ownerPaired: boolean
      groupAllowed: boolean
      groupReplyMode: 'in-place' | 'owner-dm'
      offline: boolean
      activeReqIds: string[]
      groupConvKeys: string[]
      dmConvKeys: string[]
    }

    interface P10Real {
      clock: number
      store: BridgeStore
      secrets: MemorySecrets
      manager: BotManager
      client: MockFeishuClient
      botId: string
      dispatchMode: 'ok' | 'fail_after_progress' | 'fail_immediate'
      dispatchedPayloads: BotDispatchPayload[]
    }

    type P10Cmd = fc.AsyncCommand<P10Model, P10Real>

    const assertZeroGroupTrace = (r: P10Real, beforeReplies: number, beforeSentToGroup: number): void => {
      assert.equal(r.client.replies.length, beforeReplies)
      const afterSentToGroup = r.client.sentCards.filter((s) => s.target.receiveId === 'oc_grp_p10').length
      assert.equal(afterSentToGroup, beforeSentToGroup)
    }

    const incomingCmd = (
      chatType: 'p2p' | 'group',
      dispatchMode: 'ok' | 'fail_after_progress' | 'fail_immediate'
    ): P10Cmd => ({
      check: (m) => m.ownerPaired,
      run: async (m, r) => {
        if (chatType === 'group' && !m.groupAllowed) return
        r.dispatchMode = dispatchMode
        const beforeReplies = r.client.replies.length
        const beforeSentToGroup = r.client.sentCards.filter((s) => s.target.receiveId === 'oc_grp_p10').length
        const beforePayloadCount = r.dispatchedPayloads.length

        const res = await r.manager.handleIncomingMessage(
          r.botId,
          makeIncomingMsg({
            chatId: chatType === 'p2p' ? 'oc_dm_p10' : 'oc_grp_p10',
            chatType,
            senderOpenId: 'ou_owner_p10',
            senderUnionId: 'on_owner_p10',
            text: chatType === 'group' ? '@_user_1 run job' : 'run job',
            mentions: chatType === 'group' ? [{ key: '@_user_1', openId: 'ou_bot_cli_p10', name: 'P10Bot' }] : []
          })
        )

        if (chatType === 'group' && m.groupReplyMode === 'owner-dm') {
          assertZeroGroupTrace(r, beforeReplies, beforeSentToGroup)
        }

        if (res.requestId) {
          const rec = r.store.getRequest(res.requestId)
          if (dispatchMode === 'fail_after_progress') {
            assert.equal(res.reason, 'dispatched')
            assert.equal(rec?.status, 'dispatched')
            assert.equal(r.manager.hasActiveTimer(res.requestId), true)
            m.activeReqIds.push(res.requestId)
          } else if (dispatchMode === 'ok') {
            assert.equal(res.reason, 'dispatched')
            assert.equal(r.manager.hasActiveTimer(res.requestId), true)
            m.activeReqIds.push(res.requestId)
          }
        }

        if (r.dispatchedPayloads.length > beforePayloadCount) {
          const convKey = r.dispatchedPayloads[r.dispatchedPayloads.length - 1].conversation_key
          if (chatType === 'group') m.groupConvKeys.push(convKey)
          else m.dmConvKeys.push(convKey)
        }
      },
      toString: () => `Incoming(${chatType}, ${dispatchMode})`
    })

    const completeOrFailCmd = (idx: number, isComplete: boolean): P10Cmd => ({
      check: (m) => m.activeReqIds.length > 0,
      run: async (m, r) => {
        const reqId = m.activeReqIds[idx % m.activeReqIds.length]
        const beforeReplies = r.client.replies.length
        const beforePatches = r.client.patches.length
        const beforeSent = r.client.sentCards.length
        const beforeSentToGroup = r.client.sentCards.filter((s) => s.target.receiveId === 'oc_grp_p10').length

        const recBefore = r.store.getRequest(reqId)
        const outcome = isComplete
          ? await r.manager.handleBotComplete({ requestId: reqId, answer: 'Final answer' })
          : await r.manager.handleBotFail({ requestId: reqId, error: 'Task error' })

        if (recBefore?.chatType === 'group' && m.groupReplyMode === 'owner-dm') {
          assertZeroGroupTrace(r, beforeReplies, beforeSentToGroup)
        }

        const unauthorized = !m.ownerPaired || (recBefore?.chatType === 'group' && !m.groupAllowed)
        if (unauthorized && recBefore && !recBefore.outcome) {
          assert.equal(outcome.ok, false)
          assert.equal(outcome.code, 'forbidden')
          assert.equal(r.client.replies.length, beforeReplies)
          assert.equal(r.client.patches.length, beforePatches)
          assert.equal(r.client.sentCards.length, beforeSent)
        }
      },
      toString: () => `${isComplete ? 'Complete' : 'Fail'}(${idx})`
    })

    const notifyCmd = (useGroup: boolean): P10Cmd => ({
      check: (m) => (useGroup ? m.groupConvKeys.length > 0 : m.dmConvKeys.length > 0),
      run: async (m, r) => {
        const list = useGroup ? m.groupConvKeys : m.dmConvKeys
        const convKey = list[list.length - 1]
        const beforeReplies = r.client.replies.length
        const beforeSentToGroup = r.client.sentCards.filter((s) => s.target.receiveId === 'oc_grp_p10').length
        const beforeSentToDm = r.client.sentCards.filter((s) => s.target.receiveId === 'oc_dm_p10').length

        const res = await r.manager.handleBotNotify({ conversationKey: convKey, text: 'Secret async update' })
        if (!m.ownerPaired || (useGroup && !m.groupAllowed)) {
          assert.equal(res.ok, false)
          assert.equal(res.code, 'forbidden')
          assertZeroGroupTrace(r, beforeReplies, beforeSentToGroup)
        } else if (useGroup && m.groupReplyMode === 'owner-dm') {
          assertZeroGroupTrace(r, beforeReplies, beforeSentToGroup)
          if (!m.offline) {
            assert.equal(res.ok, true)
            const afterSentToDm = r.client.sentCards.filter((s) => s.target.receiveId === 'oc_dm_p10').length
            assert.equal(afterSentToDm, beforeSentToDm + 1)
            const lastCard = r.client.sentCards[r.client.sentCards.length - 1].card
            assert.ok(JSON.stringify(lastCard).includes('回到来源群聊'))
          }
        }
      },
      toString: () => `Notify(group=${useGroup})`
    })

    const revokeOrRemoveCmd = (revokeOwner: boolean): P10Cmd => ({
      check: () => true,
      run: async (m, r) => {
        if (revokeOwner) {
          await r.manager.revokeOwnerPairing(r.botId)
          m.ownerPaired = false
        } else {
          await r.manager.updateBot({ botId: r.botId, allowedChatIds: '' })
          m.groupAllowed = false
        }
        const beforeReplies = r.client.replies.length
        const beforePatches = r.client.patches.length
        const beforeSent = r.client.sentCards.length
        await r.manager.flushPendingDeliveries(r.botId)
        if (!m.ownerPaired) {
          assert.equal(r.client.replies.length, beforeReplies)
          assert.equal(r.client.patches.length, beforePatches)
          assert.equal(r.client.sentCards.length, beforeSent)
        }
      },
      toString: () => (revokeOwner ? 'RevokeOwner' : 'RemoveGroup')
    })

    const toggleModeCmd = (mode: 'in-place' | 'owner-dm'): P10Cmd => ({
      check: (m) => m.groupReplyMode !== mode,
      run: async (m, r) => {
        await r.manager.updateBot({ botId: r.botId, groupReplyMode: mode })
        m.groupReplyMode = mode
      },
      toString: () => `SetMode(${mode})`
    })

    const arbCmd = fc.oneof(
      fc.tuple(
        fc.constantFrom<'p2p' | 'group'>('p2p', 'group'),
        fc.constantFrom<'ok' | 'fail_after_progress' | 'fail_immediate'>('ok', 'fail_after_progress', 'fail_immediate')
      ).map(([ct, dm]) => incomingCmd(ct, dm)),
      fc.tuple(fc.nat(4), fc.boolean()).map(([i, c]) => completeOrFailCmd(i, c)),
      fc.boolean().map(notifyCmd),
      fc.boolean().map(revokeOrRemoveCmd),
      fc.constantFrom<'in-place' | 'owner-dm'>('in-place', 'owner-dm').map(toggleModeCmd)
    )

    await fc.assert(
      fc.asyncProperty(fc.commands([arbCmd], { maxCommands: 10 }), async (cmds) => {
        const storage = new MemoryStorage()
        const secrets = new MemorySecrets()
        const store = new BridgeStore(storage)
        const client = new MockFeishuClient('ou_bot_cli_p10')
        const real: P10Real = {
          clock: 2_000_000,
          store,
          secrets,
          client,
          botId: '',
          dispatchMode: 'ok',
          dispatchedPayloads: [],
          manager: null as unknown as BotManager
        }
        real.manager = new BotManager({
          store,
          secrets,
          dispatcher: {
            dispatch: async (payload): Promise<BotDispatchResult> => {
              real.dispatchedPayloads.push(payload)
              if (real.dispatchMode === 'fail_after_progress') {
                await real.manager.handleBotProgress({ requestId: payload.request_id, text: 'Already working' })
                return { accepted: false, error: 'read timeout' }
              }
              if (real.dispatchMode === 'fail_immediate') {
                return { accepted: false, error: 'connect refused' }
              }
              return { accepted: true, statusCode: 200 }
            }
          },
          getSettings: () => ({ callbackPort: 0, requestTimeoutSec: 30, autoConnect: true, enableUsageAttribution: true }),
          clientFactory: () => client,
          now: () => real.clock
        })
        const bot = await real.manager.createBot({
          name: 'P10Bot',
          appId: 'cli_p10',
          appSecret: 'sec_p10',
          targetBot: 'P10Target',
          webhookUrl: 'https://hooks.local/p10',
          allowedChatIds: 'oc_grp_p10',
          groupReplyMode: 'owner-dm'
        })
        real.botId = bot.id
        const { code } = await real.manager.createPairingCode(bot.id)
        await real.manager.handleIncomingMessage(
          bot.id,
          makeIncomingMsg({ chatId: 'oc_dm_p10', senderOpenId: 'ou_owner_p10', senderUnionId: 'on_owner_p10', text: `/pair ${code}` })
        )

        try {
          await fc.asyncModelRun(
            () => ({
              model: {
                ownerPaired: true,
                groupAllowed: true,
                groupReplyMode: 'owner-dm' as const,
                offline: false,
                activeReqIds: [] as string[],
                groupConvKeys: [] as string[],
                dmConvKeys: [] as string[]
              },
              real
            }),
            cmds
          )
        } finally {
          await real.manager.dispose()
        }
      }),
      { numRuns: STATEFUL_RUNS }
    )

    // CE-4: Webhook client read timeout MUST NOT retry (attempts === 1)
    let timeoutAttempts = 0
    const dispatcher = new OrcaWebhookDispatcher({
      timeoutMs: 20,
      retryDelaysMs: [0, 1, 1],
      sleepImpl: async () => undefined,
      fetchImpl: (async (_url, init) => {
        timeoutAttempts++
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        })
      }) as typeof fetch
    })
    const timeoutRes = await dispatcher.dispatch(
      {
        request_id: 'req_to',
        conversation_key: 'conv_to',
        chat_type: 'p2p',
        message_id: 'om_to',
        sender_name: 'Owner',
        target_bot: 'Bot',
        text: 'hi',
        received_at: new Date().toISOString()
      },
      { webhookUrl: 'https://hooks.local/slow' }
    )
    assert.equal(timeoutRes.accepted, false)
    assert.equal(timeoutAttempts, 1)

    // CE-9: Concurrent deleteBot while connectBot awaits secrets.get MUST NOT leave a zombie runtime
    let releaseGet!: () => void
    const getPaused = new Promise<void>((r) => { releaseGet = r })
    let enteredGet!: () => void
    const waitEntered = new Promise<void>((r) => { enteredGet = r })
    const ce9Secrets = new MemorySecrets()
    const ce9Store = new BridgeStore(new MemoryStorage())
    const ce9Mgr = new BotManager({
      store: ce9Store,
      secrets: ce9Secrets,
      dispatcher: { dispatch: async () => ({ accepted: true }) },
      getSettings: () => ({ ...DEFAULT_GLOBAL_SETTINGS, autoConnect: false }),
      clientFactory: () => new MockFeishuClient()
    })
    const ce9Bot = await ce9Mgr.createBot({
      name: 'ZombieTest',
      appId: 'cli_z',
      appSecret: 'sec_z',
      targetBot: 'ZBot',
      autoConnect: false
    })
    ce9Secrets.onGet = async () => {
      enteredGet()
      await getPaused
    }
    const connectPromise = ce9Mgr.connectBot(ce9Bot.id)
    await waitEntered
    const deletePromise = ce9Mgr.deleteBot(ce9Bot.id)
    releaseGet()
    await Promise.all([connectPromise, deletePromise])
    assert.equal(ce9Store.getBot(ce9Bot.id), undefined)
    assert.equal(ce9Mgr.hasRuntime(ce9Bot.id), false)
    await ce9Mgr.dispose()

    // CE-9: Concurrent updateBot({ deferConnect: true }) while connectBot awaits secrets.get MUST NOT connect stale client
    let releaseGet2!: () => void
    const getPaused2 = new Promise<void>((r) => { releaseGet2 = r })
    let enteredGet2!: () => void
    const waitEntered2 = new Promise<void>((r) => { enteredGet2 = r })
    const ce9UpdSecrets = new MemorySecrets()
    const ce9UpdStore = new BridgeStore(new MemoryStorage())
    const ce9UpdMgr = new BotManager({
      store: ce9UpdStore,
      secrets: ce9UpdSecrets,
      dispatcher: { dispatch: async () => ({ accepted: true }) },
      getSettings: () => ({ ...DEFAULT_GLOBAL_SETTINGS, autoConnect: false }),
      clientFactory: () => new MockFeishuClient()
    })
    const ce9UpdBot = await ce9UpdMgr.createBot({
      name: 'UpdateRace',
      appId: 'cli_u1',
      appSecret: 'sec_u1',
      targetBot: 'UBot',
      autoConnect: false
    })
    ce9UpdSecrets.onGet = async () => {
      enteredGet2()
      await getPaused2
    }
    const updConnectP = ce9UpdMgr.connectBot(ce9UpdBot.id)
    await waitEntered2
    const updP = ce9UpdMgr.updateBot(
      { botId: ce9UpdBot.id, appId: 'cli_u2', appSecret: 'sec_u2' },
      { deferConnect: true }
    )
    releaseGet2()
    await Promise.all([updConnectP, updP])
    assert.equal(ce9UpdStore.getBot(ce9UpdBot.id)?.appId, 'cli_u2')
    assert.equal(ce9UpdMgr.hasRuntime(ce9UpdBot.id), false)
    await ce9UpdMgr.dispose()

    // CE-6: Offline timeout (status !== 'posted', has progressMessageId) -> late complete before flush patches original card!
    let ce6Clock = 9_000_000
    let ce6NetworkDown = false
    const ce6Client = new MockFeishuClient('ou_bot_cli_ce6')
    const origPatch = ce6Client.patchCard.bind(ce6Client)
    const origReply = ce6Client.replyCard.bind(ce6Client)
    ce6Client.patchCard = async (id, card) => {
      if (ce6NetworkDown) throw new Error('network down')
      return origPatch(id, card)
    }
    ce6Client.replyCard = async (params) => {
      if (ce6NetworkDown) throw new Error('network down')
      return origReply(params)
    }
    const ce6Store = new BridgeStore(new MemoryStorage())
    const ce6Mgr = new BotManager({
      store: ce6Store,
      secrets: new MemorySecrets(),
      dispatcher: { dispatch: async () => ({ accepted: true, statusCode: 200 }) },
      getSettings: () => ({ callbackPort: 0, requestTimeoutSec: 20, autoConnect: true, enableUsageAttribution: true }),
      clientFactory: () => ce6Client,
      now: () => ce6Clock
    })
    const ce6Bot = await ce6Mgr.createBot({
      name: 'CE6Bot',
      appId: 'cli_ce6',
      appSecret: 'sec_ce6',
      targetBot: 'CE6Target',
      webhookUrl: 'https://hooks.local/ce6'
    })
    const { code: ce6Code } = await ce6Mgr.createPairingCode(ce6Bot.id)
    await ce6Mgr.handleIncomingMessage(ce6Bot.id, makeIncomingMsg({ chatId: 'oc_dm_ce6', text: `/pair ${ce6Code}` }))
    const ce6Req = await ce6Mgr.handleIncomingMessage(ce6Bot.id, makeIncomingMsg({ chatId: 'oc_dm_ce6', text: 'slow job' }))
    assert.ok(ce6Req.requestId)
    ce6NetworkDown = true
    ce6Clock += 25_000
    await ce6Mgr.sweepTimeouts()
    assert.equal(ce6Store.getRequest(ce6Req.requestId)?.status, 'timeout')
    ce6NetworkDown = false
    const repliesBeforeLate = ce6Client.replies.length
    const patchesBeforeLate = ce6Client.patches.length
    const lateRes = await ce6Mgr.handleBotComplete({ requestId: ce6Req.requestId, answer: 'Recovered cleanly' })
    assert.equal(lateRes.ok, true)
    assert.equal(ce6Client.patches.length, patchesBeforeLate + 1)
    assert.equal(ce6Client.replies.length, repliesBeforeLate)
    await ce6Mgr.dispose()
  })

  // P11: Pairing & re-binding identity isolation (CE-7)
  test('P11: re-binding to a different ownerOpenId never inherits old ownerUnionId or ownerName (CE-7)', () => {
    fc.assert(
      fc.property(
        arbIdentifier('ou_old_'),
        arbIdentifier('on_old_'),
        fc.stringMatching(/^[A-Za-z0-9\u4e00-\u9fa5]{1,20}$/),
        arbIdentifier('ou_new_'),
        fc.option(arbIdentifier('on_new_'), { nil: undefined }),
        (oldOpenId, oldUnionId, oldName, newOpenId, newUnionId) => {
          fc.pre(oldOpenId !== newOpenId)
          const now = 5_000_000
          const pendingCode = generatePairingCode(now)
          const oldState: OwnerPairingState = {
            ownerOpenId: oldOpenId,
            ownerDmChatId: 'oc_dm_old',
            ownerUnionId: oldUnionId,
            ownerName: oldName,
            pairedAt: now - 10_000,
            pendingCode
          }
          const decision = evaluateIncomingMessage(
            makeIncomingMsg({
              chatType: 'p2p',
              chatId: 'oc_dm_new',
              senderOpenId: newOpenId,
              senderUnionId: newUnionId,
              text: `/pair ${pendingCode.code}`
            }),
            {
              ownerState: oldState,
              allowedChatIds: [],
              defaultRoute: { name: 'MyBot', webhookUrl: 'https://hooks.local/1', isDefault: true },
              routes: [{ name: 'MyBot', webhookUrl: 'https://hooks.local/1', isDefault: true }],
              appId: 'cli_p11',
              now: now + 1000
            }
          )
          assert.equal(decision.action, 'pair_success')
          if (decision.action === 'pair_success') {
            assert.equal(decision.nextOwnerState.ownerOpenId, newOpenId)
            assert.equal(decision.nextOwnerState.ownerDmChatId, 'oc_dm_new')
            assert.equal(decision.nextOwnerState.ownerUnionId, newUnionId)
            assert.equal(decision.nextOwnerState.ownerName, undefined)
          }
        }
      ),
      { numRuns: PURE_RUNS }
    )
  })

  // P12: Phase 3 protocol invariants (compact budgets, lazy context I-6, zero-token command auth, backup roundtrip)
  test('P12: Phase 3 compact budgets, lazy context threshold + I-6 fence safety, and local command auth boundary', () => {
    assert.ok(JSON.stringify(COMPACT_MCP_TOOLS).length <= 360)
    assert.ok(AUTOMATION_PROMPT.length <= 180)

    // 1. Lazy context threshold & I-6 neutralization across arbitrary adversarial strings.
    fc.assert(
      fc.property(
        fc.array(
          fc.constantFrom('a', '中', '🚀', '<<<', '>>>', '[Owner request]', '[  OWNER   REQUEST ]', '\n', '正文内容'),
          { minLength: 1, maxLength: 120 }
        ).map((parts) => parts.join('')),
        fc.boolean(),
        arbIdentifier('req_'),
        (rawRef, isBareMergeForward, requestId) => {
          const quoted = `[Quoted message]\nUser 1: ${rawRef}`
          const prepared = preparePromptWithContext({
            promptText: '请分析',
            ctx: { quoted, messageCount: 1 },
            isBareMergeForward,
            requestId
          })
          const refRunes = runeLength(quoted.replace(/\r\n|[\r\u0085\u000b\u000c\u2028\u2029]/g, '\n'))
          if (isBareMergeForward || refRunes <= LAZY_CONTEXT_THRESHOLD_RUNES) {
            assert.equal(prepared.inlined, true)
            assert.equal(prepared.lazyContext, undefined)
            assert.ok(prepared.prompt.startsWith(UNTRUSTED_CONTEXT_OPEN))
          } else {
            assert.equal(prepared.inlined, false)
            assert.ok(prepared.prompt.includes(`[RefContext:`))
            assert.ok(prepared.prompt.includes(`feishu(op="ctx", id="${requestId}")`))
            assert.ok(prepared.lazyContext?.startsWith(UNTRUSTED_CONTEXT_OPEN))
            assert.ok(prepared.lazyContext?.endsWith(UNTRUSTED_CONTEXT_CLOSE))
            const inner = prepared.lazyContext!.slice(
              UNTRUSTED_CONTEXT_OPEN.length,
              prepared.lazyContext!.length - UNTRUSTED_CONTEXT_CLOSE.length
            )
            assert.ok(!inner.includes('<<<'))
            assert.ok(!inner.includes('>>>'))
            assert.ok(!/\[\s*owner\s+request\s*\]/i.test(inner))
          }
        }
      ),
      { numRuns: PURE_RUNS }
    )

    // 2. Unauthorized senders (unpaired, wrong DM user, non-whitelisted group, group stranger) NEVER trigger local_command!
    fc.assert(
      fc.property(
        fc.constantFrom('/status', '/bots', '/cancel', '/help', '/STATUS', '  /Help  '),
        fc.constantFrom<'p2p' | 'group'>('p2p', 'group'),
        fc.boolean(),
        (cmdText, chatType, paired) => {
          const decision = evaluateIncomingMessage(
            makeIncomingMsg({
              chatType,
              chatId: chatType === 'p2p' ? 'oc_dm_stranger' : 'oc_grp_allowed',
              senderOpenId: 'ou_unauthorized_user',
              text: chatType === 'group' ? `@_user_1 ${cmdText}` : cmdText,
              mentions: chatType === 'group' ? [{ key: '@_user_1', openId: 'ou_bot_1', name: 'Bot' }] : []
            }),
            {
              ownerState: paired ? { ownerOpenId: 'ou_real_owner', ownerDmChatId: 'oc_dm_owner' } : {},
              allowedChatIds: ['oc_grp_allowed'],
              defaultRoute: { name: 'MainBot', webhookUrl: 'https://hooks.local/1', isDefault: true },
              routes: [{ name: 'MainBot', webhookUrl: 'https://hooks.local/1', isDefault: true }],
              botOpenId: 'ou_bot_1',
              allowGroupPrefixWithoutMention: true,
              appId: 'cli_p12',
              now: 1000
            }
          )
          assert.notEqual(decision.action, 'local_command')
          assert.notEqual(decision.action, 'dispatch')
        }
      ),
      { numRuns: PURE_RUNS }
    )
  })

  test('P13: token budget — cache-friendly payload order, lazy relay handoff bound, and conservative fast-route text gate', () => {
    const STATIC_KEYS = new Set(['target_bot', 'chat_type', 'sender_name', 'thread_id', 'conversation_key'])
    fc.assert(
      fc.property(
        fc.record({
          target_bot: fc.string(), chat_type: fc.constantFrom<'p2p' | 'group'>('p2p', 'group'), sender_name: fc.string(),
          thread_id: fc.option(fc.string(), { nil: undefined }), message_id: fc.string(), received_at: fc.string(),
          conversation_key: fc.string(), request_id: fc.string(), text: fc.string()
        }),
        fc.boolean(),
        (base, withRelay) => {
          const payload: BotDispatchPayload = withRelay
            ? { ...base, relay: { enabled: true, can_relay: true, relay_depth: 0, max_rounds: 3, root_request_id: 'r', relay_chain: [], available_peers: [] } }
            : base
          const ordered = buildCacheFriendlyPayload(payload)
          const keys = Object.keys(ordered)
          const lastStatic = Math.max(...keys.map((k, i) => (STATIC_KEYS.has(k) ? i : -1)))
          const firstDynamic = keys.findIndex((k) => !STATIC_KEYS.has(k))
          assert.ok(lastStatic < firstDynamic)
          assert.deepEqual(keys.slice(-4), ['message_id', 'received_at', 'request_id', 'text'])
          for (const k of keys) assert.deepEqual(ordered[k as keyof BotDispatchPayload], payload[k as keyof BotDispatchPayload])
        }
      ),
      { numRuns: PURE_RUNS }
    )

    fc.assert(
      fc.property(fc.string({ maxLength: 6000 }), fc.string({ maxLength: 3000 }), fc.string({ maxLength: 3000 }), (answer, root, task) => {
        const prompt = buildRelayHandoffPrompt({ rootPrompt: root, fromBotName: 'Coder', previousAnswer: answer, previousRequestId: 'req_prev', handoffTask: task })
        // Old ceiling was 500 + 3000 + 1500 runes of payload; new ceiling is >= 75% lower.
        assert.ok(runeLength(prompt) <= 1250, `prompt ${runeLength(prompt)} runes`)
        const long = runeLength(answer.trim()) > PREV_ANSWER_INLINE_MAX_RUNES
        assert.equal(prompt.includes('feishu(op="ctx", id="req_prev")'), long)
      }),
      { numRuns: PURE_RUNS }
    )

    // Fast-route gate is allowlist-first: a greeting glued to ANY task text, or any non-DM / quoted / @-mention /
    // non-text message, never leaves the main route.
    const dm = { chatType: 'p2p' as const, messageType: 'text', mentions: [] }
    fc.assert(
      fc.property(
        fc.constantFrom('', '你好，', '谢谢！', '好的 ', 'ok '),
        fc.constantFrom('帮我合并 PR #101', '跑下测试', '跑一下测试', '看下日历', '部署一下', 'merge it', '```ts', 'https://a.b', '/status'),
        fc.string({ maxLength: 20 }),
        (greet, task, tail) => {
          assert.equal(isLightweightTextMessage(dm, `${greet}${task}${tail}`), false)
        }
      ),
      { numRuns: PURE_RUNS }
    )
    fc.assert(
      fc.property(fc.constantFrom('你好', '谢谢！', '收到', '在吗？', 'ok'), (light) => {
        assert.equal(isLightweightTextMessage(dm, light), true)
        assert.equal(isLightweightTextMessage({ ...dm, chatType: 'group' }, light), false)
        assert.equal(isLightweightTextMessage({ ...dm, mentions: [{ key: '@_user_2', openId: 'ou_other', name: 'Other' }] }, light), false)
        assert.equal(isLightweightTextMessage({ ...dm, parentId: 'om_parent' }, light), false)
        assert.equal(isLightweightTextMessage({ ...dm, messageType: 'post' }, light), false)
      }),
      { numRuns: PURE_RUNS }
    )
  })

  test('queryRequestsPage ignores stale out-of-order responses when keyword filter changes rapidly', async () => {
    if (!IS_BUN) return
    const prevImpl = bunPluginRequestImpl
    const resolvers = new Map<string, (val: unknown) => void>()
    bunPluginRequestImpl = (name: string, input?: unknown) => {
      if (name === 'requests.query') {
        const kw = (input as { keyword?: string } | undefined)?.keyword ?? ''
        return new Promise((resolve) => {
          resolvers.set(kw, resolve)
        })
      }
      return Promise.resolve(null)
    }
    try {
      orcaRuntime.set(panelState.requestFilterAtom, { ...panelState.DEFAULT_REQUEST_FILTER, keyword: 'slow-old' })
      const pOld = panelState.queryRequestsPage({ append: false })

      orcaRuntime.set(panelState.requestFilterAtom, { ...panelState.DEFAULT_REQUEST_FILTER, keyword: 'fast-new' })
      const pNew = panelState.queryRequestsPage({ append: false })

      const makePage = (id: string) => ({
        items: [{ requestId: id }],
        total: 1,
        hasMore: false,
        summary: {
          requestCount: 1,
          totalTokens: 100,
          primaryTokens: 100,
          downstreamTokens: 0,
          costUsd: 0.01,
          hasUnpricedModels: false
        }
      })

      // Newer query resolves FIRST
      resolvers.get('fast-new')!(makePage('req_new'))
      await pNew
      assert.equal(orcaRuntime.read(panelState.requestQueryResultAtom)?.items[0]?.requestId, 'req_new')
      assert.equal(orcaRuntime.read(panelState.requestQueryLoadingAtom), false)

      // Stale older query resolves LATER -> MUST NOT overwrite newer result!
      resolvers.get('slow-old')!(makePage('req_old'))
      await pOld
      assert.equal(orcaRuntime.read(panelState.requestQueryResultAtom)?.items[0]?.requestId, 'req_new')
    } finally {
      bunPluginRequestImpl = prevImpl
    }
  })
})
