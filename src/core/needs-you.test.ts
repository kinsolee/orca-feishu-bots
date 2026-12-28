import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { JsonValue } from 'orca/host'
import { assert, describe, test } from 'orca/testing'
import { parseQuestionAction, readAnswers, type QuestionAction } from '../feishu/needs-you'
import { FRAME_METHOD_DATA, marshalPbbp2Frame, unmarshalPbbp2Frame } from '../feishu/pbbp2'
import type { FeishuClient } from '../feishu/types'
import { FeishuWsClient } from '../feishu/ws-client'
import { DEFAULT_GLOBAL_SETTINGS, type BotProfile } from '../types'
import { BotManager } from './bot-manager'
import { CARD_KEY, NeedsYou } from './needs-you'
import { decisionRequest, digest, localItems, type Detail, type ItemReader } from './needs-you-items'
import { BridgeStore, STORAGE_KEYS, type KeyValueStorage } from './store'
import type { BotDispatchPayload } from './webhook'

const profile: BotProfile = {
  id: 'profile', appId: 'fake-app', domain: 'feishu', name: 'Demo', targetBot: 'Demo',
  webhookUrl: 'https://example.invalid/test', botRoutes: '', allowedChatIds: 'fake-group',
  groupReplyMode: 'in-place', allowGroupPrefixWithoutMention: false,
  autoConnect: true, createdAt: 1, updatedAt: 2
}
const owner = { ownerOpenId: 'fake-owner', ownerDmChatId: 'fake-dm', pairedAt: 10 }
const actor = { kind: 'bot', botId: 'fake-bot' }
const ask = { id: 'e41', kind: 'commented', actor, at: 101, data: { ask: { context: '示例说明' } } }
type Card = Record<string, unknown>

async function fixture() {
  const db = new Map<string, JsonValue>()
  const state = {
    connected: true, reads: 0, writes: 0, failWrite: 0, unknown: false, failPatch: false,
    sent: [] as Parameters<FeishuClient['sendCard']>[0][], patched: [] as Card[],
    calls: [] as BotDispatchPayload[], onDispatch: (_payload: BotDispatchPayload) => {},
    onWrite: () => {}, logs: [] as string[]
  }
  const storage: KeyValueStorage = {
    async get(k) { return structuredClone(db.get(k) ?? null) },
    async set(k, v) {
      if (k === CARD_KEY) {
        if (++state.writes === state.failWrite) throw new Error('disk unavailable')
        state.onWrite()
      }
      db.set(k, structuredClone(v))
    },
    async delete(k) { db.delete(k) }
  }
  const store = new BridgeStore(storage)
  await store.saveBot({ ...profile, enableNeedsYou: true, needsYouSince: 100 })
  await store.saveOwnerState(profile.id, owner)
  const detail: Detail = {
    item: { uid: 'fake-uid', number: 7, title: '示例', owner: { botId: actor.botId, name: 'Demo' },
      version: 3, status: 'needs_you', question: { eventId: 'e41', text: '示例问题',
        decisions: [{ question: '选择颜色', replies: [{ label: '蓝' }, { label: '绿' }] }] } },
    events: [structuredClone(ask)]
  }
  const reader: ItemReader = {
    async list() { state.reads++; return { botId: actor.botId, items: [structuredClone(detail.item)] } },
    async show() { state.reads++; return structuredClone(detail) }
  }
  const client = {
    getStatus: () => ({ state: state.connected ? 'connected' : 'offline' }),
    async sendCard(p, check) {
      check?.()
      state.sent.push(p)
      if (state.unknown) throw new Error('timeout after POST')
      return { messageId: 'fake-message-' + state.sent.length }
    },
    async patchCard(_id, card, check) {
      check?.()
      if (state.failPatch) throw new Error('offline')
      state.patched.push(card)
    }
  } as FeishuClient
  const dispatcher = { async dispatch(payload: BotDispatchPayload) {
    state.calls.push(payload)
    state.onDispatch(payload)
    return { accepted: true }
  } }
  const options = { reader, storage, dispatcher, store, client: () => client, log: (msg: string) => state.logs.push(msg) }
  const restart = () => new NeedsYou(options)
  const sync = restart()
  const action = (card = state.sent[0].card): QuestionAction => {
    const body = card.body as { elements: { tag: string; behaviors: { value: QuestionAction }[] }[] }
    const value = body.elements.find(e => e.tag === 'button')!.behaviors[0].value
    return { ...value, appId: profile.appId, operator: owner.ownerOpenId, chatId: owner.ownerDmChatId, messageId: 'fake-message-1' }
  }
  const click = (override: Partial<QuestionAction> = {}) => sync.click(profile.id, client, { ...action(), ...override }).type
  function answered() {
    detail.item.status = 'in_progress'
    detail.item.version++
    detail.item.question = null
    detail.events.push({ id: 'e43', kind: 'commented', actor: { kind: 'owner' }, at: 105,
      data: { text: '绿', answers: 'e41' } })
  }
  return { state, store, db, detail, sync, client, restart, click, action, answered, options }
}

