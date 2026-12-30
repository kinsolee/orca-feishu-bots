import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, test } from 'orca/testing'
import { MemorySecrets, MemoryStorage } from '../../tests/helpers'
import { COMPACT_MCP_TOOLS, getMcpTools, LocalCallbackServer, type CallbackOutcome } from '../bridge/callback-server'
import { MAX_CARD_BYTES, utf8ByteLength } from '../feishu/cards'
import { FeishuOpenApiClient } from '../feishu/openapi'
import type { FeishuClient } from '../feishu/types'
import { DEFAULT_GLOBAL_SETTINGS, type BridgeRequestRecord } from '../types'
import { handleActive } from './active-messaging'
import { BotManager } from './bot-manager'
import { BridgeStore } from './store'

const now = () => 1_000_000
const chat = 'oc_allowed'
const owner = 'ou_paired'
const scope = { name: 'Example', targetBot: 'Example', appId: 'fixture', appSecret: 'fixture',
  webhookUrl: 'https://example.invalid/dispatch', allowedChatIds: chat }
const longAnswer = '开头\n' + '内容🌱'.repeat(6000) + '\nEND\n'
const item = (index: number) => ({
  chat_id: chat, thread_id: 'topic', message_id: 'message_' + index, create_time: String(now() - index),
  sender: { sender_type: index === 1 ? 'app' : 'user', id: index ? 'actor_' + index : owner },
  msg_type: index ? 'text' : 'file',
  body: { content: JSON.stringify(index ? { text: 'line ' + index } : { file_key: 'attachment', file_name: 'report.html' }) }
})

async function setup(enabled = true, roots: string[] = []) {
  const storage = new MemoryStorage()
  const store = new BridgeStore(storage)
  const history = Array.from({ length: 25 }, (_, i) => item(i))
  const reads: URL[] = []
  const uploads: FormData[] = []
  const sent: Array<{ url: URL; content: string; msg_type: string; receive_id?: string; reply_in_thread?: boolean }> = []
  const mock = {
    anchor: item(0), denied: false, failure: '', onSend: async () => {}, onUpload: async () => {}
  }
  const api = new FeishuOpenApiClient({
    ...scope, domain: 'https://example.invalid', now, sleep: async () => {},
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const ok = (data: unknown) => Response.json({ code: 0, data })
      if (url.pathname.includes('/tenant_access_token/') && mock.failure === 'token') throw new Error('offline')
      if (url.pathname.includes('/tenant_access_token/')) return Response.json({ code: 0, tenant_access_token: 'fixture' })
      if (mock.denied || url.pathname.endsWith('/oc_unavailable')) return Response.json({ code: 99991672, msg: chat }, { status: 403 })
      if (init?.method === 'GET') {
        reads.push(url)
        if (url.pathname.includes('/chats/')) return ok({ name: 'Group', chat_mode: 'group' })
        if (url.pathname.endsWith('/messages')) return ok({ items: history })
        return ok({ items: [mock.anchor] })
      }
      if (init?.body instanceof FormData) {
        uploads.push(init.body)
        await mock.onUpload()
        return ok({ file_key: 'file', image_key: 'image' })
      }
      sent.push({ url, ...JSON.parse(String(init?.body)) })
      await mock.onSend()
      if (mock.failure === 'patch' && init?.method === 'PATCH') return Response.json({ code: 230011 })
      if (mock.failure === 'malformed') return Response.json({ code: '0' })
      if (mock.failure === 'timeout') return Response.json({ code: 230011 }, { status: 408 })
      if (mock.failure === 'network') throw new Error('disconnected ' + chat)
      if (mock.failure === 'empty') return ok({})
      if (mock.failure === 'rejected') return Response.json({ code: 230011, msg: chat })
      if (mock.failure === 'server') return Response.json({ code: 99991663, msg: chat }, { status: 503 })
      return ok({ message_id: 'delivered' })
    }) as typeof fetch
  })
  const client: FeishuClient = Object.assign(api, {
    start: async () => {}, stop: async () => {}, refreshBotInfo: async () => ({}),
    addReaction: async () => null, deleteReaction: async () => {},
    getStatus: () => ({ state: 'connected' as const, since: now(), botInfoStatus: 'idle' as const, botInfoRetryCount: 0 })
  })
  const secrets = new MemorySecrets()
  const createManager = (store: BridgeStore) => new BotManager({
    store, secrets, now, discoverLocalOrcaBots: async () => [],
    dispatcher: { dispatch: async () => { throw new Error('Unexpected dispatch') } },
    getSettings: () => ({ ...DEFAULT_GLOBAL_SETTINGS }), clientFactory: () => client
  })
  const manager = createManager(store)
  const bot = await manager.createBot({ ...scope, allowedFileRoots: roots, ...(enabled ? { enableActiveMessaging: true } : {}) })
  await store.saveOwnerState(bot.id, { ownerOpenId: owner, ownerDmChatId: 'private', pairedAt: now() })
  const ref = manager.getSnapshot().bots[0].activeRef
  const route = { bot: bot.targetBot, ref }
  const call = (args: Record<string, unknown>) => manager.handleActive({ ...route, ...args })
  const find = async () => (await call({ op: 'find' })).groups![0].group
  const request = (overrides: Partial<BridgeRequestRecord> = {}) => store.saveRequest({
    requestId: 'request', botId: bot.id, appId: bot.appId, messageId: 'original', chatId: chat, chatType: 'group',
    conversationKey: 'conversation', senderOpenId: owner, senderName: 'Owner', rawText: 'q', promptText: 'q',
    targetBot: bot.targetBot, status: 'dispatched', progressHistory: [], createdAt: now(), deadlineAt: now() + 1000,
    updatedAt: now(), ...overrides
  })
  return { manager, createManager, store, storage, client, bot, mock, route, call, find, request, sent, reads, uploads, history }
}

