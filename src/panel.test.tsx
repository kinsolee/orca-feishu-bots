import { afterEach, assert, describe, mockHost, mount, test, type MockRequests, type TestPanel } from 'orca/testing'
import { makeTokenCounts, PRICING_TABLE_VERSION } from './core/pricing'
import * as panelModule from './panel'
import { OrcaBotPicker } from './panel/orca-bot-picker'
import { sceneLabel, treePrefixes } from './panel/request-feed'
import type { AddBotRouteInput, CreateBotInput, RemoveBotRouteInput, StartRegistrationInput, UpdateBotInput } from './protocol'
import type {
  BridgeSnapshot,
  ConversationDetail,
  DraftClearScope,
  PanelDraftState,
  RequestQueryInput,
  RequestSummary,
  StorageStats,
  UsageReportInput,
  UsageReportResult
} from './types'

const NOW = 1_765_000_000_000

function makeSnapshot(overrides: Partial<BridgeSnapshot> = {}): BridgeSnapshot {
  return {
    bots: [],
    localOrcaBots: [],
    knownWebhookBots: {},
    settings: { callbackPort: 0, requestTimeoutSec: 600, autoConnect: true, enableUsageAttribution: true },
    registration: { state: 'idle' },
    setup: {
      pluginDir: '/Users/demo/orca-feishu-bots',
      mcpBridgePath: '/Users/demo/orca-feishu-bots/scripts/mcp-bridge.ts',
      pluginDirSource: 'module',
      callbackUrl: 'http://127.0.0.1:41234',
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
      bindingsCount: 0,
      retainedRequests: 0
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

function createMockDraftHandlers(initial: PanelDraftState | null = null) {
  let state: PanelDraftState | null = initial ? structuredClone(initial) : null
  let saveCalls = 0
  const clearCalls: Array<DraftClearScope | undefined> = []

  const requests: Pick<MockRequests, 'draft.get' | 'draft.save' | 'draft.clear'> = {
    'draft.get': () => (state ? structuredClone(state) : null),
    'draft.save': (input) => {
      saveCalls++
      state = structuredClone(input)
      return { ok: true as const }
    },
    'draft.clear': (input) => {
      const scope = input?.scope ?? 'all'
      clearCalls.push(scope)
      if (!state || scope === 'all') {
        state = null
      } else {
        const next = structuredClone(state)
        if (scope === 'add') {
          delete next.addDraft
          delete next.addMode
        } else if (scope === 'edit') {
          delete next.editingBotId
          delete next.editDraft
        } else if (scope === 'import') {
          delete next.importJsonDraft
        } else if (scope === 'owner') {
          delete next.ownerNameDraft
          delete next.copyOwnerSource
        } else if (scope === 'route') {
          delete next.routeDraft
        }
        state = next
      }
      return { ok: true as const }
    }
  }

  return {
    requests,
    getState: () => state,
    getSaveCalls: () => saveCalls,
    getClearCalls: () => clearCalls
  }
}

let panel: TestPanel | undefined
afterEach(async () => {
  await panel?.unmount()
  panel = undefined
})

describe('Feishu Bots declarative panel (MECE 2-Tab + iOS Push/Pop IA)', () => {
  test('renders empty state, creates a bot via manual add form, and lands on detail view', async () => {
    let snap = makeSnapshot()
    let createdPayload: CreateBotInput | undefined
    const drafts = createMockDraftHandlers()

    const host = mockHost({
      requests: {
        ...drafts.requests,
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
    // Top bar has strictly 2 icon buttons (`+` and `⚙`), no duplicate text buttons.
    assert.ok(panel.find({ role: 'button', label: '添加机器人' }))
    assert.ok(panel.find({ role: 'button', label: '数据与连接工具' }))
    assert.equal(panel.find({ role: 'button', text: '备份 / 导入' }), null)
    assert.equal(panel.find({ role: 'button', label: '重连全部' }), null)

    await panel.press({ role: 'button', text: '手动接入' })
    await panel.type({ label: '机器人名称' }, 'OpsBot', { replace: true })
    await panel.type({ label: 'Feishu App ID' }, 'cli_ops_1', { replace: true })
    await panel.type({ label: 'Feishu App Secret' }, 'sec_ops_1', { replace: true })
    await panel.type({ label: '绑定 Orca Bot' }, 'OpsOrca', { replace: true })
    await panel.toggle({ label: '更多选项' })
    assert.equal(panel.valueOf({ label: /^Needs you/ }), 'off')
    await panel.select({ label: /^Needs you/ }, 'urgent-only')
    await panel.press({ role: 'button', text: '创建机器人' })
    assert.equal(createdPayload?.needsYouMode, 'urgent-only')
    assert.equal(createdPayload?.enableNeedsYou, true)

    assert.equal(createdPayload?.appId, 'cli_ops_1')
    assert.equal(createdPayload?.targetBot, 'OpsOrca')
    // Lands directly on the created bot's Detail view with `← 机器人` back navigation!
    assert.ok(panel.find({ role: 'button', text: '← 机器人' }))
    assert.ok(panel.find({ text: 'OpsBot' }))
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('enforces MECE 2-Tab root, max-1 status on BotList without App ID clutter, and layered Push/Pop detail & edit', async () => {
    let snap = makeSnapshot({
      bots: [SAMPLE_BOT],
      localOrcaBots: [{ id: 'orca-1', name: 'CoderBot', dirName: 'bot-1', agent: 'claude' },
        { id: 'orca-2', name: 'OtherBot', dirName: 'bot-2', agent: 'claude' }],
      stats: { ...makeSnapshot().stats, connectedBots: 1, totalBots: 1 }
    })
    const updates: UpdateBotInput[] = []
    const drafts = createMockDraftHandlers()

    const host = mockHost({
      requests: {
        ...drafts.requests,
        'bridge.getSnapshot': () => snap,
        'bot.update': (input) => {
          updates.push(input)
          snap = {
            ...snap,
            bots: [
              {
                ...SAMPLE_BOT,
                name: input.name ?? SAMPLE_BOT.name,
                groupReplyMode: input.groupReplyMode ?? SAMPLE_BOT.groupReplyMode,
                sessionMode: input.sessionMode ?? SAMPLE_BOT.sessionMode,
                groupWebhookConfigured: input.groupWebhookUrl !== undefined ? Boolean(input.groupWebhookUrl) : SAMPLE_BOT.groupWebhookConfigured,
                groupWebhookUrlPreview: input.groupWebhookUrl ? 'https://group.invalid/…' : '',
                fastWebhookConfigured: input.fastWebhookUrl !== undefined ? Boolean(input.fastWebhookUrl) : SAMPLE_BOT.fastWebhookConfigured,
                fastWebhookUrlPreview: input.fastWebhookUrl ? 'https://fast.orca.local/…' : ''
              }
            ]
          }
          return snap
        }
      }
    })

    panel = await mount(panelModule, { host })

    // Strictly 2 top-level tabs (`bots` and `activity`).
    const tabs = panel.findAll({ type: 'Tab' })
    assert.equal(tabs.length, 2)
    assert.equal(tabs[0].props.value, 'bots')
    assert.equal(tabs[1].props.value, 'activity')

    // BotList item shows `绑定 CoderBot · Claude`, never `cli_coder_1`, and only 1 Badge (`在线`), zero warning callouts!
    const listItem = panel.find({ type: 'ListItem', label: 'Coder' })
    assert.equal(listItem?.props.description, '绑定 CoderBot · Claude')
    assert.ok(!JSON.stringify(listItem).includes('cli_coder_1'))
    assert.equal(panel.findAll({ type: 'Callout' }).length, 0)

    // Push into Bot Detail
    await panel.press({ type: 'ListItem', label: 'Coder' })
    assert.ok(panel.find({ role: 'button', text: '← 机器人' }))
    assert.equal(panel.find({ label: '展示名称' }), null)
    // Summary KeyValue has exactly 5 concise rows; no refresh/delete icon buttons in Hero!
    const summaryKv = panel.find({ type: 'KeyValue', label: '机器人配置' })
    assert.equal((summaryKv?.props.items as unknown[] | undefined)?.length, 5)
    assert.equal(panel.find({ type: 'IconButton', label: '删除机器人' }), null)

    // Enter Edit route
    await panel.press({ role: 'button', text: '编辑' })
    assert.ok(panel.find({ label: '展示名称' }))
    // Duplicate secondary botRoutes textarea MUST NOT exist in Edit Form!
    assert.equal(panel.find({ label: /次要 \/.*路由/ }), null)
    assert.equal(panel.find({ label: '清空已保存的次要路由' }), null)

    // Cancel returns to Detail without calling bot.update
    await panel.press({ role: 'button', text: '← 取消' })
    assert.equal(panel.find({ label: '展示名称' }), null)
    assert.ok(panel.find({ role: 'button', text: '← 机器人' }))
    assert.equal(updates.length, 0)

    // Edit again, expand Advanced Options, change fields, and save
    await panel.press({ role: 'button', text: '编辑' })
    await panel.type({ label: '展示名称' }, 'Coder Pro', { replace: true })
    await panel.toggle({ label: '高级选项（群策略・会话模式・快路由）' })
    await panel.select({ label: '群聊回复模式' }, 'owner-dm')
    await panel.select({ label: 'Automation 会话模式' }, 'new')
    await panel.select({ label: /^Needs you/ }, 'urgent-only')
    await panel.type({ label: '群聊 Webhook URL（可选，留空保持不变）' }, 'https://group.invalid/test', { replace: true })
    await panel.type({ label: '轻量快模型 Webhook URL（可选，留空保持不变）' }, 'https://fast.orca.local/flash', { replace: true })
    await panel.press({ role: 'button', text: '保存' })

    assert.equal(updates.length, 1)
    assert.equal(updates[0].name, 'Coder Pro')
    assert.equal(updates[0].groupReplyMode, 'owner-dm')
    assert.equal(updates[0].sessionMode, 'new')
    assert.equal(updates[0].needsYouMode, 'urgent-only')
    assert.equal(updates[0].enableNeedsYou, true)
    assert.ok(panel.find({ text: /Needs you 决定卡片已关闭/ }))
    assert.equal(updates[0].groupWebhookUrl, 'https://group.invalid/test')
    assert.equal(updates[0].fastWebhookUrl, 'https://fast.orca.local/flash')
    assert.ok(panel.find({ text: 'Coder Pro' }))

    // Edit again and clear fastWebhookUrl via checkbox without echoing plaintext URL
    await panel.press({ role: 'button', text: '编辑' })
    if (!panel.find({ label: '清空已保存的轻量 Webhook URL' })) {
      await panel.toggle({ label: '高级选项（群策略・会话模式・快路由）' })
    }
    assert.ok(panel.find({ label: '清空已保存的轻量 Webhook URL' }))
    await panel.select({ label: '绑定 Orca Bot' }, 'OtherBot')
    assert.ok(panel.find({ text: /仍会沿用原群聊 Webhook/ }))
    await panel.toggle({ label: '清空已保存的群聊 Webhook URL' })
    assert.equal(panel.find({ text: /仍会沿用原群聊 Webhook/ }), null)
    await panel.toggle({ label: '清空已保存的轻量 Webhook URL' })
    await panel.press({ role: 'button', text: '保存' })
    assert.equal(updates.length, 2)
    assert.equal(updates[1].groupWebhookUrl, '')
    assert.equal(updates[1].fastWebhookUrl, '')

    // Bottom subtle delete button opens inline two-step confirmation
    await panel.press({ role: 'button', text: '删除机器人' })
    assert.ok(panel.find({ text: /确认删除「Coder Pro」及其密钥/ }))
    await panel.press({ role: 'button', text: '取消' })
    assert.equal(panel.find({ text: /确认删除「Coder Pro」及其密钥/ }), null)

    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('opens verification URL via shell.openExternal and migrates legacy requests tab to activity feed', async () => {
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
      stats: { ...makeSnapshot().stats, connectedBots: 1, totalBots: 1, totalRequests: 1, completed: 1, retainedRequests: 1 }
    })

    const drafts = createMockDraftHandlers()
    const host = mockHost({
      requests: { ...drafts.requests, 'bridge.getSnapshot': () => snap },
      results: { 'shell.openExternal': { opened: true } }
    })

    // Legacy persisted activeTab='requests' migrates seamlessly to 'activity'
    panel = await mount(panelModule, { host, persisted: { plugin: { activeTab: 'requests' } } })
    assert.ok(panel.find({ text: '跑一下单测' }))

    // Open transient Add subpage via top-bar `+` icon and open verification URL
    await panel.press({ role: 'button', label: '添加机器人' })
    await panel.press({ role: 'button', text: '打开飞书授权页' })
    assert.equal(host.callsOf('shell.openExternal').length, 1)

    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('supports config export, saveAs, import error/success feedback, and secretless bot UI inside Tools subpage', async () => {
    const importedBot: BridgeSnapshot['bots'][number] = {
      ...SAMPLE_BOT,
      id: 'bot_imported',
      name: 'ImportedBot',
      appId: 'cli_imported',
      hasAppSecret: false,
      connection: { state: 'offline', since: NOW, botInfoStatus: 'idle', botInfoRetryCount: 0 }
    }
    let snap = makeSnapshot({
      bots: [SAMPLE_BOT],
      stats: { ...makeSnapshot().stats, connectedBots: 1, totalBots: 1 }
    })
    const drafts = createMockDraftHandlers()
    const sampleExportJson = JSON.stringify(
      { schemaVersion: 1, exportedAt: '2026-12-08T00:00:00.000Z', includesAppSecrets: false, bots: [] },
      null,
      2
    )

    const host = mockHost({
      requests: {
        ...drafts.requests,
        'bridge.getSnapshot': () => snap,
        'config.export': () => ({
          backup: {
            schemaVersion: 1,
            exportedAt: '2026-12-08T00:00:00.000Z',
            includesAppSecrets: false,
            bots: []
          },
          json: sampleExportJson
        }),
        'config.import': ({ json }) => {
          if (json.includes('bad')) {
            throw new Error('JSON 格式无效，请检查内容是否完整')
          }
          snap = makeSnapshot({
            bots: [SAMPLE_BOT, importedBot],
            stats: { ...snap.stats, connectedBots: 1, totalBots: 2 }
          })
          return { added: 1, updated: 1, needsAppSecret: 1, totalImported: 2, snapshot: snap }
        }
      },
      results: { 'files.saveAs': { status: 'saved' } }
    })

    panel = await mount(panelModule, { host })

    // Open transient Tools subpage via top-bar `⚙` icon
    await panel.press({ role: 'button', label: '数据与连接工具' })
    assert.ok(panel.find({ text: /不含 App Secret/ }))

    // Export JSON and trigger saveAs
    await panel.press({ role: 'button', text: '生成备份 JSON' })
    assert.ok(panel.find({ type: 'CodeView' }))
    await panel.press({ role: 'button', text: '保存文件' })
    assert.equal(host.callsOf('files.saveAs').length, 1)

    // Invalid import shows inline error without losing draft
    await panel.type({ label: '粘贴备份 JSON' }, '{bad', { replace: true })
    await panel.press({ role: 'button', text: '导入配置' })
    assert.ok(panel.find({ text: /JSON 格式无效/ }))
    assert.equal(panel.valueOf({ label: '粘贴备份 JSON' }), '{bad')

    // Valid import shows inline summary and clears draft
    await panel.type({ label: '粘贴备份 JSON' }, '{"schemaVersion":1,"includesAppSecrets":false,"bots":[]}', {
      replace: true
    })
    await panel.press({ role: 'button', text: '导入配置' })
    assert.ok(panel.find({ text: /新增 1 个，更新 1 个.*1 个待补填 App Secret/ }))
    assert.equal(panel.valueOf({ label: '粘贴备份 JSON' }), '')

    // Navigate back to bots list -> shows exception summary callout + ImportedBot with `待补 Secret`
    await panel.press({ role: 'button', text: '查看机器人' })
    assert.ok(panel.find({ text: /「ImportedBot」待补 Secret/ }))
    await panel.press({ type: 'ListItem', label: 'ImportedBot' })
    assert.ok(panel.find({ text: /待补填 App Secret/ }))
    const connectBtn = panel.find({ role: 'button', text: '连接' })
    assert.equal(connectBtn?.disabled, true)
    await panel.press({ role: 'button', text: '补填 Secret' })
    assert.ok(panel.find({ label: /App Secret/ }))

    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('shows the restored delivery selector even when it is the only add draft change', async () => {
    const drafts = createMockDraftHandlers()
    const makeHost = () => mockHost({ requests: { ...drafts.requests, 'bridge.getSnapshot': () => makeSnapshot() } })
    panel = await mount(panelModule, { host: makeHost() })
    await panel.press({ role: 'button', text: '手动接入' })
    await panel.toggle({ label: '更多选项' })
    await panel.select({ label: /^Needs you/ }, 'urgent-only')
    await panel.unmount()

    panel = await mount(panelModule, { host: makeHost() })
    assert.ok(panel.find({ text: '已恢复未保存草稿' }))
    assert.equal(panel.valueOf({ label: /^Needs you/ }), 'urgent-only')
  })

  test('preserves manual add form draft across panel unmount/remount and clears on reset', async () => {
    const snap = makeSnapshot()
    const drafts = createMockDraftHandlers()
    const makeHost = () =>
      mockHost({
        requests: {
          ...drafts.requests,
          'bridge.getSnapshot': () => snap
        }
      })

    panel = await mount(panelModule, { host: makeHost() })
    await panel.press({ role: 'button', text: '手动接入' })
    await panel.type({ label: '机器人名称' }, 'DeployBot', { replace: true })
    await panel.type({ label: 'Feishu App ID' }, 'cli_deploy_99', { replace: true })
    await panel.type({ label: 'Feishu App Secret' }, 'sec_in_progress_99', { replace: true })
    await panel.type({ label: '绑定 Orca Bot' }, 'DeployOrca', { replace: true })
    await panel.toggle({ label: '更多选项' })
    await panel.type({ label: '自定义 Webhook URL（覆盖复用）' }, 'https://hooks.orca.local/deploy', { replace: true })
    await panel.unmount()

    // Remount fresh panel instance: automatically re-enters add route with draft intact!
    panel = await mount(panelModule, { host: makeHost() })
    assert.equal(panel.valueOf({ label: '机器人名称' }), 'DeployBot')
    assert.equal(panel.valueOf({ label: 'Feishu App ID' }), 'cli_deploy_99')
    assert.equal(panel.valueOf({ label: 'Feishu App Secret' }), 'sec_in_progress_99')
    assert.equal(panel.valueOf({ label: '绑定 Orca Bot' }), 'DeployOrca')
    assert.equal(panel.valueOf({ label: '自定义 Webhook URL（覆盖复用）' }), 'https://hooks.orca.local/deploy')
    assert.ok(panel.find({ text: '已恢复未保存草稿' }))

    await panel.press({ role: 'button', text: '重置' })
    assert.equal(panel.valueOf({ label: '机器人名称' }), '')
    await panel.unmount()

    panel = await mount(panelModule, { host: makeHost() })
    assert.equal(drafts.getState()?.addDraft, undefined)
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('preserves edit form and import draft across unmount/remount and clears on cancel', async () => {
    const snap = makeSnapshot({
      bots: [{ ...SAMPLE_BOT, enableNeedsYou: true }],
      stats: { ...makeSnapshot().stats, connectedBots: 1, totalBots: 1 }
    })
    const drafts = createMockDraftHandlers()
    const makeHost = () =>
      mockHost({
        requests: {
          ...drafts.requests,
          'bridge.getSnapshot': () => snap
        }
      })

    panel = await mount(panelModule, { host: makeHost() })
    await panel.press({ type: 'ListItem', label: 'Coder' })
    await panel.press({ role: 'button', text: '编辑' })
    await panel.type({ label: '展示名称' }, 'Coder Unsaved', { replace: true })
    await panel.toggle({ label: '高级选项（群策略・会话模式・快路由）' })
    await panel.type({ label: '白名单群 Chat ID（逗号或换行分隔）' }, 'oc_grp_1\noc_grp_2', { replace: true })
    await panel.select({ label: '群聊回复模式' }, 'owner-dm')
    assert.equal(panel.valueOf({ label: /^Needs you/ }), 'all')
    await panel.select({ label: /^Needs you/ }, 'urgent-only')
    await panel.unmount()

    panel = await mount(panelModule, { host: makeHost() })
    assert.ok(panel.find({ text: '已恢复未保存草稿' }))
    assert.equal(panel.valueOf({ label: '展示名称' }), 'Coder Unsaved')
    await panel.toggle({ label: '高级选项（群策略・会话模式・快路由）' })
    assert.equal(panel.valueOf({ label: '白名单群 Chat ID（逗号或换行分隔）' }), 'oc_grp_1\noc_grp_2')
    assert.equal(panel.valueOf({ label: '群聊回复模式' }), 'owner-dm')
    assert.equal(panel.valueOf({ label: /^Needs you/ }), 'urgent-only')

    await panel.press({ role: 'button', text: '← 取消' })
    assert.equal(panel.find({ label: '展示名称' }), null)
    await panel.unmount()

    panel = await mount(panelModule, { host: makeHost() })
    assert.equal(panel.find({ label: '展示名称' }), null)

    // Import draft inside Tools subpage persists across unmount/remount
    await panel.press({ role: 'button', label: '数据与连接工具' })
    await panel.type({ label: '粘贴备份 JSON' }, '{"schemaVersion":1,"partial":true}', { replace: true })
    await panel.unmount()

    panel = await mount(panelModule, { host: makeHost() })
    assert.equal(panel.valueOf({ label: '粘贴备份 JSON' }), '{"schemaVersion":1,"partial":true}')
    await panel.press({ role: 'button', text: '清空' })
    assert.equal(panel.valueOf({ label: '粘贴备份 JSON' }), '')
    await panel.unmount()

    panel = await mount(panelModule, { host: makeHost() })
    assert.equal(panel.find({ label: '粘贴备份 JSON' }), null)
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('clears ownerNameDraft and copyOwnerSource when switching between bots (P2 #2)', async () => {
    const secondBot: BridgeSnapshot['bots'][number] = {
      ...SAMPLE_BOT,
      id: 'bot_2',
      name: 'Reviewer',
      appId: 'cli_reviewer_2',
      targetBot: 'ReviewBot',
      ownerStatus: 'unpaired',
      ownerPairing: {}
    }
    const snap = makeSnapshot({
      bots: [SAMPLE_BOT, secondBot],
      stats: { ...makeSnapshot().stats, connectedBots: 2, totalBots: 2 }
    })
    const drafts = createMockDraftHandlers()
    const makeHost = () =>
      mockHost({
        requests: {
          ...drafts.requests,
          'bridge.getSnapshot': () => snap
        }
      })

    panel = await mount(panelModule, { host: makeHost() })
    await panel.press({ type: 'ListItem', label: 'Coder' })
    await panel.toggle({ label: '访问与认主' })
    await panel.type({ label: 'Owner 称呼' }, 'TempAliasForBot1', { replace: true })
    assert.equal(panel.valueOf({ label: 'Owner 称呼' }), 'TempAliasForBot1')

    await panel.press({ role: 'button', text: '← 机器人' })
    await panel.press({ type: 'ListItem', label: 'Reviewer' })
    assert.ok(drafts.getClearCalls().includes('owner'))
    assert.equal(drafts.getState()?.ownerNameDraft, undefined)
    assert.equal(drafts.getState()?.copyOwnerSource, undefined)

    await panel.select({ label: '复用同租户 Owner' }, 'bot_1')
    assert.equal(drafts.getState()?.copyOwnerSource, 'bot_1')
    await panel.press({ role: 'button', text: '← 机器人' })
    await panel.press({ type: 'ListItem', label: 'Coder' })
    assert.equal(drafts.getState()?.copyOwnerSource, undefined)
    assert.equal(drafts.getState()?.ownerNameDraft, undefined)

    await panel.toggle({ label: '访问与认主' })
    assert.equal(panel.valueOf({ label: 'Owner 称呼' }), '')
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('flushes trailing dirty draft during unmount dispose while an earlier draft.save is in flight (P2 #3)', async () => {
    const snap = makeSnapshot()
    const holder: { state: PanelDraftState | null; releaseBlocked?: () => void; saveCount: number } = {
      state: null,
      saveCount: 0
    }

    const makeHost = () =>
      mockHost({
        requests: {
          'bridge.getSnapshot': () => snap,
          'draft.get': () => (holder.state ? structuredClone(holder.state) : null),
          'draft.save': async (input) => {
            holder.saveCount++
            holder.state = structuredClone(input)
            if (holder.saveCount === 2) {
              await new Promise<void>((resolve) => {
                holder.releaseBlocked = resolve
              })
            }
            return { ok: true as const }
          },
          'draft.clear': () => {
            holder.state = null
            return { ok: true as const }
          }
        }
      })

    panel = await mount(panelModule, { host: makeHost() })
    await panel.press({ role: 'button', text: '手动接入' })
    assert.equal(holder.saveCount, 1)

    const firstTypePromise = panel.type({ label: '机器人名称' }, 'A')
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(holder.saveCount, 2)

    const trailingTypePromise = panel.type({ label: '机器人名称' }, 'B')
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(holder.saveCount, 2)

    const unmountPromise = panel.unmount()
    holder.releaseBlocked?.()
    await Promise.all([firstTypePromise, trailingTypePromise, unmountPromise])

    assert.equal(holder.saveCount, 3)
    assert.equal(holder.state?.addDraft?.name, 'AB')

    panel = await mount(panelModule, { host: makeHost() })
    assert.equal(panel.valueOf({ label: '机器人名称' }), 'AB')
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('selects local Orca bots via dropdown, auto-reuses known webhook, preserves override in 更多选项, and refreshes cleanly', async () => {
    const localBots = [
      { id: 'orca-dev', name: '开发专家', dirName: 'bot-8', agent: 'antigravity' },
      { id: 'orca-prod', name: '产品专家', dirName: 'bot-3', agent: 'claude' }
    ]
    let snap = makeSnapshot({
      bots: [SAMPLE_BOT],
      localOrcaBots: localBots,
      knownWebhookBots: {
        开发专家: { botName: '开发专家', sourceLabel: 'DevBot', maskedUrl: 'https://hooks.orca.local/…' }
      },
      stats: { ...makeSnapshot().stats, connectedBots: 1, totalBots: 1 }
    })
    const createdPayloads: CreateBotInput[] = []
    const regPayloads: StartRegistrationInput[] = []
    let refreshCount = 0
    const drafts = createMockDraftHandlers()

    const host = mockHost({
      requests: {
        ...drafts.requests,
        'bridge.getSnapshot': () => snap,
        'orcaBots.refresh': () => {
          refreshCount++
          snap = {
            ...snap,
            localOrcaBots: [
              ...localBots,
              { id: 'orca-ops', name: '运维小助手', dirName: 'bot-4', agent: 'antigravity' }
            ]
          }
          return snap
        },
        'bot.create': (input) => {
          createdPayloads.push(input)
          return snap
        },
        'registration.start': (input) => {
          regPayloads.push(input)
          return { state: 'idle' as const }
        }
      }
    })

    panel = await mount(panelModule, { host })
    await panel.press({ role: 'button', label: '添加机器人' })

    const oneClickSelect = panel.find({ type: 'Select', label: '绑定 Orca Bot' })
    assert.deepEqual(oneClickSelect?.props.options, [
      { value: '开发专家', label: '开发专家 · Antigravity · 可复用 Webhook' },
      { value: '产品专家', label: '产品专家 · Claude' },
      { value: '__custom__', label: '自定义输入…' }
    ])

    await panel.select({ label: '绑定 Orca Bot' }, '开发专家')
    assert.equal(panel.find({ type: 'Image' })?.props.src, 'assets/agents/antigravity.png')
    const reuseHint = panel.find({
      type: 'Text',
      text: '✓ 已匹配「开发专家」保存的 Webhook URL（来自 DevBot · https://hooks.orca.local/…），留空提交即可自动复用；填写新 URL 则覆盖'
    })
    assert.ok(reuseHint)
    await panel.press({ role: 'button', text: '生成飞书创建链接' })
    assert.equal(regPayloads.length, 1)
    assert.equal(regPayloads[0].needsYouMode, 'off')
    assert.equal(regPayloads[0].reuseWebhookFromBot, '开发专家')

    await panel.press({ role: 'button', text: '手动接入' })
    await panel.type({ label: '机器人名称' }, 'CustomDev', { replace: true })
    await panel.type({ label: 'Feishu App ID' }, 'cli_custom_dev', { replace: true })
    await panel.type({ label: 'Feishu App Secret' }, 'sec_custom_dev', { replace: true })
    await panel.toggle({ label: '更多选项' })
    await panel.type({ label: '自定义 Webhook URL（覆盖复用）' }, 'https://hooks.orca.local/manual-override', { replace: true })
    assert.equal(panel.find({ text: /已匹配「.*」保存的 Webhook URL/ }), null)

    await panel.select({ label: '绑定 Orca Bot' }, '产品专家')
    assert.equal(panel.find({ type: 'Image' })?.props.src, 'assets/agents/claude.png')
    await panel.select({ label: '绑定 Orca Bot' }, '开发专家')
    assert.equal(panel.valueOf({ label: '自定义 Webhook URL（覆盖复用）' }), 'https://hooks.orca.local/manual-override')

    await panel.press({ role: 'button', label: '刷新本地 Orca Bot 列表' })
    assert.equal(refreshCount, 1)

    await panel.press({ role: 'button', text: '创建机器人' })
    assert.equal(createdPayloads.length, 1)
    assert.equal(createdPayloads[0].webhookUrl, 'https://hooks.orca.local/manual-override')
    assert.equal(createdPayloads[0].reuseWebhookFromBot, undefined)
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('supports edit-bot webhook reuse, secondary route add/remove in 多 Bot 路由, and custom fallback persistence', async () => {
    const localBots = [
      { id: 'orca-dev', name: '开发专家', dirName: 'bot-8', agent: 'antigravity' },
      { id: 'orca-review', name: 'ReviewBot', dirName: 'review', agent: 'claude' }
    ]
    let snap = makeSnapshot({
      bots: [SAMPLE_BOT],
      localOrcaBots: localBots,
      knownWebhookBots: {
        开发专家: { botName: '开发专家', sourceLabel: 'DevFeishu', maskedUrl: 'https://hooks.orca.local/…' },
        ReviewBot: { botName: 'ReviewBot', sourceLabel: 'ReviewFeishu', maskedUrl: 'https://hooks.orca.local/…' }
      },
      stats: { ...makeSnapshot().stats, connectedBots: 1, totalBots: 1 }
    })
    const updates: UpdateBotInput[] = []
    const addedRoutes: AddBotRouteInput[] = []
    const removedRoutes: RemoveBotRouteInput[] = []
    const drafts = createMockDraftHandlers()

    const makeHost = () =>
      mockHost({
        requests: {
          ...drafts.requests,
          'bridge.getSnapshot': () => snap,
          'bot.update': (input) => {
            updates.push(input)
            snap = { ...snap, bots: [{ ...snap.bots[0], targetBot: input.targetBot ?? snap.bots[0].targetBot }] }
            return snap
          },
          'bot.addRoute': (input) => {
            addedRoutes.push(input)
            snap = {
              ...snap,
              bots: [
                {
                  ...snap.bots[0],
                  routes: [
                    ...snap.bots[0].routes,
                    { name: input.routeName, webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.local/…', isDefault: false }
                  ]
                }
              ]
            }
            return snap
          },
          'bot.removeRoute': (input) => {
            removedRoutes.push(input)
            snap = {
              ...snap,
              bots: [{ ...snap.bots[0], routes: snap.bots[0].routes.filter((r) => r.name !== input.routeName) }]
            }
            return snap
          }
        }
      })

    panel = await mount(panelModule, { host: makeHost() })
    await panel.press({ type: 'ListItem', label: 'Coder' })
    await panel.press({ role: 'button', text: '编辑' })
    assert.equal(panel.valueOf({ label: '自定义 Orca Bot 名称' }), 'CoderBot')
    await panel.select({ label: '绑定 Orca Bot' }, '开发专家')
    await panel.press({ role: 'button', text: '保存' })
    assert.equal(updates[0].targetBot, '开发专家')
    assert.equal(updates[0].reuseWebhookFromBot, '开发专家')

    // Secondary routes exclusively managed in `多 Bot 路由` collapsible
    await panel.toggle({ label: '多 Bot 路由' })
    await panel.select({ label: '次要路由 Orca Bot' }, 'ReviewBot')
    assert.ok(panel.find({ type: 'Text', text: /✓ 已匹配「ReviewBot」保存的 Webhook URL/ }))

    // Unmount & remount preserves route draft and restores Detail view with `多 Bot 路由` open
    await panel.unmount()
    panel = await mount(panelModule, { host: makeHost() })
    assert.ok(panel.find({ type: 'Text', text: /✓ 已匹配「ReviewBot」保存的 Webhook URL/ }))

    await panel.press({ role: 'button', text: '添加路由' })
    assert.equal(addedRoutes.length, 1)
    assert.equal(addedRoutes[0].routeName, 'ReviewBot')
    assert.equal(addedRoutes[0].reuseWebhookFromBot, 'ReviewBot')

    await panel.press({ role: 'button', label: '删除次要路由 ReviewBot' })
    assert.equal(removedRoutes.length, 1)
    assert.equal(removedRoutes[0].routeName, 'ReviewBot')
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('renders OrcaBotPicker option labels and platform icon fallbacks cleanly without knownWebhookBots', async () => {
    const localBots = [
      { id: 'b1', name: 'CodexRunner', dirName: 'b1', agent: 'codex' },
      { id: 'b2', name: 'GeminiHelper', dirName: 'b2', agent: 'gemini' },
      { id: 'b3', name: 'OpenCodeBot', dirName: 'b3', agent: 'opencode' },
      { id: 'b4', name: 'PlainBot', dirName: 'b4' }
    ]

    panel = await mount(() => (
      <OrcaBotPicker
        label="绑定 Orca Bot"
        value="PlainBot"
        customMode={false}
        localOrcaBots={localBots}
        onChange={() => {}}
        onRefresh={() => {}}
      />
    ))

    const selectEl = panel.find({ type: 'Select', label: '绑定 Orca Bot' })
    assert.deepEqual(selectEl?.props.options, [
      { value: 'CodexRunner', label: 'CodexRunner · Codex' },
      { value: 'GeminiHelper', label: 'GeminiHelper · Gemini' },
      { value: 'OpenCodeBot', label: 'OpenCodeBot · OpenCode' },
      { value: 'PlainBot', label: 'PlainBot' },
      { value: '__custom__', label: '自定义输入…' }
    ])
    assert.equal(panel.find({ type: 'Image' })?.props.src, 'assets/agents/default.png')
    assert.deepEqual(panel.errors, [])
  })

  test('checks primaryRouteConfigured when only secondary routes have URLs', async () => {
    const secondaryOnlyBot: BridgeSnapshot['bots'][number] = {
      ...SAMPLE_BOT,
      webhookConfigured: true,
      webhookUrlPreview: '',
      routes: [
        { name: 'CoderBot', webhookConfigured: false, webhookUrlPreview: '', isDefault: true },
        { name: 'ReviewBot', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.local/…', isDefault: false }
      ]
    }
    const snap = makeSnapshot({
      bots: [secondaryOnlyBot],
      stats: { ...makeSnapshot().stats, connectedBots: 1, totalBots: 1 }
    })
    const host = mockHost({
      requests: { ...createMockDraftHandlers().requests, 'bridge.getSnapshot': () => snap }
    })

    panel = await mount(panelModule, { host })
    await panel.press({ type: 'ListItem', label: 'Coder' })
    await panel.press({ role: 'button', text: '编辑' })
    assert.equal(panel.find({ label: '清空已保存的 Webhook URL' }), null)
    assert.deepEqual(panel.errors, [])
  })

  test('renders Activity Tab RequestFeed filters, full-chain usage breakdown, and UsageView stats with refresh', async () => {
    const req1: RequestSummary = {
      requestId: 'req_u1',
      botId: 'bot_1',
      botName: 'Coder',
      kind: 'request',
      messageId: 'om_u1',
      chatId: 'oc_12…3456',
      chatType: 'p2p',
      conversationKey: 'conv_u1',
      targetBot: 'CoderBot',
      senderName: 'Yak',
      status: 'posted',
      outcome: 'completed',
      promptSummary: '重构认证模块',
      answerPreview: '已完成重构',
      createdAt: NOW - 10_000,
      updatedAt: NOW - 5_000,
      usage: {
        primary: makeTokenCounts({ input: 2000, output: 500, cacheRead: 1000 }),
        downstream: makeTokenCounts({ input: 1000, output: 200 }),
        total: makeTokenCounts({ input: 3000, output: 700, cacheRead: 1000 }),
        byModel: [
          { model: 'claude-sonnet-4-5', tokens: makeTokenCounts({ input: 2000, output: 500, cacheRead: 1000 }), costUsd: 0.0138, pricingStatus: 'priced' },
          { model: 'gemini-4-neon', tokens: makeTokenCounts({ input: 1000, output: 200 }), costUsd: null, pricingStatus: 'unpriced' }
        ],
        nodes: [
          { role: 'primary', name: 'CoderBot', model: 'claude-sonnet-4-5', tokens: makeTokenCounts({ input: 2000, output: 500, cacheRead: 1000 }), costUsd: 0.0138, pricingStatus: 'priced' },
          { role: 'worker', name: 'worker:abcd', model: 'gemini-4-neon', tokens: makeTokenCounts({ input: 1000, output: 200 }), costUsd: null, pricingStatus: 'unpriced' },
          { role: 'worker', name: 'remote:xyz', tokens: makeTokenCounts({}), costUsd: 0, pricingStatus: 'priced', isRemote: true, unattributed: true }
        ],
        costUsd: 0.0138,
        hasUnpricedModels: true,
        unpricedTokens: 1200,
        pricingVersion: PRICING_TABLE_VERSION,
        unattributedCount: 1,
        remoteNodes: 1,
        attributedAt: NOW,
        status: 'partial'
      }
    }
    const req2: RequestSummary = {
      requestId: 'req_u2',
      botId: 'bot_1',
      botName: 'Coder',
      kind: 'request',
      messageId: 'om_u2',
      chatId: 'oc_grp_1',
      chatType: 'group',
      conversationKey: 'conv_u2',
      targetBot: 'CoderBot',
      senderName: 'Yak',
      status: 'posted',
      outcome: 'timeout',
      repliedToOwnerDm: true,
      promptSummary: '排查生产告警',
      errorMessage: '等待回调超时',
      createdAt: NOW - 60_000,
      updatedAt: NOW - 50_000
    }

    const snap = makeSnapshot({
      bots: [SAMPLE_BOT],
      recentRequests: [req1, req2],
      stats: { ...makeSnapshot().stats, connectedBots: 1, totalBots: 1, totalRequests: 2, completed: 1, failedOrTimeout: 1, retainedRequests: 2 }
    })

    const queryCalls: RequestQueryInput[] = []
    const reportCalls: UsageReportInput[] = []
    let refreshCalls = 0

    const sampleStorage: StorageStats = {
      requestCount: 2,
      activeRequestCount: 0,
      compactedRequestCount: 0,
      requestsBytes: 4096,
      rollupDays: 2,
      rollupBuckets: 3,
      rollupBytes: 1024,
      dedupeCount: 2,
      dedupeBytes: 128,
      bindingsCount: 2,
      bindingsBytes: 512,
      totalBytes: 5760
    }

    const sampleReport: UsageReportResult = {
      pricingVersion: PRICING_TABLE_VERSION,
      currency: 'USD',
      totals: {
        requests: 2,
        completed: 1,
        failedOrTimeout: 1,
        notifications: 0,
        tokens: makeTokenCounts({ input: 3000, output: 700, cacheRead: 1000 }),
        primaryTokens: 3500,
        downstreamTokens: 1200,
        costUsd: 0.0138,
        unpricedTokens: 1200,
        hasUnpricedModels: true
      },
      byBot: [{ key: 'bot_1', label: 'Coder', requests: 2, completed: 1, failedOrTimeout: 1, totalTokens: 4700, primaryTokens: 3500, downstreamTokens: 1200, costUsd: 0.0138, unpricedTokens: 1200, hasUnpricedModels: true }],
      byTargetBot: [{ key: 'coderbot', label: 'CoderBot', requests: 2, completed: 1, failedOrTimeout: 1, totalTokens: 4700, primaryTokens: 3500, downstreamTokens: 1200, costUsd: 0.0138, unpricedTokens: 1200, hasUnpricedModels: true }],
      byScene: [{ key: 'p2p', label: '私聊', requests: 1, completed: 1, failedOrTimeout: 0, totalTokens: 4700, primaryTokens: 3500, downstreamTokens: 1200, costUsd: 0.0138, unpricedTokens: 1200, hasUnpricedModels: true }],
      byModel: [{ key: 'claude-sonnet-4-5', label: 'claude-sonnet-4-5', requests: 1, completed: 1, failedOrTimeout: 0, totalTokens: 3500, primaryTokens: 3500, downstreamTokens: 0, costUsd: 0.0138, unpricedTokens: 0, hasUnpricedModels: false }],
      byDay: [{ date: '2026-12-09', requests: 2, totalTokens: 4700, primaryTokens: 3500, downstreamTokens: 1200, costUsd: 0.0138, unpricedTokens: 1200, hasUnpricedModels: true }],
      storage: sampleStorage
    }

    const host = mockHost({
      requests: {
        ...createMockDraftHandlers().requests,
        'bridge.getSnapshot': () => snap,
        'requests.query': (input) => {
          queryCalls.push(input)
          const filtered = [req1, req2].filter((r) => {
            if (input.scene === 'group-owner-dm') return Boolean(r.repliedToOwnerDm)
            if (input.keyword && !r.promptSummary.includes(input.keyword)) return false
            return true
          })
          return {
            items: filtered,
            total: filtered.length,
            hasMore: false,
            summary: {
              count: filtered.length,
              totalTokens: filtered.reduce((s, r) => s + (r.usage?.total.total ?? 0), 0),
              primaryTokens: filtered.reduce((s, r) => s + (r.usage?.primary.total ?? 0), 0),
              downstreamTokens: filtered.reduce((s, r) => s + (r.usage?.downstream.total ?? 0), 0),
              costUsd: 0.0138,
              hasUnpricedModels: true,
              unattributedCount: 1
            }
          }
        },
        'usage.report': (input) => {
          reportCalls.push(input)
          return sampleReport
        },
        'usage.refresh': () => {
          refreshCalls++
          return { updated: 1, scanned: 2, report: sampleReport, snapshot: snap }
        }
      }
    })

    panel = await mount(panelModule, { host })
    await panel.select({ label: '主视图' }, 'activity')
    assert.ok(queryCalls.length >= 1)
    assert.ok(panel.find({ text: '重构认证模块' }))
    assert.ok(panel.find({ text: /共 2 条/ }))

    // Expand full-chain usage breakdown on req1
    await panel.toggle({ label: /用量拆解 · 4.7K tok/ })
    assert.ok(panel.find({ text: /Worker · worker:abcd/ }))
    assert.ok(panel.find({ text: /含 1 个远端或无本地日志子节点未计入/ }))

    // Filter by scene `group-owner-dm`
    await panel.select({ label: '会话场景' }, 'group-owner-dm')
    assert.equal(queryCalls[queryCalls.length - 1].scene, 'group-owner-dm')
    assert.ok(panel.find({ text: '排查生产告警' }))
    assert.equal(panel.find({ text: '重构认证模块' }), null)

    // Switch to `用量统计` segmented sub-view inside Activity tab
    await panel.press({ role: 'button', text: '用量统计' })
    assert.ok(reportCalls.length >= 1)
    assert.ok(panel.find({ type: 'Card', label: '核心汇总' }))
    assert.ok(panel.find({ type: 'Card', label: '按机器人汇总' }))
    assert.ok(panel.find({ type: 'Card', label: '按天趋势' }))

    // Switch time range to 30d & click 刷新补算
    await panel.press({ role: 'button', text: '近 30 天' })
    assert.equal(reportCalls[reportCalls.length - 1].timeRange, '30d')
    await panel.press({ role: 'button', text: '刷新补算' })
    assert.equal(refreshCalls, 1)
    assert.ok(panel.find({ text: /已刷新补算：更新 1\/2 条/ }))

    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('executes history compact, prune, and clear with inline two-step confirmation inside Tools subpage', async () => {
    const snap = makeSnapshot({
      bots: [SAMPLE_BOT],
      stats: { ...makeSnapshot().stats, connectedBots: 1, totalBots: 1, retainedRequests: 10 }
    })
    let storage: StorageStats = {
      requestCount: 10,
      activeRequestCount: 0,
      compactedRequestCount: 0,
      requestsBytes: 12_000,
      rollupDays: 5,
      rollupBuckets: 8,
      rollupBytes: 2_000,
      dedupeCount: 10,
      dedupeBytes: 400,
      bindingsCount: 3,
      bindingsBytes: 600,
      totalBytes: 15_000
    }
    let compactCalls = 0
    const pruneCalls: string[] = []
    let clearCalls = 0
    let reconnectCalls = 0

    const host = mockHost({
      requests: {
        ...createMockDraftHandlers().requests,
        'bridge.getSnapshot': () => snap,
        'history.stats': () => storage,
        'bot.reconnect': () => { reconnectCalls++; return snap },
        'history.compact': () => {
          compactCalls++
          storage = { ...storage, compactedRequestCount: 10, requestsBytes: 4000, totalBytes: 7000 }
          return { beforeCount: 10, afterCount: 10, beforeBytes: 15_000, afterBytes: 7000, freedBytes: 8000, affectedCount: 10, storage, snapshot: snap }
        },
        'history.prune': ({ retention }) => {
          pruneCalls.push(retention)
          storage = { ...storage, requestCount: 4, requestsBytes: 1600, totalBytes: 4600 }
          return { beforeCount: 10, afterCount: 4, beforeBytes: 7000, afterBytes: 4600, freedBytes: 2400, affectedCount: 6, storage, snapshot: snap }
        },
        'history.clear': () => {
          clearCalls++
          storage = { ...storage, requestCount: 0, compactedRequestCount: 0, requestsBytes: 0, rollupDays: 0, rollupBuckets: 0, rollupBytes: 0, dedupeCount: 0, dedupeBytes: 0, totalBytes: 600 }
          return { beforeCount: 4, afterCount: 0, beforeBytes: 4600, afterBytes: 600, freedBytes: 4000, affectedCount: 12, storage, snapshot: snap }
        }
      }
    })

    panel = await mount(panelModule, { host })
    await panel.press({ role: 'button', label: '数据与连接工具' })
    assert.ok(panel.find({ type: 'Card', label: '历史记录压缩与清理' }))

    // Reconnect all moved into Tools subpage
    await panel.press({ role: 'button', text: '重连全部机器人' })
    assert.equal(reconnectCalls, 1)

    // Compact with two-step confirm
    await panel.press({ role: 'button', text: '压缩归档旧明细' })
    assert.equal(compactCalls, 0) // Must NOT run before confirmation!
    await panel.press({ role: 'button', text: '确认压缩' })
    assert.equal(compactCalls, 1)
    assert.ok(panel.find({ text: /压缩历史明细完成/ }))

    // Prune 7d with two-step confirm
    await panel.press({ role: 'button', text: '清理 7 天前' })
    await panel.press({ role: 'button', text: '确认清理' })
    assert.deepEqual(pruneCalls, ['7d'])
    assert.ok(panel.find({ text: /按天统计账本已保留/ }))

    // Clear all with two-step confirm
    await panel.press({ role: 'button', text: '清空历史与统计' })
    await panel.press({ role: 'button', text: '确认清空' })
    assert.equal(clearCalls, 1)
    assert.ok(panel.find({ text: /机器人配置与 Owner 认主不受影响/ }))

    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('shows clean disabled state in Activity/Usage views and toggles enableUsageAttribution in Tools subpage', async () => {
    let snap = makeSnapshot({
      bots: [SAMPLE_BOT],
      settings: { callbackPort: 0, requestTimeoutSec: 600, autoConnect: true, enableUsageAttribution: false },
      stats: { ...makeSnapshot().stats, connectedBots: 1, totalBots: 1 }
    })
    const emptyReport: UsageReportResult = {
      pricingVersion: PRICING_TABLE_VERSION,
      currency: 'USD',
      totals: {
        requests: 0,
        completed: 0,
        failedOrTimeout: 0,
        notifications: 0,
        tokens: makeTokenCounts({}),
        primaryTokens: 0,
        downstreamTokens: 0,
        costUsd: 0,
        unpricedTokens: 0,
        hasUnpricedModels: false
      },
      byBot: [],
      byTargetBot: [],
      byScene: [],
      byModel: [],
      byDay: [],
      storage: {
        requestCount: 0,
        activeRequestCount: 0,
        compactedRequestCount: 0,
        requestsBytes: 0,
        rollupDays: 0,
        rollupBuckets: 0,
        rollupBytes: 0,
        dedupeCount: 0,
        dedupeBytes: 0,
        bindingsCount: 0,
        bindingsBytes: 0,
        totalBytes: 0
      }
    }
    const toggleCalls: boolean[] = []
    let refreshCalls = 0

    const host = mockHost({
      requests: {
        ...createMockDraftHandlers().requests,
        'bridge.getSnapshot': () => snap,
        'requests.query': () => ({
          items: [],
          total: 0,
          hasMore: false,
          summary: { count: 0, totalTokens: 0, primaryTokens: 0, downstreamTokens: 0, costUsd: 0, hasUnpricedModels: false, unattributedCount: 0 }
        }),
        'usage.report': () => emptyReport,
        'usage.refresh': () => {
          refreshCalls++
          return { updated: 0, scanned: 0, disabled: true, report: emptyReport, snapshot: snap }
        },
        'settings.setUsageAttribution': ({ enabled }) => {
          toggleCalls.push(enabled)
          snap = { ...snap, settings: { ...snap.settings, enableUsageAttribution: enabled } }
          return snap
        }
      }
    })

    panel = await mount(panelModule, { host })

    // In Activity -> RequestFeed: no `补算` button, concise disabled status in summary bar.
    await panel.select({ label: '主视图' }, 'activity')
    assert.equal(panel.find({ role: 'button', text: '补算' }), null)
    assert.ok(panel.find({ text: '用量归因已关闭' }))

    // In Activity -> UsageView: `刷新补算` disabled, concise EmptyState shown.
    await panel.press({ role: 'button', text: '用量统计' })
    const refreshBtn = panel.find({ role: 'button', text: '刷新补算' })
    assert.equal(refreshBtn?.disabled, true)
    assert.ok(panel.find({ type: 'EmptyState', label: '本地用量归因已关闭' }))
    assert.equal(refreshCalls, 0)

    // In Tools subpage: Switch reflects current state and toggles setting via RPC.
    await panel.press({ role: 'button', label: '数据与连接工具' })
    assert.equal(panel.valueOf({ label: '本地 Token 用量归因' }), false)
    await panel.toggle({ label: '本地 Token 用量归因' })
    assert.deepEqual(toggleCalls, [true])
    assert.equal(panel.valueOf({ label: '本地 Token 用量归因' }), true)
    assert.ok(panel.find({ text: '已开启本地 Token 用量归因' }))

    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('renders group relay trace in Activity feed and updates group relay settings in Tools subpage', async () => {
    const relayReq: RequestSummary = {
      requestId: 'req_relay_child_1',
      botId: 'bot_1',
      botName: 'Reviewer',
      kind: 'request',
      messageId: 'om_bot_a_reply',
      chatId: 'oc_grp_1',
      chatType: 'group',
      conversationKey: 'conv_relay_1',
      targetBot: 'ReviewBot',
      senderName: 'Yak',
      status: 'posted',
      outcome: 'completed',
      promptSummary: '请审查并发锁与错误降级路径',
      answerPreview: '审查通过，无阻塞问题。',
      rootRequestId: 'req_root_abc123456',
      relayDepth: 1,
      relayMaxRounds: 3,
      relayChain: ['Coder', 'Reviewer'],
      relayFromBotName: 'Coder',
      createdAt: NOW - 5_000,
      updatedAt: NOW - 1_000
    }
    let snap = makeSnapshot({
      bots: [SAMPLE_BOT],
      settings: { callbackPort: 0, requestTimeoutSec: 600, autoConnect: true, enableUsageAttribution: true, enableGroupRelay: true, groupRelayMaxRounds: 3 },
      relayControl: {
        groups: [{ key: 'group-key', label: '示例群', rounds: 3 }], timeouts: {},
        pending: [{ id: 'source', revision: 4, childId: 'child', label: '派发待核对', unknown: true }]
      },
      recentRequests: [relayReq],
      stats: { ...makeSnapshot().stats, connectedBots: 1, totalBots: 1, retainedRequests: 1 }
    })
    const changes: unknown[] = []
    const relayUpdates: Array<{ enabled?: boolean; maxRounds?: number }> = []

    const host = mockHost({
      requests: {
        ...createMockDraftHandlers().requests,
        'bridge.getSnapshot': () => snap,
        'requests.query': () => ({
          items: [relayReq],
          total: 1,
          hasMore: false,
          summary: { count: 1, totalTokens: 0, primaryTokens: 0, downstreamTokens: 0, costUsd: 0, hasUnpricedModels: false, unattributedCount: 0 }
        }),
        'settings.changeRelay': input => { changes.push(input); return snap },
        'settings.setGroupRelay': (input) => {
          relayUpdates.push(input)
          snap = {
            ...snap,
            settings: {
              ...snap.settings,
              ...(typeof input.enabled === 'boolean' ? { enableGroupRelay: input.enabled } : {}),
              ...(typeof input.maxRounds === 'number' ? { groupRelayMaxRounds: input.maxRounds } : {})
            }
          }
          return snap
        }
      }
    })

    panel = await mount(panelModule, { host })

    // Activity feed shows relay round & chain cleanly.
    await panel.select({ label: '主视图' }, 'activity')
    assert.ok(panel.find({ text: '群聊 · 接力 1/3' }))
    assert.ok(panel.find({ text: /接力链路：Coder → Reviewer/ }))

    // Tools subpage toggles group relay and adjusts max rounds via RPC.
    await panel.press({ role: 'button', label: '数据与连接工具' })
    assert.equal(panel.valueOf({ label: '群聊多机器人接力' }), true)
    assert.equal(panel.valueOf({ label: '接力最大轮次' }), '3')
    await panel.select({ label: '接力最大轮次' }, '2')
    assert.deepEqual(relayUpdates[0], { maxRounds: 2 })
    assert.equal(panel.valueOf({ label: '接力最大轮次' }), '2')

    assert.equal(panel.valueOf({ label: '示例群 · 话题会话' }), false)
    await panel.toggle({ label: '示例群 · 话题会话' })
    assert.equal(panel.valueOf({ label: '示例群 · 原话题决定卡' }), false)
    await panel.toggle({ label: '示例群 · 原话题决定卡' })
    await panel.select({ label: '示例群' }, '12')
    await panel.select({ label: SAMPLE_BOT.name + ' · 回调时限' }, '7200')
    await panel.press({ role: 'button', text: '已核对未送达，重试此步' })
    await panel.press({ role: 'button', text: '已送达，继续' })
    await panel.press({ role: 'button', text: '放弃' })
    assert.deepEqual(changes, [
      { group: 'group-key', topicSessions: true },
      { group: 'group-key', topicDecisions: true },
      { group: 'group-key', rounds: 12 },
      { bot: SAMPLE_BOT.id, seconds: 7200 },
      { retry: 'source', revision: 4, confirmed: true },
      { retry: 'source', revision: 4, confirmed: true, action: 'delivered' },
      { retry: 'source', revision: 4, confirmed: true, action: 'abandon' }
    ])

    await panel.toggle({ label: '群聊多机器人接力' })
    assert.deepEqual(relayUpdates[1], { enabled: false })
    assert.equal(panel.valueOf({ label: '群聊多机器人接力' }), false)
    assert.equal(panel.find({ label: '接力最大轮次' }), null)

    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('labels notify cards by channel and draws call-chain tree prefixes by depth', () => {
    const notify = { kind: 'notify', chatType: 'p2p' } as RequestSummary
    assert.equal(sceneLabel(notify), '私聊')
    assert.equal(sceneLabel({ ...notify, chatType: 'group', repliedToOwnerDm: true }), '群聊→私聊')
    assert.equal(sceneLabel({ ...notify, chatType: 'group' }), '群聊')
    const B = '\u00a0'
    assert.deepEqual(treePrefixes([0, 1, 2, 2, 1, 2]), [
      '',
      `├─${B}`,
      `│${B}${B}├─${B}`,
      `│${B}${B}└─${B}`,
      `└─${B}`,
      `${B}${B}${B}└─${B}`
    ])
  })

  test('drills from a feed card into conversation context, relay hops, local session and Bot workspace', async () => {
    const tokens = makeTokenCounts({ input: 1000, output: 200 })
    const base = {
      botId: 'bot_1',
      botName: 'Coder',
      kind: 'request' as const,
      chatId: 'oc_grp_1',
      chatType: 'group' as const,
      conversationKey: 'conv_ctx_1',
      targetBot: 'CoderBot',
      senderName: 'Yak',
      status: 'posted' as const,
      outcome: 'completed' as const
    }
    const usage = (cost: number): RequestSummary['usage'] => ({
      primary: tokens,
      downstream: makeTokenCounts({}),
      total: tokens,
      byModel: [{ model: 'claude-sonnet-4-5', tokens, costUsd: cost, pricingStatus: 'priced' }],
      nodes: [
        { role: 'primary', id: 'primary', depth: 0, name: 'CoderBot', tokens, costUsd: cost, pricingStatus: 'priced' },
        { role: 'worker', id: 'worker:ctx_1', parentId: 'primary', depth: 1, edgeLabel: '派发 Worker', name: '审查专家', title: '调研代码库', tokens, costUsd: 0, pricingStatus: 'priced' },
        { role: 'subagent', id: 'sub:a1', parentId: 'worker:ctx_1', depth: 2, edgeLabel: '子 Agent', name: 'Explore', tokens, costUsd: 0, pricingStatus: 'priced' },
        { role: 'question', id: 'question:m1', parentId: 'primary', depth: 1, edgeLabel: '询问', name: 'OpsBot', tokens, costUsd: 0, pricingStatus: 'priced' }
      ],
      costUsd: cost,
      pricingVersion: PRICING_TABLE_VERSION,
      attributedAt: NOW,
      status: 'final'
    })
    const earlier: RequestSummary = { ...base, requestId: 'req_ctx_0', messageId: 'om_0', promptSummary: '先看下登录页', answerPreview: '登录页已检查', createdAt: NOW - 90_000, updatedAt: NOW - 80_000 }
    const current: RequestSummary = {
      ...base,
      requestId: 'req_ctx_1',
      messageId: 'om_1',
      promptSummary: '修复登录超时',
      promptFull: '修复登录超时：把默认的 5 秒连接超时提升到 30 秒并补充重试日志',
      answerPreview: '已修复',
      answerFull: '已把超时从 5s 调到 30s，并在超时路径补了结构化日志。',
      relayToBotName: 'Reviewer',
      relayToRequestId: 'req_ctx_2',
      usage: usage(0.5),
      createdAt: NOW - 30_000,
      updatedAt: NOW - 20_000
    }
    const hop: RequestSummary = {
      ...base,
      requestId: 'req_ctx_2',
      messageId: 'om_2',
      conversationKey: 'conv_ctx_2',
      targetBot: 'ReviewBot',
      promptSummary: '请审查',
      rootRequestId: 'req_ctx_1',
      relayDepth: 1,
      relayChain: ['Coder', 'Reviewer'],
      usage: usage(0.25),
      createdAt: NOW - 10_000,
      updatedAt: NOW - 5_000
    }
    const notify: RequestSummary = { ...base, requestId: 'req_ctx_n', messageId: 'om_n', kind: 'notify', chatType: 'p2p', promptSummary: '构建完成', createdAt: NOW - 1_000, updatedAt: NOW - 1_000 }
    const items = [notify, hop, current, earlier]
    const snap = makeSnapshot({
      bots: [SAMPLE_BOT],
      localOrcaBots: [{ id: 'ob_1', name: 'CoderBot', dirName: 'bot-3' }],
      recentRequests: items,
      stats: { ...makeSnapshot().stats, connectedBots: 1, totalBots: 1, retainedRequests: items.length }
    })
    const opened: string[] = []
    const detail: ConversationDetail = { conversationKey: 'conv_ctx_1', items: [earlier, current], relayHops: [current, hop] }
    const host = mockHost({
      requests: {
        ...createMockDraftHandlers().requests,
        'bridge.getSnapshot': () => snap,
        'requests.query': () => ({
          items,
          total: items.length,
          hasMore: false,
          summary: { count: items.length, totalTokens: 2400, primaryTokens: 2400, downstreamTokens: 0, costUsd: 0.75, hasUnpricedModels: false, unattributedCount: 0 }
        }),
        'conversation.get': ({ requestId }) => {
          assert.equal(requestId, 'req_ctx_1')
          return detail
        },
        'conversation.localContext': () => ({
          source: 'journal',
          sessionId: 'sid_1',
          messages: [
            { role: 'user', text: 'request_id: req_ctx_1 修复登录超时' },
            { role: 'assistant', text: '已把超时从 5s 调到 30s' }
          ]
        }),
        'bot.openWorkspace': ({ targetBot }) => {
          opened.push(targetBot)
          return { opened: false, reason: 'Orca 中未找到「CoderBot」的工作区' }
        }
      }
    })

    panel = await mount(panelModule, { host })
    await panel.select({ label: '主视图' }, 'activity')

    // Notify card shows its channel, not a second 主动推送.
    assert.ok(panel.find({ text: '构建完成' }))
    // Root card sums the relay chain loaded in the feed.
    assert.ok(panel.find({ text: /已转交 → Reviewer · 2 跳合计 2.4K · \$0.75/ }))

    // Call chain with downstream nodes is expanded by default (no manual toggle needed).
    assert.ok(panel.find({ text: /^├─\s+派发 Worker · 审查专家 · 调研代码库/ }))
    assert.ok(panel.find({ text: /^│\s+└─\s+子 Agent · Explore/ }))
    assert.ok(panel.find({ text: /^└─\s+询问 · OpsBot/ }))

    // Drill into the conversation of the current request via the clear 会话 button.
    await panel.press(panel.findAll({ role: 'button', text: '会话' })[2])
    assert.ok(panel.find({ text: '飞书往来' }))
    assert.ok(panel.find({ text: '先看下登录页' }))
    assert.ok(panel.find({ text: /把默认的 5 秒连接超时提升到 30 秒/ }))
    assert.ok(panel.find({ text: /并在超时路径补了结构化日志/ }))
    assert.ok(panel.find({ text: /群聊接力链 · 2 跳合计/ }))
    assert.ok(panel.find({ text: /2\. ReviewBot/ }))

    // Local session context auto-loads on entry without a second click.
    assert.ok(panel.find({ text: '本地会话 · Orca 会话库' }))
    assert.ok(panel.find({ text: '已把超时从 5s 调到 30s' }))
    assert.ok(panel.find({ role: 'button', text: '刷新会话' }))

    await panel.press({ role: 'button', text: '打开 Bot 工作区' })
    assert.deepEqual(opened, ['CoderBot'])
    assert.ok(panel.find({ text: 'Orca 中未找到「CoderBot」的工作区' }))

    await panel.press({ role: 'button', text: '← 动态' })
    assert.ok(panel.find({ text: '修复登录超时' }))
    assert.equal(panel.find({ text: '飞书往来' }), null)

    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })
})