describe('Needs you owner DM', () => {
  test('never reads or sends for disabled, legacy, offline or unpaired profiles', async () => {
    const { sync, store, state } = await fixture()
    const enabled = store.getBot(profile.id)!
    for (const bot of [profile, { ...enabled, autoConnect: false }, { ...enabled, enableNeedsYou: false }]) {
      await store.saveBot(bot)
      await sync.poll()
    }
    await store.saveBot(enabled)
    state.connected = false
    await sync.poll()
    state.connected = true
    await store.saveOwnerState(profile.id, {})
    await sync.poll()
    assert.deepEqual([state.reads, state.writes, state.sent.length], [0, 0, 0])
  })

  test('manager skips disabled app on startup, bulk reconnect and edit, legacy opt-in is explicit', async () => {
    const { store, options, state, db } = await fixture()
    await store.saveBot({ ...profile, autoConnect: false })
    let connects = 0
    const manager = new BotManager({ store, dispatcher: options.dispatcher, questions: options,
      secrets: { get: async () => 'fake', set: async () => {}, delete: async () => {} },
      getSettings: () => DEFAULT_GLOBAL_SETTINGS, discoverLocalOrcaBots: async () => [],
      clientFactory: () => { connects++; throw new Error('unexpected connection') }, now: () => 300 })
    try {
      await manager.initialize()
      await manager.reconnectAll()
      await manager.updateBot({ botId: profile.id, enableNeedsYou: true })
      assert.equal(store.getBot(profile.id)?.enableNeedsYou, undefined)
      await manager.updateBot({ botId: profile.id, autoConnect: true }, { deferConnect: true })
      assert.equal(store.getBot(profile.id)?.enableNeedsYou, undefined)
      await manager.updateBot({ botId: profile.id, enableNeedsYou: true }, { deferConnect: true })
      assert.equal(store.getBot(profile.id)?.needsYouSince, 300)
      assert.equal((await manager.exportConfig()).json.includes('enableNeedsYou'), false)
      await manager.updateBot({ botId: profile.id, targetBot: 'Other' }, { deferConnect: true })
      assert.equal(store.getBot(profile.id)?.enableNeedsYou, undefined)
      assert.equal(Array.isArray(db.get(STORAGE_KEYS.bots)), true)
      assert.deepEqual([state.reads, connects], [0, 0])
    } finally { await manager.dispose() }
  })

  test('zero historical backfill even on a later edit, only direct open_id delivery', async () => {
    const { detail, sync, state } = await fixture()
    detail.events[0].at = 100
    detail.item.lastActivityAt = 200
    await sync.poll()
    assert.equal(state.sent.length, 0)
    detail.events[0].at = 101
    await sync.poll()
    assert.deepEqual(state.sent[0].target, { receiveIdType: 'open_id', receiveId: owner.ownerOpenId })
    assert.ok(JSON.stringify(state.sent[0].card).includes('选择颜色'))
  })

  test('duplicate scans, restart and disconnect preserve one receipt and recover Orca answer', async () => {
    const { sync, state, answered, restart } = await fixture()
    await Promise.all([sync.poll(), sync.poll()])
    await sync.poll()
    await sync.stop()
    const recovered = restart()
    await recovered.poll()
    state.connected = false
    answered()
    await recovered.poll()
    assert.equal(state.patched.length, 0)
    state.connected = true
    state.failPatch = true
    await recovered.poll()
    state.failPatch = false
    await recovered.poll()
    await recovered.poll()
    assert.deepEqual([state.sent.length, state.patched.length, state.calls.length], [1, 1, 0])
    assert.ok(JSON.stringify(state.patched).includes('绿'))
  })

  test('click writes once with expected version, readback confirms exact comment and status', async () => {
    const { sync, state, detail, click } = await fixture()
    await sync.poll()
    state.onDispatch = payload => {
      const data = /printf %s (\S+) /.exec(payload.text)![1]
      const text = Buffer.from(data, 'base64').toString('utf8')
      detail.events.push({ id: 'e43', actor, kind: 'commented', at: 105, data: { text } },
        { id: 'e44', actor, kind: 'status', at: 105, data: { from: 'needs_you', to: 'in_progress' } })
      detail.item.status = 'in_progress'
      detail.item.version++
      detail.item.question = null
    }
    assert.equal(click(), 'info')
    assert.equal(click(), 'error')
    await sync.poll()
    assert.equal(click(), 'error')
    assert.equal(state.calls.length, 1)
    assert.ok(state.calls[0].text.includes('item set 7 --expected-version 3 --status in-progress --comment-file -'))
    assert.ok(JSON.stringify(state.patched).includes('蓝'))
  })

  test('Orca wins between preflight and conditional write, card displays actual winner', async () => {
    const { sync, state, click, answered } = await fixture()
    await sync.poll()
    state.onDispatch = answered
    click()
    await sync.poll()
    assert.ok(JSON.stringify(state.patched).includes('绿'))
    assert.equal(JSON.stringify(state.patched).includes('蓝'), false)
  })

  test('ACK alone never confirms a decision and restart cannot replay an uncertain dispatch', async () => {
    const { sync, state, client, click, action, restart, answered } = await fixture()
    await sync.poll()
    click()
    await sync.poll()
    assert.ok(JSON.stringify(state.patched).includes('尚未确认'))
    await sync.stop()
    const recovered = restart()
    await recovered.poll()
    assert.equal(recovered.click(profile.id, client, action()).type, 'error')
    answered()
    await recovered.poll()
    assert.ok(JSON.stringify(state.patched.at(-1)).includes('绿'))
    assert.equal(state.calls.length, 1)
  })

  test('wrong owner, socket, application, conversation, receipt, nonce and changed button fail closed', async () => {
    const { sync, state, action, click, store } = await fixture()
    await sync.poll()
    for (const k of ['appId', 'operator', 'chatId', 'messageId', 'nonce']) assert.equal(click({ [k]: 'other' }), 'error')
    assert.equal(click({ choice: 1 }), 'error')
    assert.equal(sync.click(profile.id, {} as FeishuClient, action()).type, 'error')
    await store.saveOwnerState(profile.id, { ...owner, pairedAt: 120 })
    assert.equal(click(), 'error')
    await sync.poll()
    assert.equal(state.calls.length, 0)
  })

  test('re-enabling expires the old controls and never backfills a pending question', async () => {
    const { sync, store, click, state } = await fixture()
    await sync.poll()
    const enabled = store.getBot(profile.id)!
    await store.saveBot(profile)
    assert.equal(click(), 'error')
    await sync.poll()
    assert.equal(state.patched.length, 0)
    await store.saveBot({ ...enabled, needsYouSince: 200 })
    assert.equal(click(), 'error')
    await sync.poll()
    assert.ok(JSON.stringify(state.patched).includes('失效'))
    assert.equal(state.sent.length, 1)
  })

  test('shared items and ambiguous routes are excluded, withdrawal exposes no unrelated comment', async () => {
    const { store, sync, detail, state } = await fixture()
    await store.saveBot({ ...profile, appId: 'fake-second', id: 'other' })
    await sync.poll()
    assert.equal(state.reads, 0)
    await store.saveBot({ ...profile, appId: 'fake-second', id: 'other', targetBot: 'Other' })
    detail.item.people = [{}]
    await sync.poll()
    assert.equal(state.sent.length, 0)
    detail.item.people = []
    await sync.poll()
    detail.item.question = null
    detail.item.status = 'in_progress'
    detail.events.push({ id: 'e43', actor: { kind: 'owner' }, at: 108, kind: 'commented', data: { text: 'unrelated' } })
    await sync.poll()
    assert.ok(JSON.stringify(state.patched).includes('失效'))
    assert.equal(JSON.stringify(state.patched).includes('unrelated'), false)
  })

  test('version changes refresh in place, re-asking invalidates old card and closing expires new one', async () => {
    const { sync, state, detail, click } = await fixture()
    await sync.poll()
    detail.item.version++
    click()
    await sync.poll()
    assert.equal(click(), 'error')
    assert.equal(state.sent.length, 1)
    assert.ok(JSON.stringify(state.patched[0]).includes('选择颜色'))
    detail.item.version++
    detail.item.question!.eventId = 'e45'
    detail.events.push({ ...ask, id: 'e45', at: 111 })
    await sync.poll()
    assert.equal(state.sent.length, 2)
    detail.item.status = 'canceled'
    detail.item.question = null
    await sync.poll()
    assert.equal(state.patched.filter(c => JSON.stringify(c).includes('失效')).length, 2)
    assert.equal(state.calls.length, 0)
  })

  test('unknown POST or lost receipt persists a no-resend reservation through restart', async () => {
    for (const unknown of [true, false]) {
      const { sync, state, restart } = await fixture()
      state.unknown = unknown
      state.failWrite = 2
      await sync.poll()
      await sync.stop()
      await restart().poll()
      assert.equal(state.sent.length, 1)
    }
  })

  test('failed reservation blocks POST, failed receipt is repaired and failed click save blocks webhook', async () => {
    const { sync, state, db, click } = await fixture()
    state.failWrite = 1
    await sync.poll()
    assert.equal(state.sent.length, 0)
    state.failWrite = 3
    await sync.poll()
    assert.equal(state.sent.length, 1)
    await sync.poll()
    assert.ok(JSON.stringify(db.get(CARD_KEY)).includes('fake-message-1'))
    state.failWrite = state.writes + 1
    click()
    await sync.poll()
    assert.equal(state.calls.length, 0)
    assert.equal(state.sent.length, 1)
  })

  test('disconnect while saving before POST releases only the unattempted delivery', async () => {
    const { sync, state } = await fixture()
    state.onWrite = () => { state.connected = false }
    await sync.poll()
    assert.equal(state.sent.length, 0)
    state.onWrite = () => {}
    state.connected = true
    await sync.poll()
    assert.equal(state.sent.length, 1)
  })
})