describe('Active messaging', () => {
  test('scheduled MCP sends text and HTML to an allowed group with no inbound request or conversation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'active-'))
    const { manager, route, sent, uploads, reads } = await setup(true, [root])
    const server = new LocalCallbackServer({
      port: 0, runtimeFilePath: null, legacyTools: false, activeEnabled: () => true,
      handlers: { onActive: manager.handleActive, onProgress: async () => ({ ok: true }), onComplete: async () => ({ ok: true }),
        onFail: async () => ({ ok: true }), onNotify: async () => ({ ok: true }) }
    })
    try {
      const started = await server.start()
      const call = async (args: Record<string, unknown>): Promise<CallbackOutcome> => {
        const res = await fetch(started.callbackUrl + '/mcp', {
          method: 'POST', headers: { Authorization: 'Bearer ' + started.token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'feishu', arguments: { ...route, ...args } } })
        })
        const rpc = await res.json() as { result: { content: { text: string }[] } }
        return JSON.parse(rpc.result.content[0].text)
      }
      const groups = (await call({ op: 'find' })).groups!
      assert.equal(groups.length, 1)
      assert.equal(groups[0].name, 'Group')
      assert.equal(reads[0].pathname, '/open-apis/im/v1/chats/' + chat)
      assert.ok(!JSON.stringify(groups).includes(chat))
      const group = groups[0].group
      const f = join(root, 'report.html')
      await writeFile(f, '<p>Report</p>')
      assert.ok((await call({ op: 'send', id: 'run.text', group, ty: 'text', t: 'hello' })).ok)
      assert.ok((await call({ op: 'send', id: 'run.file', group, ty: 'file', f })).ok)
      assert.deepEqual(sent.map(s => [s.receive_id, s.msg_type]), [[chat, 'text'], [chat, 'file']])
      assert.equal(uploads[0].get('file_name'), 'report.html')
      assert.equal(await (uploads[0].get('file') as Blob).text(), '<p>Report</p>')
      assert.equal(manager.getSnapshot().recentRequests.length, 0)
    } finally { await server.stop(); await manager.dispose(); await rm(root, { recursive: true, force: true }) }
  })

  test('rejects unlisted groups, cross-bot references and foreign anchors without disclosing identifiers', async () => {
    const { manager, call, find, sent, mock, reads, bot, store, route } = await setup()
    try {
      const group = await find()
      const other = await manager.createBot({ ...scope, targetBot: 'Other', appId: 'other', enableActiveMessaging: true })
      await store.saveOwnerState(other.id, { ownerOpenId: owner, pairedAt: now() })
      const otherRef = manager.getSnapshot().bots.find(b => b.id === other.id)!.activeRef
      const send = { op: 'send', id: 'run', group, t: 'hello' }
      for (const input of [{ ...send, group: 'oc_outside' }, { ...send, group: chat }, { op: 'read', group: 'oc_outside' },
        { ...send, bot: 'Other' }, { ...send, ref: otherRef }, { ...send, bot: 'Other', ref: otherRef },
        { ...send, group: 'owner', thread: 'message_0' }, { ...send, appId: 'other' }]) {
        const result = await call(input)
        assert.equal(result.ok, false)
        assert.ok(!/oc_outside|oc_allowed/.test(JSON.stringify(result)))
      }
      assert.equal(reads.length, 1)
      mock.anchor.chat_id = 'oc_outside'
      for (const input of [send, { op: 'read', group }]) {
        const result = await call({ ...input, thread: 'message_0' })
        assert.equal(result.code, 'forbidden')
        assert.ok(!JSON.stringify(result).includes('oc_outside'))
      }
      await manager.updateBot({ botId: bot.id, allowedChatIds: '' })
      assert.equal((await call(send)).code, 'forbidden')
      await store.saveOwnerState(bot.id, { ownerOpenId: 'other', pairedAt: now() + 1 })
      assert.equal((await call({ ...send, group: 'owner' })).code, 'forbidden')
      assert.ok(route.ref !== otherRef)
      assert.equal(sent.length, 0)
    } finally { await manager.dispose() }
  })

  test('reads only the latest 20 topic messages with sender labels and attachment keys', async () => {
    const { manager, find, call, reads, history } = await setup()
    try {
      const group = await find()
      const result = await call({ op: 'read', group, thread: 'message_0' })
      assert.equal(result.messages?.length, 20)
      const query = reads[2].searchParams
      assert.equal(query.get('container_id_type'), 'thread')
      assert.equal(query.get('container_id'), 'topic')
      assert.equal(query.get('sort_type'), 'ByCreateTimeDesc')
      assert.equal(query.get('page_size'), '20')
      assert.deepEqual(result.messages!.slice(0, 3).map(m => m.sender), ['Owner', 'Bot 1', 'User 1'])
      assert.equal(result.messages![0].attachments[0].key, 'attachment')
      assert.equal(result.messages![19].id, 'message_19')
      assert.ok(!JSON.stringify(result).includes(owner))
      assert.equal((await call({ op: 'read', group, limit: 3 })).messages?.length, 3)
      assert.equal(reads[3].searchParams.get('container_id_type'), 'chat')
      assert.equal((await call({ op: 'read', group, limit: 51 })).code, 'invalid_params')
      history[0].thread_id = 'foreign'
      assert.equal((await call({ op: 'read', group, thread: 'message_0' })).code, 'forbidden')
      history[0].chat_id = 'oc_outside'
      assert.equal((await call({ op: 'read', group })).code, 'forbidden')
    } finally { await manager.dispose() }
  })

  test('over 28 KiB: normal and late done preserve the exact uncompressed reply.md and destination', async () => {
    for (const late of [false, true]) {
      const { manager, request, sent, uploads, store } = await setup()
      try {
        await request({ threadId: 'topic', progressMessageId: 'progress', ...(late ? { status: 'posted', outcome: 'timeout' } : {}) })
        const done = { requestId: 'request', answer: longAnswer }
        const result = await manager.handleBotComplete(done)
        assert.ok(result.ok)
        assert.equal(sent.length, 2)
        assert.equal(sent[0].content.includes('该请求此前已等待超时'), late)
        assert.ok(sent[0].content.includes('摘要') && sent[0].content.includes('开头'))
        assert.ok(utf8ByteLength(sent[0].content) <= MAX_CARD_BYTES)
        assert.ok(sent[0].url.pathname.endsWith(late ? '/original/reply' : '/progress'))
        assert.equal(uploads[0].get('file_name'), 'reply.md')
        assert.equal(await (uploads[0].get('file') as Blob).text(), longAnswer)
        assert.equal(sent[1].msg_type, 'file')
        assert.equal(sent[1].reply_in_thread, true)
        assert.equal(store.getRequest('request')?.status, 'posted')
        assert.equal((await manager.handleBotComplete(done)).code, 'already_settled')
        assert.equal(sent.length, 2)
      } finally { await manager.dispose() }
    }
  })

  test('unknown delivery never retries on transport failure, duplicate calls, restart or reconnect', async () => {
    const { manager, storage, client, call, find, route, mock, sent, request } = await setup()
    try {
      const group = await find()
      for (const failure of ['network', 'empty', 'server']) {
        mock.failure = failure
        const input = { op: 'send', group, id: failure, t: 'hello', thread: 'message_0' }
        const results = await Promise.all([call(input), call(input)])
        assert.deepEqual(results.map(r => r.code).sort(), ['already_settled', 'delivery_failed'])
        assert.ok(!JSON.stringify(results).includes(chat))
        const restarted = await handleActive(new BridgeStore(storage), () => client, { ...input, ...route, t: 'changed' })
        assert.equal(restarted.code, 'already_settled')
      }
      assert.equal(sent.length, 3)
      await request({ progressMessageId: 'progress' })
      const done = { requestId: 'request', answer: longAnswer }
      assert.equal((await manager.handleBotComplete(done)).code, 'delivery_failed')
      await manager.flushPendingDeliveries()
      assert.equal((await manager.handleBotComplete(done)).code, 'already_settled')
      assert.equal(sent.length, 4)
    } finally { await manager.dispose() }
  })

  test('offline done keeps ordinary and late requests open for the same id', async () => {
    for (const late of [false, true]) {
      const { manager, bot, request, store, sent } = await setup()
      try {
        await request(late ? { status: 'posted', outcome: 'timeout' } : {})
        await manager.disconnectBot(bot.id)
        const before = store.getRequest('request')
        const done = { requestId: 'request', answer: 'answer' }
        const result = await manager.handleBotComplete(done)
        assert.equal(result.code, 'unavailable')
        assert.deepEqual(store.getRequest('request'), before)
        await manager.connectBot(bot.id)
        assert.ok((await manager.handleBotComplete(done)).ok)
        assert.equal(sent.length, 1)
        assert.equal(sent[0].content.includes('该请求此前已等待超时'), late)
      } finally { await manager.dispose() }
    }
  })

  test('token failure before dispatch allows same-id done with the full answer after restart', async () => {
    for (const late of [false, true]) {
      const { manager, bot, request, mock, sent, storage, createManager, uploads } = await setup()
      const restored = new BridgeStore(storage)
      const restarted = createManager(restored)
      try {
        await request(late ? { status: 'posted', outcome: 'timeout' } : { progressMessageId: 'progress' })
        mock.failure = 'token'
        const done = { requestId: 'request', answer: longAnswer }
        assert.equal((await manager.handleBotComplete(done)).code, 'unavailable')
        assert.equal(sent.length, 0)
        await restored.load()
        assert.equal(restored.getRequest('request')?.outcome, late ? 'timeout' : undefined)
        mock.failure = ''
        await restarted.connectBot(bot.id)
        await restarted.flushPendingDeliveries()
        assert.equal(sent.length, 0)
        assert.ok((await restarted.handleBotComplete(done)).ok)
        assert.equal(sent.length, 2)
        assert.equal(await (uploads[0].get('file') as Blob).text(), longAnswer)
      } finally { await manager.dispose(); await restarted.dispose() }
    }
  })

  test('explicit patch rejection replies only at the original topic anchor', async () => {
    for (const failure of ['patch', 'timeout', 'server', 'network', 'malformed', 'rejected']) {
      const { manager, mock, sent, request } = await setup()
      try {
        await request({ threadId: 'topic', progressMessageId: 'progress', repliedInThread: true })
        mock.failure = failure
        const done = { requestId: 'request', answer: 'answer' }
        const result = await manager.handleBotComplete(done)
        assert.equal(result.ok, failure === 'patch')
        assert.equal(sent.length, failure === 'patch' || failure === 'rejected' ? 2 : 1)
        assert.ok(sent[0].url.pathname.endsWith('/progress'))
        if (sent.length === 2) {
          assert.ok(sent[1].url.pathname.endsWith('/original/reply'))
          assert.equal(sent[1].reply_in_thread, true)
        }
        assert.equal((await manager.handleBotComplete(done)).code, 'already_settled')
      } finally { await manager.dispose() }
    }
  })

  test('restart from a durable done intent never replays an interrupted delivery', async () => {
    const { manager, createManager, bot, storage, mock, sent, request } = await setup()
    const snapshot = new MemoryStorage()
    const restored = new BridgeStore(snapshot)
    const restarted = createManager(restored)
    try {
      await request()
      // Snapshot at the HTTP boundary, excluding all later writes by the first worker.
      mock.onSend = async () => {
        for (const [key, value] of storage.data) snapshot.data.set(key, structuredClone(value))
        throw new Error('interrupted')
      }
      const done = { requestId: 'request', answer: longAnswer }
      assert.equal((await manager.handleBotComplete(done)).code, 'delivery_failed')
      await restored.load()
      assert.equal(restored.getRequest('request')?.deliveryBlocked, true)
      assert.equal(restored.getRequest('request')?.status, 'completed')
      await restarted.connectBot(bot.id)
      await restarted.flushPendingDeliveries()
      assert.equal((await restarted.handleBotComplete(done)).code, 'already_settled')
      assert.equal(sent.length, 1)
    } finally { await manager.dispose(); await restarted.dispose() }
  })

  test('confirmed text stays successful if authorization changes before progress refresh', async () => {
    const { manager, bot, mock, request, sent } = await setup()
    try {
      await manager.updateBot({ botId: bot.id, enableOutboundMessages: true })
      await request({ progressMessageId: 'progress' })
      mock.onSend = async () => { await manager.disconnectBot(bot.id) }
      assert.ok((await manager.handleBotComplete({ requestId: 'request', type: 'text', answer: 'hello' })).ok)
      assert.equal(sent.length, 1)
      assert.equal(sent[0].msg_type, 'text')
    } finally { await manager.dispose() }
  })

  test('disconnect after the summary cannot reopen done even when the upload never starts', async () => {
    const { manager, bot, mock, request, sent, uploads } = await setup()
    try {
      await request()
      mock.onSend = async () => { await manager.disconnectBot(bot.id) }
      const done = { requestId: 'request', answer: longAnswer }
      assert.equal((await manager.handleBotComplete(done)).code, 'delivery_failed')
      await manager.connectBot(bot.id)
      await manager.flushPendingDeliveries()
      assert.equal((await manager.handleBotComplete(done)).code, 'already_settled')
      assert.equal(sent.length, 1)
      assert.equal(uploads.length, 0)
    } finally { await manager.dispose() }
  })

  test('legacy checked card updates retain token refresh on a 5xx token error', async () => {
    const { manager, client, mock, sent } = await setup(false)
    try {
      mock.failure = 'server'
      await assert.rejects(() => client.patchCard('card', {}, () => {}))
      assert.equal(sent.length, 2)
    } finally { await manager.dispose() }
  })

  test('owner DM and anchored markdown use only their own destination, including private long replies', async () => {
    const { manager, bot, call, find, sent, request, uploads } = await setup()
    try {
      const group = await find()
      const input = { op: 'send', group, id: 'thread', t: '**hello**', ty: 'md', thread: 'message_0' }
      assert.ok((await call(input)).ok)
      assert.equal((await call(input)).code, 'already_settled')
      assert.equal(sent[0].msg_type, 'interactive')
      assert.ok(sent[0].url.pathname.endsWith('/message_0/reply'))
      assert.equal(sent[0].reply_in_thread, true)
      await manager.updateBot({ botId: bot.id, groupReplyMode: 'owner-dm' })
      assert.equal((await call({ ...input, id: 'blocked' })).code, 'forbidden')
      assert.ok((await call({ op: 'send', group: 'owner', id: 'private', t: 'hello', ty: 'text' })).ok)
      await request({ progressMessageId: 'public' })
      assert.ok((await manager.handleBotComplete({ requestId: 'request', answer: longAnswer })).ok)
      assert.deepEqual(sent.slice(1).map(m => m.receive_id), [owner, owner, owner])
      assert.equal(sent[1].url.searchParams.get('receive_id_type'), 'open_id')
      assert.equal(uploads.length, 1)
    } finally { await manager.dispose() }
  })

  test('default off, opt-in and reconfiguration rotate routing references and leave legacy tools intact', async () => {
    const { manager, bot, route, sent, request } = await setup(false)
    try {
      assert.equal(route.ref, undefined)
      assert.deepEqual(getMcpTools(false, false, false), COMPACT_MCP_TOOLS)
      assert.deepEqual(getMcpTools(true, true, true), getMcpTools(true))
      assert.ok(JSON.stringify(getMcpTools(false, true, true)).includes('"send"'))
      await request()
      assert.ok((await manager.handleBotComplete({ requestId: 'request', answer: longAnswer })).ok)
      assert.equal(sent.length, 1)
      assert.ok(!sent[0].content.includes('reply.md'))
      const edit = (enableActiveMessaging: boolean) => manager.updateBot({ botId: bot.id, enableActiveMessaging })
      await edit(true)
      const ref = manager.getSnapshot().bots[0].activeRef
      const find = () => manager.handleActive({ op: 'find', bot: bot.targetBot, ref })
      assert.ok((await find()).ok)
      await edit(false)
      assert.equal((await find()).code, 'forbidden')
      await edit(true)
      assert.equal((await find()).code, 'forbidden')
      await manager.updateBot({ botId: bot.id, appId: 'changed' })
      assert.equal(manager.getSnapshot().bots[0].enableActiveMessaging, false)
    } finally { await manager.dispose() }
  })

  test('owner delivery requires the paired private conversation and invalidates stale routes', async () => {
    const { manager, bot, store, call, sent } = await setup()
    try {
      const send = { op: 'send', group: 'owner', t: 'hello', id: 'private' }
      await store.saveOwnerState(bot.id, { ownerOpenId: owner, pairedAt: now() })
      assert.equal((await call(send)).code, 'forbidden')
      const ref = manager.getSnapshot().bots[0].activeRef
      assert.equal((await call({ ...send, ref })).code, 'forbidden')
      assert.equal(sent.length, 0)
    } finally { await manager.dispose() }
  })

  test('find paginates the allowlist and reports partial access without dropping available groups', async () => {
    const { manager, bot, call, reads } = await setup()
    try {
      const allowedChatIds = ['oc_unavailable', ...Array.from({ length: 11 }, (_, i) => 'oc_item_' + i)].join(',')
      await manager.updateBot({ botId: bot.id, allowedChatIds })
      const page = await call({ op: 'find' })
      assert.equal(page.groups?.length, 9)
      assert.equal(page.next, 10)
      assert.ok(page.message?.includes('权限'))
      assert.ok(!JSON.stringify(page).includes('oc_unavailable'))
      const last = await call({ op: 'find', offset: page.next })
      assert.equal(last.groups?.length, 2)
      assert.equal(last.next, undefined)
      assert.equal(reads.length, 11)
    } finally { await manager.dispose() }
  })

  test('a rejected topic reply never falls back to the main chat or patches a public progress card', async () => {
    const { manager, call, mock, sent, find, request } = await setup()
    try {
      mock.failure = 'rejected'
      const group = await find()
      const result = await call({ op: 'send', group, thread: 'message_0', id: 'run', t: 'hello' })
      assert.equal(result.code, 'delivery_failed')
      assert.ok(!JSON.stringify(result).includes(chat))
      assert.equal(sent.length, 1)
      await request({ progressMessageId: 'public', threadId: 'topic', repliedInThread: false })
      assert.equal((await manager.handleBotComplete({ requestId: 'request', answer: 'answer' })).code, 'delivery_failed')
      assert.equal(sent.length, 2)
      assert.ok(sent.every(m => m.reply_in_thread && m.url.pathname.endsWith('/reply')))
    } finally { await manager.dispose() }
  })

  test('permission and storage failures return actionable errors without leaking any group id', async () => {
    const { manager, storage, sent, call, mock, find } = await setup()
    try {
      const group = await find()
      const send = { op: 'send', group, t: 'hello', id: 'run' }
      mock.denied = true
      for (const input of [{ op: 'find' }, { op: 'read', group }, send]) {
        const result = await call(input)
        assert.equal(result.code, 'forbidden')
        assert.ok(result.message?.includes('权限'))
        assert.ok(!JSON.stringify(result).includes(chat))
      }
      mock.denied = false
      storage.onSet = key => { if (key.includes(':active:')) throw new Error(chat) }
      assert.equal((await call({ ...send, id: 'another' })).code, 'unavailable')
      assert.equal(sent.length, 0)
    } finally { await manager.dispose() }
  })

  test('image size, file roots and revocation during upload apply before posting', async () => {
    const root = await mkdtemp(join(tmpdir(), 'images-'))
    const { manager, bot, mock, call, find, sent, uploads } = await setup(true, [root])
    try {
      const f = join(root, 'picture.png')
      const group = await find()
      const file = { op: 'send', group, ty: 'file', f }
      await writeFile(f, new Uint8Array(10 * 1024 * 1024 + 1))
      assert.ok((await call({ ...file, id: 'big' })).ok)
      assert.equal(uploads[0].get('file_type'), 'stream')
      assert.equal(sent[0].msg_type, 'file')
      await writeFile(f, new Uint8Array([1]))
      assert.ok((await call({ ...file, id: 'small' })).ok)
      assert.equal(sent[1].msg_type, 'image')
      mock.onUpload = async () => { await manager.updateBot({ botId: bot.id, allowedFileRoots: [] }) }
      assert.equal((await call({ ...file, id: 'revoked' })).code, 'forbidden')
      assert.equal((await call({ ...file, id: 'disabled' })).code, 'invalid_params')
      assert.equal(sent.length, 2)
      assert.equal(uploads.length, 3)
    } finally { await manager.dispose(); await rm(root, { recursive: true, force: true }) }
  })

  test('a partially delivered scheduled answer cannot resend its summary or attachment', async () => {
    const { manager, mock, call, find, uploads, sent } = await setup()
    try {
      const group = await find()
      mock.onUpload = async () => { mock.failure = 'network' }
      const run = { op: 'send', ty: 'text', group, t: longAnswer, id: 'daily' }
      assert.equal((await call(run)).code, 'delivery_failed')
      assert.equal((await call(run)).code, 'already_settled')
      assert.equal(sent.length, 2)
      assert.ok(sent[0].content.includes('摘要'))
      assert.equal(uploads.length, 1)
      assert.equal(await (uploads[0].get('file') as Blob).text(), longAnswer)
    } finally { await manager.dispose() }
  })
})
