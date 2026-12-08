import { afterEach, assert, describe, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panelModule from './panel'
import type { CreateBotInput, UpdateBotInput } from './protocol'
import type { BridgeSnapshot } from './types'

const NOW = 1_765_000_000_000

function makeSnapshot(overrides: Partial<BridgeSnapshot> = {}): BridgeSnapshot {
  return {
    bots: [],
    settings: { callbackPort: 0, requestTimeoutSec: 600, autoConnect: true },
    registration: { state: 'idle' },
    setup: {
      pluginDir: '/Users/demo/orca-feishu-bots',
      mcpBridgePath: '/Users/demo/orca-feishu-bots/scripts/mcp-bridge.ts',
      pluginDirSource: 'module',
      mcpLastSeenAt: NOW - 10_000
    },
    recentRequests: [],
    stats: {
      totalRequests: 0,
      inFlight: 0,
      completed: 0,
      failedOrTimeout: 0,
      notifications: 0,
      connectedBots: 0,
      totalBots: 0,
      dedupedMessages: 0,
      bindingsCount: 0
    },
    ...overrides
  }
}

const SAMPLE_BOT: BridgeSnapshot['bots'][number] = {
  id: 'bot_1',
  name: 'Coder',
  appId: 'cli_coder_1',
  domain: 'https://open.feishu.cn',
  targetBot: 'CoderBot',
  hasAppSecret: true,
  webhookConfigured: true,
  webhookUrlPreview: 'https://hooks.orca.local/…',
  routes: [{ name: 'CoderBot', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.local/…', isDefault: true }],
  allowedChatIds: ['oc_grp_1'],
  allowGroupPrefixWithoutMention: false,
  groupReplyMode: 'in-place',
  autoConnect: true,
  connection: {
    state: 'connected',
    since: NOW - 60_000,
    lastEventAt: NOW - 5_000,
    botOpenId: 'ou_bo…1234',
    botInfoStatus: 'ok',
    botInfoRetryCount: 0
  },
  ownerStatus: 'paired',
  ownerPairing: { ownerOpenId: 'ou_ow…5678', ownerUnionId: 'on_un…9999', ownerName: 'Yak', pairedAt: NOW - 3600_000 },
  stats: { totalRequests: 5, inFlight: 0, completed: 5, failedOrTimeout: 0, notifications: 1 },
  createdAt: NOW - 3600_000,
  updatedAt: NOW - 5_000
}

let panel: TestPanel | undefined
afterEach(() => {
  panel?.unmount()
  panel = undefined
})

describe('Feishu Bots declarative panel', () => {
  test('renders empty state and creates a bot via manual add form', async () => {
    let snap = makeSnapshot()
    let createdPayload: CreateBotInput | undefined

    const host = mockHost({
      requests: {
        'bridge.getSnapshot': () => snap,
        'bot.create': (input) => {
          createdPayload = input
          snap = makeSnapshot({
            bots: [{ ...SAMPLE_BOT, name: input.name, appId: input.appId, targetBot: input.targetBot }],
            stats: { ...snap.stats, connectedBots: 1, totalBots: 1 }
          })
          return snap
        }
      }
    })

    panel = await mount(panelModule, { host })
    assert.ok(panel.find({ type: 'EmptyState' }))
    assert.ok(panel.summary().some((line) => line.includes('尚未添加飞书机器人')))

    await panel.press({ role: 'button', text: '手动添加' })
    await panel.type({ label: '机器人名称' }, 'OpsBot', { replace: true })
    await panel.type({ label: 'Feishu App ID' }, 'cli_ops_1', { replace: true })
    await panel.type({ label: 'Feishu App Secret' }, 'sec_ops_1', { replace: true })
    await panel.type({ label: '绑定 Orca Bot' }, 'OpsOrca', { replace: true })
    await panel.press({ role: 'button', text: '创建机器人' })

    assert.equal(createdPayload?.appId, 'cli_ops_1')
    assert.equal(createdPayload?.targetBot, 'OpsOrca')
    assert.ok(panel.find({ text: 'OpsBot' }))
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('displays read-only config by default, enters edit mode on click, and saves or cancels cleanly', async () => {
    let snap = makeSnapshot({
      bots: [SAMPLE_BOT],
      stats: { ...makeSnapshot().stats, connectedBots: 1, totalBots: 1 }
    })
    const updates: UpdateBotInput[] = []

    const host = mockHost({
      requests: {
        'bridge.getSnapshot': () => snap,
        'bot.update': (input) => {
          updates.push(input)
          snap = {
            ...snap,
            bots: [
              {
                ...SAMPLE_BOT,
                name: input.name ?? SAMPLE_BOT.name,
                groupReplyMode: input.groupReplyMode ?? SAMPLE_BOT.groupReplyMode
              }
            ]
          }
          return snap
        }
      }
    })

    panel = await mount(panelModule, { host })

    // Default state is read-only: no editable "展示名称" Input visible, KeyValue is shown.
    assert.equal(panel.find({ label: '展示名称' }), null)
    assert.ok(panel.find({ role: 'button', text: '编辑' }))

    // Click 编辑 -> enters edit mode.
    await panel.press({ role: 'button', text: '编辑' })
    assert.ok(panel.find({ label: '展示名称' }))

    // Cancel returns to read-only without calling bot.update.
    await panel.press({ role: 'button', text: '取消' })
    assert.equal(panel.find({ label: '展示名称' }), null)
    assert.equal(updates.length, 0)

    // Edit again, change name and groupReplyMode, save.
    await panel.press({ role: 'button', text: '编辑' })
    await panel.type({ label: '展示名称' }, 'Coder Pro', { replace: true })
    await panel.select({ label: '群聊回复模式' }, 'owner-dm')
    await panel.press({ role: 'button', text: '保存' })

    assert.equal(updates.length, 1)
    assert.equal(updates[0].name, 'Coder Pro')
    assert.equal(updates[0].groupReplyMode, 'owner-dm')
    assert.equal(panel.find({ label: '展示名称' }), null)
    assert.ok(panel.find({ text: 'Coder Pro' }))
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('opens verification URL via shell.openExternal on button press and renders request feed', async () => {
    const snap = makeSnapshot({
      bots: [SAMPLE_BOT],
      registration: {
        state: 'waiting',
        verificationUrl: 'https://open.feishu.cn/page/launcher?user_code=XYZ',
        expiresAt: NOW + 300_000,
        brand: 'feishu'
      },
      recentRequests: [
        {
          requestId: 'req_99',
          botId: 'bot_1',
          botName: 'Coder',
          kind: 'request',
          messageId: 'om_99',
          chatId: 'oc_12…3456',
          chatType: 'p2p',
          conversationKey: 'conv_99',
          targetBot: 'CoderBot',
          senderName: 'Yak',
          status: 'posted',
          outcome: 'completed',
          promptSummary: '跑一下单测',
          answerPreview: '全部通过',
          createdAt: NOW - 15_000,
          updatedAt: NOW - 10_000
        }
      ],
      stats: { ...makeSnapshot().stats, connectedBots: 1, totalBots: 1, totalRequests: 1, completed: 1 }
    })

    const host = mockHost({
      requests: { 'bridge.getSnapshot': () => snap },
      results: { 'shell.openExternal': { opened: true } }
    })

    panel = await mount(panelModule, { host, persisted: { plugin: { activeTab: 'add' } } })
    await panel.press({ role: 'button', text: '打开飞书授权页' })
    assert.equal(host.callsOf('shell.openExternal').length, 1)

    // Switch to requests tab and confirm request card renders.
    await panel.select({ label: '主视图' }, 'requests')
    assert.ok(panel.find({ text: '跑一下单测' }))
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('supports clearing secondary botRoutes via checkbox in edit mode without echoing plaintext URLs', async () => {
    const botWithExtraRoutes: BridgeSnapshot['bots'][number] = {
      ...SAMPLE_BOT,
      routes: [
        { name: 'CoderBot', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.local/…', isDefault: true },
        { name: 'ReviewBot', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.local/…', isDefault: false }
      ]
    }
    let snap = makeSnapshot({
      bots: [botWithExtraRoutes],
      stats: { ...makeSnapshot().stats, connectedBots: 1, totalBots: 1 }
    })
    const updates: UpdateBotInput[] = []

    const host = mockHost({
      requests: {
        'bridge.getSnapshot': () => snap,
        'bot.update': (input) => {
          updates.push(input)
          if (input.botRoutes === '') {
            snap = { ...snap, bots: [{ ...botWithExtraRoutes, routes: [botWithExtraRoutes.routes[0]] }] }
          }
          return snap
        }
      }
    })

    panel = await mount(panelModule, { host })
    await panel.press({ role: 'button', text: '编辑' })
    assert.ok(panel.find({ label: '清空已保存的次要路由' }))

    await panel.toggle({ label: '清空已保存的次要路由' })
    await panel.press({ role: 'button', text: '保存' })

    assert.equal(updates.length, 1)
    assert.equal(updates[0].botRoutes, '')
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })
})