describe('Needs you adapters', () => {
  test('only reads local items and forwards opaque cursors to a fake CLI', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fake-items-'))
    try {
      const path = join(dir, 'orca')
      await writeFile(path, `#!/bin/sh
case "$*" in
  "bot item list --bot Demo --status needs-you --cursor 1:2 --environment local --json")
    echo '{"ok":true,"result":{"botId":"fake-bot","items":[]}}' ;;
  "bot item show 7 --after e40 --environment local --json")
    echo '{"ok":true,"result":{"item":{"number":7},"events":[]}}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 })
      const cli = localItems(path)
      assert.equal((await cli.list('Demo', '1:2')).botId, actor.botId)
      assert.equal((await cli.show(7, 'e40')).item.number, 7)
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  test('generated command pipes the exact comment, stale version cannot write to the fake CLI', async () => {
    const { detail } = await fixture()
    const { payload, commentHash } = decisionRequest('Demo', detail.item, ['蓝'], 'fake-request', 'fake-message')
    const command = payload.text.split('\n').at(-1)!
    assert.ok(/^printf %s [A-Za-z0-9+/=]+ \| base64 --decode \| orca bot item set 7 --expected-version 3 --status in-progress --comment-file - --environment local --json$/.test(command))
    // Define the stub in the same shell. Never resolve an Orca executable.
    for (const version of [3, 4]) {
      const script = 'PATH=/usr/bin:/bin\norca() { [ "$6" = "' + version + '" ] || exit 89; cat; }\n' + command
      const result = await new Promise<{ failed: boolean; text: string }>(resolve =>
        execFile('/bin/sh', ['-c', script], { timeout: 5000, windowsHide: true, maxBuffer: 4096 },
          (error, text) => resolve({ failed: Boolean(error), text })))
      assert.equal(result.failed, version !== 3)
      assert.equal(result.text, version === 3 ? '[Feishu e41]\n蓝' : '')
      if (version === 3) assert.equal(digest(result.text), commentHash)
    }
  })

  test('active socket accepts card and event frames and immediately acknowledges with toast', async () => {
    const { sync, client, action, state } = await fixture()
    await sync.poll()
    const value = { action: 'needs-you', nonce: action().nonce, choice: 0 }
    const envelope = { header: { event_type: 'card.action.trigger', app_id: profile.appId },
      event: { operator: { open_id: owner.ownerOpenId }, action: { value },
        context: { open_message_id: action().messageId, open_chat_id: owner.ownerDmChatId } } }
    const bytes = () => new TextEncoder().encode(JSON.stringify(envelope))
    const toasts: string[] = []
    const ws = { readyState: WebSocket.OPEN, send(frame: Uint8Array) {
      const ack = JSON.parse(new TextDecoder().decode(unmarshalPbbp2Frame(frame)!.payload))
      toasts.push(JSON.parse(Buffer.from(ack.data, 'base64').toString()).toast.type)
    } }
    const transport = new FeishuWsClient({ appId: profile.appId, appSecret: 'fake', domain: 'https://example.invalid' })
    Object.assign(transport, { running: true, ws, onQuestion: (a: QuestionAction) => sync.click(profile.id, client, a) })
    for (const type of ['card', 'event']) {
      const frame = marshalPbbp2Frame({ seqId: 1n, logId: 2n, service: 7, method: FRAME_METHOD_DATA,
        headers: [{ key: 'type', value: type }], payload: bytes(), payloadType: 'json', payloadEncoding: 'utf8', logIdNew: '' })
      await (transport as unknown as { handleWsMessage(socket: unknown, msg: Uint8Array): Promise<void> }).handleWsMessage(ws, frame)
    }
    await sync.poll()
    assert.deepEqual(toasts, ['info', 'error'])
    assert.equal(state.calls.length, 1)
    envelope.event.context.open_chat_id = ''
    assert.equal(parseQuestionAction(bytes()), undefined)
  })

  test('forms resolve only valid option indices, unique multi-selects and nonblank text', () => {
    const question = { number: 1, title: '示例', context: '', decisions: [
      { question: '多选', multi: true, replies: [{ label: 'A' }, { label: 'B' }] }, { question: '说明' }
    ] }
    const parse = (q0: unknown, q1 = ' C ') => readAnswers(question, {
      appId: 'fake', operator: 'fake', chatId: 'fake', messageId: 'fake', nonce: 'fake', form: { q0, q1 }
    })
    assert.deepEqual(parse(['0', '1']), ['A、B', 'C'])
    for (const input of [['1', '1'], ['2'], ['A'], ['01'], [], '0']) assert.equal(parse(input), undefined)
    assert.equal(parse(['0'], ' '), undefined)
  })
})
