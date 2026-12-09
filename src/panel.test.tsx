import { afterEach, assert, describe, mockHost, mount, test, type MockRequests, type TestPanel } from 'orca/testing'
import * as panelModule from './panel'
import { OrcaBotPicker } from './panel/orca-bot-picker'
import type { AddBotRouteInput, CreateBotInput, RemoveBotRouteInput, StartRegistrationInput, UpdateBotInput } from './protocol'
import type { BridgeSnapshot, DraftClearScope, PanelDraftState } from './types'

const NOW = 1_765_000_000_000

function makeSnapshot(overrides: Partial<BridgeSnapshot> = {}): BridgeSnapshot {
  return {
    bots: [],
    localOrcaBots: [],
    knownWebhookBots: {},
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

describe('Feishu Bots declarative panel', () => {
  test('renders empty state and creates a bot via manual add form', async () => {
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

    // Edit again, change name, groupReplyMode, sessionMode, and fastWebhookUrl, then save.
    await panel.press({ role: 'button', text: '编辑' })
    await panel.type({ label: '展示名称' }, 'Coder Pro', { replace: true })
    await panel.select({ label: '群聊回复模式' }, 'owner-dm')
    await panel.select({ label: 'Automation 会话模式' }, 'new')
    await panel.type({ label: '轻量快模型 Webhook URL（可选，留空保持不变）' }, 'https://fast.orca.local/flash', { replace: true })
    await panel.press({ role: 'button', text: '保存' })

    assert.equal(updates.length, 1)
    assert.equal(updates[0].name, 'Coder Pro')
    assert.equal(updates[0].groupReplyMode, 'owner-dm')
    assert.equal(updates[0].sessionMode, 'new')
    assert.equal(updates[0].fastWebhookUrl, 'https://fast.orca.local/flash')
    assert.equal(panel.find({ label: '展示名称' }), null)
    assert.ok(panel.find({ text: 'Coder Pro' }))
    assert.ok(JSON.stringify(panel.find({ label: '机器人配置' })).includes('https://fast.orca.local/…'))

    // Edit again and clear fastWebhookUrl via checkbox without echoing plaintext URL.
    await panel.press({ role: 'button', text: '编辑' })
    assert.ok(panel.find({ label: '清空已保存的轻量 Webhook URL' }))
    await panel.toggle({ label: '清空已保存的轻量 Webhook URL' })
    await panel.press({ role: 'button', text: '保存' })
    assert.equal(updates.length, 2)
    assert.equal(updates[1].fastWebhookUrl, '')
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

    const drafts = createMockDraftHandlers()
    const host = mockHost({
      requests: { ...drafts.requests, 'bridge.getSnapshot': () => snap },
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
    const drafts = createMockDraftHandlers()

    const host = mockHost({
      requests: {
        ...drafts.requests,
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

  test('supports config export, saveAs, import error/success feedback, and secretless bot UI', async () => {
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

    // Open Backup / Import via compact toolbar entry.
    await panel.press({ role: 'button', text: '备份 / 导入' })
    assert.ok(panel.find({ text: /不含 App Secret/ }))

    // Export JSON and trigger saveAs.
    await panel.press({ role: 'button', text: '生成备份 JSON' })
    assert.ok(panel.find({ type: 'CodeView' }))
    await panel.press({ role: 'button', text: '保存文件' })
    assert.equal(host.callsOf('files.saveAs').length, 1)

    // Invalid import shows inline error without losing draft.
    await panel.type({ label: '粘贴备份 JSON' }, '{bad', { replace: true })
    await panel.press({ role: 'button', text: '导入配置' })
    assert.ok(panel.find({ text: /JSON 格式无效/ }))
    assert.equal(panel.valueOf({ label: '粘贴备份 JSON' }), '{bad')

    // Valid import shows inline summary and clears draft.
    await panel.type({ label: '粘贴备份 JSON' }, '{"schemaVersion":1,"includesAppSecrets":false,"bots":[]}', {
      replace: true
    })
    await panel.press({ role: 'button', text: '导入配置' })
    assert.ok(panel.find({ text: /新增 1 个，更新 1 个.*1 个待补填 App Secret/ }))
    assert.equal(panel.valueOf({ label: '粘贴备份 JSON' }), '')

    // Navigate to bots view and verify secretless imported bot shows clear warning & edit shortcut.
    await panel.press({ role: 'button', text: '查看机器人' })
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

  test('preserves manual add form draft across panel unmount/remount and clears on reset or submit', async () => {
    const snap = makeSnapshot()
    const drafts = createMockDraftHandlers()
    const makeHost = () =>
      mockHost({
        requests: {
          ...drafts.requests,
          'bridge.getSnapshot': () => snap
        }
      })

    // First mount: fill manual add form partially, then unmount (simulate switching to Automations).
    panel = await mount(panelModule, { host: makeHost() })
    await panel.press({ role: 'button', text: '手动添加' })
    await panel.type({ label: '机器人名称' }, 'DeployBot', { replace: true })
    await panel.type({ label: 'Feishu App ID' }, 'cli_deploy_99', { replace: true })
    await panel.type({ label: 'Feishu App Secret' }, 'sec_in_progress_99', { replace: true })
    await panel.type({ label: '绑定 Orca Bot' }, 'DeployOrca', { replace: true })
    await panel.type({ label: 'Orca Webhook URL（可选）' }, 'https://hooks.orca.local/deploy', { replace: true })
    await panel.unmount()

    // Remount fresh panel instance: all inputs and view mode must be restored from worker draft!
    panel = await mount(panelModule, { host: makeHost() })
    assert.equal(panel.valueOf({ label: '机器人名称' }), 'DeployBot')
    assert.equal(panel.valueOf({ label: 'Feishu App ID' }), 'cli_deploy_99')
    assert.equal(panel.valueOf({ label: 'Feishu App Secret' }), 'sec_in_progress_99')
    assert.equal(panel.valueOf({ label: '绑定 Orca Bot' }), 'DeployOrca')
    assert.equal(panel.valueOf({ label: 'Orca Webhook URL（可选）' }), 'https://hooks.orca.local/deploy')
    assert.ok(panel.find({ text: '已恢复未保存草稿' }))

    // Click 重置 -> clears add draft so next remount starts clean.
    await panel.press({ role: 'button', text: '重置' })
    assert.equal(panel.valueOf({ label: '机器人名称' }), '')
    await panel.unmount()

    panel = await mount(panelModule, { host: makeHost() })
    assert.equal(drafts.getState()?.addDraft, undefined)
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('preserves edit bot form and import draft across panel unmount/remount and clears on cancel', async () => {
    const snap = makeSnapshot({
      bots: [SAMPLE_BOT],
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

    // Enter edit mode, fill routes & allowlist & name, then unmount (simulate page switch).
    panel = await mount(panelModule, { host: makeHost() })
    await panel.press({ role: 'button', text: '编辑' })
    await panel.type({ label: '展示名称' }, 'Coder Unsaved', { replace: true })
    await panel.type({ label: '次要 /<BotName> 路由（可选，每行 BotName=URL）' }, 'QA=https://hooks.orca.local/qa', {
      replace: true
    })
    await panel.type({ label: '白名单群 Chat ID（逗号或换行分隔）' }, 'oc_grp_1\noc_grp_2', { replace: true })
    await panel.select({ label: '群聊回复模式' }, 'owner-dm')
    await panel.unmount()

    // Remount -> opens right back into edit mode with all unsaved values intact.
    panel = await mount(panelModule, { host: makeHost() })
    assert.ok(panel.find({ text: '已恢复未保存草稿' }))
    assert.equal(panel.valueOf({ label: '展示名称' }), 'Coder Unsaved')
    assert.equal(
      panel.valueOf({ label: '次要 /<BotName> 路由（可选，每行 BotName=URL）' }),
      'QA=https://hooks.orca.local/qa'
    )
    assert.equal(panel.valueOf({ label: '白名单群 Chat ID（逗号或换行分隔）' }), 'oc_grp_1\noc_grp_2')
    assert.equal(panel.valueOf({ label: '群聊回复模式' }), 'owner-dm')

    // Click 取消 -> clears edit draft and exits edit mode across remounts.
    await panel.press({ role: 'button', text: '取消' })
    assert.equal(panel.find({ label: '展示名称' }), null)
    await panel.unmount()

    panel = await mount(panelModule, { host: makeHost() })
    assert.equal(panel.find({ label: '展示名称' }), null)

    // Switch to backup view, type partial JSON, unmount & remount -> preserved, then cleared by 清空.
    await panel.press({ role: 'button', text: '备份 / 导入' })
    await panel.type({ label: '粘贴备份 JSON' }, '{"schemaVersion":1,"partial":true}', { replace: true })
    await panel.unmount()

    panel = await mount(panelModule, { host: makeHost() })
    assert.equal(panel.valueOf({ label: '粘贴备份 JSON' }), '{"schemaVersion":1,"partial":true}')
    await panel.press({ role: 'button', text: '清空' })
    assert.equal(panel.valueOf({ label: '粘贴备份 JSON' }), '')
    await panel.unmount()

    panel = await mount(panelModule, { host: makeHost() })
    assert.equal(panel.valueOf({ label: '粘贴备份 JSON' }), '')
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
    // Open Owner collapsible on paired Bot 1 and type an unsaved owner name.
    await panel.toggle({ label: 'Owner 认主' })
    await panel.type({ label: 'Owner 称呼' }, 'TempAliasForBot1', { replace: true })
    assert.equal(panel.valueOf({ label: 'Owner 称呼' }), 'TempAliasForBot1')

    // Switch to Bot 2 -> clears owner draft scope and resets ownerNameDraft / copyOwnerSource.
    await panel.press({ type: 'ListItem', label: 'Reviewer' })
    assert.ok(drafts.getClearCalls().includes('owner'))
    assert.equal(drafts.getState()?.ownerNameDraft, undefined)
    assert.equal(drafts.getState()?.copyOwnerSource, undefined)

    // Pick a copy source on Bot 2, then switch back to Bot 1 -> copyOwnerSource must also reset!
    await panel.select({ label: '复用同租户 Owner' }, 'bot_1')
    assert.equal(drafts.getState()?.copyOwnerSource, 'bot_1')
    await panel.press({ type: 'ListItem', label: 'Coder' })
    assert.equal(drafts.getState()?.copyOwnerSource, undefined)
    assert.equal(drafts.getState()?.ownerNameDraft, undefined)

    // Verify Bot 1's Owner 称呼 input is clean after switching back.
    if (!panel.find({ label: 'Owner 称呼' })) {
      await panel.toggle({ label: 'Owner 认主' })
    }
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
            // Match worker PanelDraftStore semantics: update in-memory draft synchronously on arrival.
            holder.state = structuredClone(input)
            // Block the 2nd save (first typing edit) so a trailing edit arrives while syncInFlight === true.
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
    await panel.press({ role: 'button', text: '手动添加' })
    assert.equal(holder.saveCount, 1)

    // First typing edit kicks off draft.save #2 and blocks in-flight (syncInFlight === true).
    const firstTypePromise = panel.type({ label: '机器人名称' }, 'A')
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(holder.saveCount, 2)

    // Trailing keystroke arrives while save #2 is still in flight -> sets syncDirty = true without starting save #3 yet.
    const trailingTypePromise = panel.type({ label: '机器人名称' }, 'B')
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(holder.saveCount, 2)

    // Immediate unmount (simulating user navigating away mid-typing) MUST flush trailing draft in dispose().
    const unmountPromise = panel.unmount()
    holder.releaseBlocked?.()
    await Promise.all([firstTypePromise, trailingTypePromise, unmountPromise])

    assert.equal(holder.saveCount, 3)
    assert.equal(holder.state?.addDraft?.name, 'AB')

    // Remount fresh panel and confirm trailing edit survived!
    panel = await mount(panelModule, { host: makeHost() })
    assert.equal(panel.valueOf({ label: '机器人名称' }), 'AB')
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('selects local Orca bots via dropdown, auto-reuses known webhook, preserves typed override, and refreshes without clobbering', async () => {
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

    panel = await mount(panelModule, { host, persisted: { plugin: { activeTab: 'add' } } })

    // One-click mode: dropdown labels show formatted Agent platform + webhook reuse badge; selecting renders icon preview + success reuse hint.
    const oneClickSelect = panel.find({ type: 'Select', label: '绑定 Orca Bot' })
    assert.deepEqual(oneClickSelect?.props.options, [
      { value: '开发专家', label: '开发专家 · Antigravity · 可复用 Webhook' },
      { value: '产品专家', label: '产品专家 · Claude' },
      { value: '__custom__', label: '自定义输入…' }
    ])

    await panel.select({ label: '绑定 Orca Bot' }, '开发专家')
    const previewImg = panel.find({ type: 'Image' })
    assert.equal(previewImg?.props.src, 'assets/agents/antigravity.png')
    assert.equal(previewImg?.props.alt, '')
    assert.equal(previewImg?.props.size, 'xs')
    assert.equal(previewImg?.props.rounded, undefined)
    assert.ok(panel.find({ type: 'Text', text: 'Antigravity' }))

    const reuseHint = panel.find({
      type: 'Text',
      text: '✓ 已匹配「开发专家」保存的 Webhook URL（来自 DevBot · https://hooks.orca.local/…），留空提交即可自动复用；填写新 URL 则覆盖'
    })
    assert.ok(reuseHint)
    assert.equal(reuseHint.props.tone, 'success')
    await panel.press({ role: 'button', text: '生成飞书创建链接' })
    assert.equal(regPayloads.length, 1)
    assert.equal(regPayloads[0].targetBot, '开发专家')
    assert.equal(regPayloads[0].reuseWebhookFromBot, '开发专家')
    assert.equal(regPayloads[0].webhookUrl, undefined)

    // Switch to manual mode: dropdown still carries knownWebhookBots and typed URL takes precedence.
    await panel.press({ role: 'button', text: '手动添加' })
    const manualSelect = panel.find({ type: 'Select', label: '绑定 Orca Bot' })
    assert.deepEqual(manualSelect?.props.options, [
      { value: '开发专家', label: '开发专家 · Antigravity · 可复用 Webhook' },
      { value: '产品专家', label: '产品专家 · Claude' },
      { value: '__custom__', label: '自定义输入…' }
    ])
    await panel.type({ label: '机器人名称' }, 'CustomDev', { replace: true })
    await panel.type({ label: 'Feishu App ID' }, 'cli_custom_dev', { replace: true })
    await panel.type({ label: 'Feishu App Secret' }, 'sec_custom_dev', { replace: true })
    await panel.type({ label: 'Orca Webhook URL（可选）' }, 'https://hooks.orca.local/manual-override', {
      replace: true
    })
    assert.equal(panel.find({ text: /已匹配「.*」保存的 Webhook URL/ }), null)

    // Switching selected bot updates icon preview while preserving manually typed URL!
    await panel.select({ label: '绑定 Orca Bot' }, '产品专家')
    assert.equal(panel.find({ type: 'Image' })?.props.src, 'assets/agents/claude.png')
    assert.ok(panel.find({ type: 'Text', text: 'Claude' }))
    await panel.select({ label: '绑定 Orca Bot' }, '开发专家')
    assert.equal(panel.find({ type: 'Image' })?.props.src, 'assets/agents/antigravity.png')
    assert.equal(panel.valueOf({ label: 'Orca Webhook URL（可选）' }), 'https://hooks.orca.local/manual-override')

    // Click refresh button -> calls orcaBots.refresh without clobbering form values!
    await panel.press({ role: 'button', label: '刷新本地 Orca Bot 列表' })
    assert.equal(refreshCount, 1)
    assert.equal(panel.valueOf({ label: 'Orca Webhook URL（可选）' }), 'https://hooks.orca.local/manual-override')

    // Submit manual create -> sends explicit webhookUrl and omits reuseWebhookFromBot.
    await panel.press({ role: 'button', text: '创建机器人' })
    assert.equal(createdPayloads.length, 1)
    assert.equal(createdPayloads[0].webhookUrl, 'https://hooks.orca.local/manual-override')
    assert.equal(createdPayloads[0].reuseWebhookFromBot, undefined)

    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('supports custom fallback input persistence, edit-bot webhook reuse, and secondary route add/remove with auto-reuse', async () => {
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
            snap = {
              ...snap,
              bots: [{ ...snap.bots[0], targetBot: input.targetBot ?? snap.bots[0].targetBot }]
            }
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
                    {
                      name: input.routeName,
                      webhookConfigured: true,
                      webhookUrlPreview: 'https://hooks.orca.local/…',
                      isDefault: false
                    }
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
              bots: [
                {
                  ...snap.bots[0],
                  routes: snap.bots[0].routes.filter((r) => r.name !== input.routeName)
                }
              ]
            }
            return snap
          }
        }
      })

    panel = await mount(panelModule, { host: makeHost() })

    // 1. Enter edit mode: SAMPLE_BOT.targetBot ('CoderBot') is NOT in localBots -> auto custom fallback keeps value intact and hides icon preview!
    await panel.press({ role: 'button', text: '编辑' })
    assert.equal(panel.valueOf({ label: '自定义 Orca Bot 名称' }), 'CoderBot')
    assert.equal(panel.find({ type: 'Image' }), null)
    const editSelect = panel.find({ type: 'Select', label: '绑定 Orca Bot' })
    assert.deepEqual(editSelect?.props.options, [
      { value: '开发专家', label: '开发专家 · Antigravity · 可复用 Webhook' },
      { value: 'ReviewBot', label: 'ReviewBot · Claude · 可复用 Webhook' },
      { value: '__custom__', label: '自定义输入…' }
    ])

    // Switch targetBot to '开发专家' (known webhook) -> icon preview + success reuse hint appear and save sends reuseWebhookFromBot!
    await panel.select({ label: '绑定 Orca Bot' }, '开发专家')
    assert.equal(panel.find({ type: 'Image' })?.props.src, 'assets/agents/antigravity.png')
    const editReuseHint = panel.find({ type: 'Text', text: /✓ 已匹配「开发专家」保存的 Webhook URL（来自 DevFeishu · https:\/\/hooks\.orca\.local\/…）/ })
    assert.ok(editReuseHint)
    assert.equal(editReuseHint.props.tone, 'success')
    await panel.press({ role: 'button', text: '保存' })
    assert.equal(updates.length, 1)
    assert.equal(updates[0].targetBot, '开发专家')
    assert.equal(updates[0].reuseWebhookFromBot, '开发专家')
    assert.equal(updates[0].webhookUrl, undefined)

    // 2. Secondary Bot Routes: open collapsible, verify dropdown labels, pick ReviewBot (known webhook), submit WITHOUT pasting URL!
    await panel.toggle({ label: '次要 /<BotName> 路由' })
    const routeSelect = panel.find({ type: 'Select', label: '次要路由 Orca Bot' })
    assert.deepEqual(routeSelect?.props.options, [
      { value: '开发专家', label: '开发专家 · Antigravity · 可复用 Webhook' },
      { value: 'ReviewBot', label: 'ReviewBot · Claude · 可复用 Webhook' },
      { value: '__custom__', label: '自定义输入…' }
    ])
    await panel.select({ label: '次要路由 Orca Bot' }, 'ReviewBot')
    assert.equal(panel.find({ type: 'Image' })?.props.src, 'assets/agents/claude.png')
    assert.ok(panel.find({ type: 'Text', text: /✓ 已匹配「ReviewBot」保存的 Webhook URL（来自 ReviewFeishu · https:\/\/hooks\.orca\.local\/…）/ }))

    // Unmount & remount before submitting -> secondary route draft persists!
    await panel.unmount()
    panel = await mount(panelModule, { host: makeHost() })
    assert.ok(panel.find({ type: 'Text', text: /✓ 已匹配「ReviewBot」保存的 Webhook URL（来自 ReviewFeishu · https:\/\/hooks\.orca\.local\/…）/ }))

    await panel.press({ role: 'button', text: '添加路由' })
    assert.equal(addedRoutes.length, 1)
    assert.equal(addedRoutes[0].routeName, 'ReviewBot')
    assert.equal(addedRoutes[0].reuseWebhookFromBot, 'ReviewBot')
    assert.equal(addedRoutes[0].webhookUrl, undefined)

    // Delete the added secondary route cleanly.
    await panel.press({ role: 'button', label: '删除次要路由 ReviewBot' })
    assert.equal(removedRoutes.length, 1)
    assert.equal(removedRoutes[0].routeName, 'ReviewBot')

    // 3. Custom mode persistence in Add Bot across unmount/remount (and no selected-bot Image preview in custom mode).
    await panel.select({ label: '主视图' }, 'add')
    await panel.select({ label: '绑定 Orca Bot' }, '__custom__')
    assert.equal(panel.find({ type: 'Image' }), null)
    await panel.type({ label: '自定义 Orca Bot 名称' }, 'BrandNewBot', { replace: true })
    await panel.unmount()

    panel = await mount(panelModule, { host: makeHost() })
    assert.equal(panel.valueOf({ label: '自定义 Orca Bot 名称' }), 'BrandNewBot')
    assert.equal(panel.find({ type: 'Image' }), null)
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
    const img = panel.find({ type: 'Image' })
    assert.equal(img?.props.src, 'assets/agents/default.png')
    assert.equal(img?.props.size, 'xs')
    assert.equal(img?.props.rounded, undefined)
    assert.ok(panel.find({ type: 'Text', text: 'Orca Bot' }))
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })

  test('checks primaryRouteConfigured instead of overall webhookConfigured when only secondary routes have URLs', async () => {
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
    const drafts = createMockDraftHandlers()
    const host = mockHost({
      requests: {
        ...drafts.requests,
        'bridge.getSnapshot': () => snap
      }
    })

    panel = await mount(panelModule, { host })
    await panel.press({ role: 'button', text: '编辑' })
    // Primary route has no saved webhook, so the clear-primary-webhook checkbox must NOT be shown.
    assert.equal(panel.find({ label: '清空已保存的 Webhook URL' }), null)
    // Secondary route IS configured, so clear-secondary-routes checkbox IS shown.
    assert.ok(panel.find({ label: '清空已保存的次要路由' }))
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })
})
