import type { JsonValue } from 'orca/host'
import { assert, describe, test } from 'orca/testing'
import type {
  FeishuBotInfo,
  FeishuClient,
  FeishuIncomingMessage,
  FeishuMessageHandler,
  FeishuStatusHandler
} from '../feishu/types'
import { DEFAULT_GLOBAL_SETTINGS, type BotConnectionSnapshot } from '../types'
import { BotManager, type SecretStore } from './bot-manager'
import { PAIRING_MAX_ATTEMPTS, PAIRING_TTL_MS } from './guard'
import { buildAutomationCommand, buildMcpToolCommand, resolvePluginDir } from './setup-guide'
import { BoundedCollection, BridgeStore, STORAGE_KEYS, STORAGE_VALUE_BYTES, type KeyValueStorage } from './store'
import { OrcaWebhookDispatcher, type BotDispatchPayload } from './webhook'

class MemoryStorage implements KeyValueStorage {
  readonly data = new Map<string, JsonValue>()
  async get(key: string): Promise<JsonValue | null> {
    return this.data.has(key) ? structuredClone(this.data.get(key)!) : null
  }
  async set(key: string, value: JsonValue): Promise<void> {
    const bytes = new TextEncoder().encode(JSON.stringify(value)).length
    if (bytes > 262_144) throw new Error('Orca storage value too large')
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
  async get(key: string): Promise<string | null> {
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
  replies: Array<{ kind: 'card' | 'text'; messageId: string; replyInThread: boolean; text?: string; card?: Record<string, unknown> }> = []
  patches: Array<{ messageId: string; card: Record<string, unknown> }> = []
  sentCards: Array<{ target: { receiveIdType: string; receiveId: string }; card: Record<string, unknown> }> = []
  reactionsAdded: Array<{ messageId: string; emoji: string }> = []
  reactionsDeleted: Array<{ messageId: string; reactionId: string }> = []
  lazyBotOpenId?: string
  refreshCalls = 0
  private msgSeq = 1

  constructor(botOpenId?: string) {
    this.status = {
      state: 'offline',
      since: 0,
      botOpenId,
      botInfoStatus: botOpenId ? 'ok' : 'idle',
      botInfoRetryCount: 0
    }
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
    this.refreshCalls++
    if (this.lazyBotOpenId) {
      this.status = { ...this.status, botOpenId: this.lazyBotOpenId, botInfoStatus: 'ok' }
      this.onStatus?.(this.getStatus())
    }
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
    this.replies.push({ kind: 'text', messageId: params.messageId, replyInThread: params.replyInThread, text: params.text })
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

function makeMsg(overrides: Partial<FeishuIncomingMessage> = {}): FeishuIncomingMessage {
  return {
    messageId: `om_${Math.random().toString(36).slice(2, 8)}`,
    chatId: 'oc_dm_1',
    chatType: 'p2p',
    senderOpenId: 'ou_owner_1',
    senderUnionId: 'on_shared_tenant',
    senderType: 'user',
    messageType: 'text',
    rawContent: JSON.stringify({ text: overrides.text ?? 'hello' }),
    text: 'hello',
    mentions: [],
    createTimeMs: 1000,
    ...overrides
  }
}

describe('BoundedCollection & BridgeStore storage quota', () => {
  test('pages oversized collections across keys and reloads cleanly', async () => {
    const storage = new MemoryStorage()
    const col = new BoundedCollection(storage, 'test:col')
    const bigItems = Array.from({ length: 40 }, (_, i) => ({ id: i, blob: 'x'.repeat(8000) }))
    await col.save(bigItems)

    const root = await storage.get('test:col')
    assert.ok(root && typeof root === 'object' && !Array.isArray(root) && 'pages' in root)
    for (const val of storage.data.values()) {
      assert.ok(new TextEncoder().encode(JSON.stringify(val)).length <= STORAGE_VALUE_BYTES)
    }

    const col2 = new BoundedCollection(storage, 'test:col')
    const loaded = await col2.load()
    assert.equal(loaded.length, 40)
  })
})

describe('BotManager: pairing, cross-bot union_id reuse, group modes, timeout late delivery, and notify boundaries', () => {
  test('6-digit pairing (TTL + 5-failure lock), paired /pair interception, and cross-bot union_id reuse', async () => {
    let clock = 1_000_000
    const storage = new MemoryStorage()
    const secrets = new MemorySecrets()
    const store = new BridgeStore(storage)
    const clients = new Map<string, MockFeishuClient>()
    const dispatched: BotDispatchPayload[] = []

    const manager = new BotManager({
      store,
      secrets,
      dispatcher: {
        dispatch: async (payload) => {
          dispatched.push(payload)
          return { accepted: true, statusCode: 200 }
        }
      },
      getSettings: () => ({ ...DEFAULT_GLOBAL_SETTINGS }),
      clientFactory: (bot) => {
        const c = new MockFeishuClient(`ou_bot_${bot.appId}`)
        clients.set(bot.id, c)
        return c
      },
      now: () => clock
    })

    const botA = await manager.createBot({
      name: 'Alpha',
      appId: 'cli_a',
      appSecret: 'sec_a',
      targetBot: 'AlphaBot',
      webhookUrl: 'https://hooks.local/alpha-secret'
    })

    // Generate code and exhaust 5 failed attempts -> locked & cleared.
    const { code } = await manager.createPairingCode(botA.id)
    for (let i = 0; i < PAIRING_MAX_ATTEMPTS; i++) {
      const res = await manager.handleIncomingMessage(botA.id, makeMsg({ text: '/pair 000000' }))
      assert.equal(res.reason, i === PAIRING_MAX_ATTEMPTS - 1 ? 'pairing_locked' : 'pairing_invalid')
    }
    assert.equal(store.getOwnerState(botA.id).pendingCode, undefined)

    // Expired code test.
    const { code: expCode } = await manager.createPairingCode(botA.id)
    clock += PAIRING_TTL_MS + 1000
    const expRes = await manager.handleIncomingMessage(botA.id, makeMsg({ text: `/pair ${expCode}` }))
    assert.equal(expRes.reason, 'pairing_expired')

    // Valid pairing.
    const { code: okCode } = await manager.createPairingCode(botA.id)
    const okRes = await manager.handleIncomingMessage(botA.id, makeMsg({ text: `/pair ${okCode}` }))
    assert.equal(okRes.reason, 'pair_success')

    // Paired Owner sending `/pair` again is intercepted without waking Bot.
    const repeatPair = await manager.handleIncomingMessage(botA.id, makeMsg({ text: '/pair 123456' }))
    assert.equal(repeatPair.reason, 'already_paired')
    assert.equal(dispatched.length, 0)

    // Create Bot B reusing Bot A's Owner via union_id.
    const botB = await manager.createBot({
      name: 'Beta',
      appId: 'cli_b',
      appSecret: 'sec_b',
      targetBot: 'BetaBot',
      webhookUrl: 'https://hooks.local/beta-secret',
      copyOwnerFromBotId: botA.id
    })
    const snapBefore = manager.getSnapshot()
    const snapB = snapBefore.bots.find((b) => b.id === botB.id)!
    assert.equal(snapB.ownerStatus, 'awaiting_first_dm')
    // Ensure secrets and plaintext webhook URL never appear in snapshot.
    const snapJson = JSON.stringify(snapBefore)
    assert.ok(!snapJson.includes('sec_a'))
    assert.ok(!snapJson.includes('sec_b'))
    assert.ok(!snapJson.includes('alpha-secret'))
    assert.ok(!snapJson.includes('on_shared_tenant'))

    // First DM from same tenant union_id with a different app-scoped open_id auto-pairs!
    const autoPair = await manager.handleIncomingMessage(
      botB.id,
      makeMsg({ chatId: 'oc_dm_b', senderOpenId: 'ou_owner_app_b', senderUnionId: 'on_shared_tenant', text: 'hi' })
    )
    assert.equal(autoPair.reason, 'pair_success')
    assert.equal(manager.getSnapshot().bots.find((b) => b.id === botB.id)?.ownerStatus, 'paired')

    await manager.dispose()
  })

  test('group in-place (no new thread), owner-dm (zero trace + AppLink), prefix-without-mention, and lazy botOpenId', async () => {
    const storage = new MemoryStorage()
    const secrets = new MemorySecrets()
    const store = new BridgeStore(storage)
    const clients = new Map<string, MockFeishuClient>()
    const dispatched: BotDispatchPayload[] = []

    const manager = new BotManager({
      store,
      secrets,
      dispatcher: {
        dispatch: async (payload) => {
          dispatched.push(payload)
          return { accepted: true, statusCode: 200 }
        }
      },
      getSettings: () => ({ ...DEFAULT_GLOBAL_SETTINGS }),
      clientFactory: (bot) => {
        const c = new MockFeishuClient(undefined)
        c.lazyBotOpenId = `ou_bot_${bot.appId}`
        clients.set(bot.id, c)
        return c
      }
    })

    const bot = await manager.createBot({
      name: 'Coder',
      appId: 'cli_grp',
      appSecret: 'sec_grp',
      targetBot: 'CoderBot',
      webhookUrl: 'https://hooks.local/coder',
      allowedChatIds: 'oc_grp_1',
      allowGroupPrefixWithoutMention: true,
      groupReplyMode: 'in-place'
    })
    const { code } = await manager.createPairingCode(bot.id)
    await manager.handleIncomingMessage(bot.id, makeMsg({ chatId: 'oc_dm_owner', text: `/pair ${code}` }))

    const client = clients.get(bot.id)!

    // 1. Group @mention triggers lazy botOpenId fetch and replies in-place with replyInThread: false!
    const grpRes = await manager.handleIncomingMessage(
      bot.id,
      makeMsg({
        chatId: 'oc_grp_1',
        chatType: 'group',
        text: '@_user_1 check branch',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_cli_grp', name: 'Coder' }]
      })
    )
    assert.equal(grpRes.reason, 'dispatched')
    assert.equal(client.refreshCalls, 1)
    const cardReply = client.replies.find((r) => r.kind === 'card')!
    assert.equal(cardReply.replyInThread, false)
    assert.ok(client.reactionsAdded.some((r) => r.emoji === 'OnIt'))

    // Complete request -> DONE reaction added.
    const comp = await manager.handleBotComplete({ requestId: grpRes.requestId!, answer: 'All green' })
    assert.equal(comp.ok, true)
    assert.ok(client.reactionsAdded.some((r) => r.emoji === 'DONE'))

    // 2. Opt-in Owner-only `/<BotName>` without @bot works for Owner, ignored for non-Owner.
    const nonOwnerPrefix = await manager.handleIncomingMessage(
      bot.id,
      makeMsg({ chatId: 'oc_grp_1', chatType: 'group', senderOpenId: 'ou_stranger', text: '/CoderBot hi' })
    )
    assert.equal(nonOwnerPrefix.handled, false)
    const ownerPrefix = await manager.handleIncomingMessage(
      bot.id,
      makeMsg({ chatId: 'oc_grp_1', chatType: 'group', senderOpenId: 'ou_owner_1', text: '/CoderBot run tests' })
    )
    assert.equal(ownerPrefix.reason, 'dispatched')

    // 3. Switch to `owner-dm` mode: zero group trace, card sent to Owner DM with AppLink button!
    await manager.updateBot({ botId: bot.id, groupReplyMode: 'owner-dm' })
    const beforeReplies = client.replies.length
    const beforeReactions = client.reactionsAdded.length
    const dmRes = await manager.handleIncomingMessage(
      bot.id,
      makeMsg({
        chatId: 'oc_grp_1',
        chatType: 'group',
        text: '@_user_1 secret review',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_cli_grp', name: 'Coder' }]
      })
    )
    assert.equal(dmRes.reason, 'dispatched')
    assert.equal(client.replies.length, beforeReplies)
    assert.equal(client.reactionsAdded.length, beforeReactions)
    assert.equal(client.sentCards.length, 1)
    assert.equal(client.sentCards[0].target.receiveId, 'oc_dm_owner')
    assert.ok(JSON.stringify(client.sentCards[0].card).includes('回到来源群聊'))

    await manager.dispose()
  })

  test('timeout + one-time late new_message delivery and notify permission boundary re-check', async () => {
    let clock = 5_000_000
    const storage = new MemoryStorage()
    const secrets = new MemorySecrets()
    const store = new BridgeStore(storage)
    const clients = new Map<string, MockFeishuClient>()
    const dispatched: BotDispatchPayload[] = []

    const manager = new BotManager({
      store,
      secrets,
      dispatcher: {
        dispatch: async (payload) => {
          dispatched.push(payload)
          return { accepted: true, statusCode: 200 }
        }
      },
      getSettings: () => ({ callbackPort: 0, requestTimeoutSec: 30, autoConnect: true }),
      clientFactory: (bot) => {
        const c = new MockFeishuClient(`ou_bot_${bot.appId}`)
        clients.set(bot.id, c)
        return c
      },
      now: () => clock
    })

    const bot = await manager.createBot({
      name: 'Worker',
      appId: 'cli_t',
      appSecret: 'sec_t',
      targetBot: 'WorkBot',
      webhookUrl: 'https://hooks.local/work',
      allowedChatIds: 'oc_grp_ok'
    })
    const { code } = await manager.createPairingCode(bot.id)
    await manager.handleIncomingMessage(bot.id, makeMsg({ chatId: 'oc_dm_t', text: `/pair ${code}` }))

    const grpReq = await manager.handleIncomingMessage(
      bot.id,
      makeMsg({
        chatId: 'oc_grp_ok',
        chatType: 'group',
        text: '@_user_1 slow task',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_cli_t', name: 'Worker' }]
      })
    )
    const reqId = grpReq.requestId!
    const convKey = dispatched[0].conversation_key
    assert.ok(convKey.startsWith('conv_'))
    assert.ok(!convKey.includes('oc_grp_ok'))

    // Sweep timeout after 31s.
    clock += 31_000
    const timedOut = await manager.sweepTimeouts()
    assert.deepEqual(timedOut, [reqId])

    // Late complete delivers once as new_message; second complete gets already_settled.
    const late1 = await manager.handleBotComplete({ requestId: reqId, answer: 'Late answer!' })
    assert.equal(late1.ok, true)
    assert.equal(late1.delivery, 'new_message')
    const late2 = await manager.handleBotComplete({ requestId: reqId, answer: 'Duplicate' })
    assert.equal(late2.ok, false)
    assert.equal(late2.code, 'already_settled')

    // Notify succeeds while group is in allowlist (quoted reply in-place, replyInThread: false).
    const client = clients.get(bot.id)!
    const ntfOk = await manager.handleBotNotify({ conversationKey: convKey, text: 'Async update' })
    assert.equal(ntfOk.ok, true)
    assert.equal(ntfOk.delivery, 'new_message')
    assert.equal(client.replies[client.replies.length - 1].replyInThread, false)

    // Remove group from allowlist -> notify must be rejected with forbidden!
    await manager.updateBot({ botId: bot.id, allowedChatIds: '' })
    const ntfBlocked = await manager.handleBotNotify({ conversationKey: convKey, text: 'Should fail' })
    assert.equal(ntfBlocked.ok, false)
    assert.equal(ntfBlocked.code, 'forbidden')
    assert.ok(!ntfBlocked.message?.includes('oc_grp_ok'))

    await manager.dispose()
  })

  test('rejects late delivery when binding was evicted and bot appId changed, resets owner on domain change, and blocks cross-region owner copy', async () => {
    let clock = 8_000_000
    const storage = new MemoryStorage()
    const secrets = new MemorySecrets()
    const store = new BridgeStore(storage)
    const manager = new BotManager({
      store,
      secrets,
      dispatcher: { dispatch: async () => ({ accepted: true, statusCode: 200 }) },
      getSettings: () => ({ callbackPort: 0, requestTimeoutSec: 20, autoConnect: true }),
      clientFactory: (bot) => new MockFeishuClient(`ou_bot_${bot.appId}`),
      now: () => clock
    })

    const feishuBot = await manager.createBot({
      name: 'CNBot',
      appId: 'cli_old',
      appSecret: 'sec_old',
      domain: 'https://open.feishu.cn',
      targetBot: 'CNBot',
      webhookUrl: 'https://hooks.local/cn',
      allowedChatIds: 'oc_grp_late'
    })
    const { code } = await manager.createPairingCode(feishuBot.id)
    await manager.handleIncomingMessage(feishuBot.id, makeMsg({ chatId: 'oc_dm_cn', text: `/pair ${code}` }))

    // Create a group request and let it time out.
    const grpReq = await manager.handleIncomingMessage(
      feishuBot.id,
      makeMsg({
        chatId: 'oc_grp_late',
        chatType: 'group',
        text: '@_user_1 slow',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_cli_old', name: 'CNBot' }]
      })
    )
    clock += 25_000
    await manager.sweepTimeouts()

    // Evict binding from storage and rotate bot's appId, then re-pair Owner under the new appId.
    await storage.set(STORAGE_KEYS.bindings, [])
    const reloadedStore = new BridgeStore(storage)
    const manager2 = new BotManager({
      store: reloadedStore,
      secrets,
      dispatcher: { dispatch: async () => ({ accepted: true, statusCode: 200 }) },
      getSettings: () => ({ callbackPort: 0, requestTimeoutSec: 20, autoConnect: true }),
      clientFactory: (bot) => new MockFeishuClient(`ou_bot_${bot.appId}`),
      now: () => clock
    })
    await manager2.initialize()
    await manager2.updateBot({ botId: feishuBot.id, appId: 'cli_new' })
    const { code: newCode } = await manager2.createPairingCode(feishuBot.id)
    await manager2.handleIncomingMessage(feishuBot.id, makeMsg({ chatId: 'oc_dm_cn2', text: `/pair ${newCode}` }))

    // Late delivery for request from cli_old must be rejected even though its binding was evicted.
    const lateRes = await manager2.handleBotComplete({ requestId: grpReq.requestId!, answer: 'stale answer' })
    assert.equal(lateRes.ok, false)
    assert.equal(lateRes.code, 'forbidden')

    // Cross-region owner reuse (Feishu -> Lark) must be rejected.
    const larkBot = await manager2.createBot({
      name: 'IntlBot',
      appId: 'cli_intl',
      appSecret: 'sec_intl',
      domain: 'https://open.larksuite.com',
      targetBot: 'IntlBot',
      webhookUrl: 'https://hooks.local/intl'
    })
    await assert.rejects(() => manager2.copyOwnerFromBot(feishuBot.id, larkBot.id), /跨区域/)

    // Changing domain on an existing paired bot (with same appId) must reset ownerState.
    assert.equal(manager2.getSnapshot().bots.find((b) => b.id === feishuBot.id)?.ownerStatus, 'paired')
    await manager2.updateBot({ botId: feishuBot.id, domain: 'https://open.larksuite.com' })
    assert.equal(manager2.getSnapshot().bots.find((b) => b.id === feishuBot.id)?.ownerStatus, 'unpaired')

    await manager.dispose()
    await manager2.dispose()
  })
})

describe('OrcaWebhookDispatcher & setup-guide', () => {
  test('retries on 503 and redacts webhook URL on failure', async () => {
    let attempts = 0
    const dispatcher = new OrcaWebhookDispatcher({
      retryDelaysMs: [0, 1, 1],
      sleepImpl: async () => undefined,
      fetchImpl: (async () => {
        attempts++
        if (attempts < 3) return new Response(JSON.stringify({ error: 'busy' }), { status: 503 })
        return new Response('ok', { status: 200 })
      }) as typeof fetch
    })
    const res = await dispatcher.dispatch(
      {
        request_id: 'req_1',
        conversation_key: 'conv_1',
        chat_type: 'p2p',
        message_id: 'om_1',
        sender_name: 'Owner',
        target_bot: 'MyBot',
        text: 'hi',
        received_at: new Date().toISOString()
      },
      { webhookUrl: 'https://secret.hooks.local/tok_12345' }
    )
    assert.equal(res.accepted, true)
    assert.equal(res.attempts, 3)

    const failing = new OrcaWebhookDispatcher({
      retryDelaysMs: [0],
      fetchImpl: (async () => {
        throw new Error('connect failed https://secret.hooks.local/tok_12345')
      }) as typeof fetch
    })
    const failRes = await failing.dispatch(
      {
        request_id: 'req_2',
        conversation_key: 'conv_1',
        chat_type: 'p2p',
        message_id: 'om_2',
        sender_name: 'Owner',
        target_bot: 'MyBot',
        text: 'hi',
        received_at: new Date().toISOString()
      },
      { webhookUrl: 'https://secret.hooks.local/tok_12345' }
    )
    assert.equal(failRes.accepted, false)
    assert.ok(!failRes.error?.includes('tok_12345'))
  })

  test('generates Bun MCP command with --json and feishu_bots_* automation prompt', async () => {
    const mcp = buildMcpToolCommand('/abs/path/scripts/mcp-bridge.ts', 'CoderBot')
    assert.equal(
      mcp,
      `orca bot tools add "bun '/abs/path/scripts/mcp-bridge.ts'" --name feishu-bots --bot CoderBot --json`
    )
    const auto = buildAutomationCommand('CoderBot')
    assert.ok(auto.includes('feishu_bots_report_progress'))
    assert.ok(auto.includes('feishu_bots_complete'))
    assert.ok(auto.includes('feishu_bots_fail'))
    assert.ok(auto.includes('feishu_bots_notify'))

    const dirInfo = await resolvePluginDir({ cwd: process.cwd() })
    assert.ok(dirInfo.pluginDir)
    assert.ok(dirInfo.mcpBridgePath?.endsWith('scripts/mcp-bridge.ts'))
  })
})
