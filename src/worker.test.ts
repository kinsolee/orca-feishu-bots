import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, describe, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import { findUndefined } from '../tests/helpers'
import { UsageTracker } from './core/usage-tracker'
import { AppRegistrationClient } from './feishu/registration'
import type { FeishuClient, FeishuMessageHandler, FeishuStatusHandler } from './feishu/types'
import type { BotConnectionSnapshot } from './types'
import * as workerModule from './worker'

class StubFeishuClient implements FeishuClient {
  private status: BotConnectionSnapshot
  private onStatus?: FeishuStatusHandler

  private readonly onStart?: (onMessage: FeishuMessageHandler) => Promise<void> | void

  constructor(botOpenId = 'ou_stub_bot', onStart?: (onMessage: FeishuMessageHandler) => Promise<void> | void) {
    this.status = { state: 'offline', since: 0, botOpenId, botInfoStatus: 'ok', botInfoRetryCount: 0 }
    this.onStart = onStart
  }

  async start(onMessage: FeishuMessageHandler, onStatus?: FeishuStatusHandler): Promise<void> {
    this.onStatus = onStatus
    this.status = { ...this.status, state: 'connected', since: Date.now() }
    this.onStatus?.(this.getStatus())
    await this.onStart?.(onMessage)
  }

  async stop(): Promise<void> {
    this.status = { ...this.status, state: 'offline', since: Date.now() }
    this.onStatus?.(this.getStatus())
  }

  getStatus(): BotConnectionSnapshot {
    return { ...this.status }
  }

  async refreshBotInfo() {
    return { openId: this.status.botOpenId }
  }
  async addReaction() {
    return 'rx_1'
  }
  async deleteReaction() {}
  async replyCard() {
    return { messageId: 'om_r1', repliedInThread: false }
  }
  async patchCard() {}
  async replyText() {
    return { messageId: 'om_t1', repliedInThread: false }
  }
  async sendCard() {
    return { messageId: 'om_s1' }
  }
  async getMessage() {
    return []
  }
}

let worker: TestWorker | undefined

afterEach(async () => {
  await worker?.deactivate()
  worker = undefined
  workerModule.setWorkerTestOverrides(null)
})

describe('worker activation, RPCs, commands, and registration', () => {
  test('old attachment command reports counts only, writes nothing and creates no key', async () => {
    const attachmentDirectory = await realpath(await mkdtemp(join(tmpdir(), 'feishu-old-command-')))
    const host = () => mockHost({ capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'], settings: { callbackPort: 0, autoConnect: false } })
    const names = ['req_00000000-0000-4000-8000-000000000001', 'req_00000000-0000-4000-8000-000000000002']
    try {
      for (const name of names) await mkdir(join(attachmentDirectory, name))
      await writeFile(join(attachmentDirectory, names[1], 'private.txt'), 'x')
      await utimes(join(attachmentDirectory, names[1]), 1, 1)
      workerModule.setWorkerTestOverrides({ runtimeFilePath: null, attachmentDirectory })
      worker = await mountWorker(workerModule, { host: host() })
      let text = ''
      for (let i = 0; i < 100 && !text.includes('2 个'); i++) {
        await new Promise((done) => setTimeout(done, 10))
        text = String(await worker.command('feishu-bots.old-attachments'))
      }
      assert.ok(text.includes('目录 2 个，最早 0 天、最晚 7 天后到期'), text)
      assert.ok(!names.some((name) => text.includes(name)) && !text.includes('private') && !text.includes(attachmentDirectory))
      await chmod(attachmentDirectory, 0o700)
      assert.deepEqual((await readdir(attachmentDirectory)).sort(), names)
      assert.equal(await readFile(join(attachmentDirectory, names[1], 'private.txt'), 'utf8'), 'x')
    } finally { await chmod(attachmentDirectory, 0o700); await rm(attachmentDirectory, { recursive: true, force: true }) }
  })

  test('manages multi-bot CRUD, pairing, commands, and statusBar with zero host refusals', async () => {
    workerModule.setWorkerTestOverrides({
      runtimeFilePath: null,
      clientFactory: () => new StubFeishuClient(),
      dispatcher: { dispatch: async () => ({ accepted: true, statusCode: 200 }) }
    })

    const host = mockHost({
      capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
      settings: { callbackPort: 0, requestTimeoutSec: 300, autoConnect: true }
    })
    worker = await mountWorker(workerModule, { host })

    const initial = await worker.request('bridge.getSnapshot')
    assert.equal(initial.bots.length, 0)

    // Create bot 1
    const afterCreate = await worker.request('bot.create', {
      name: 'Coder',
      appId: 'cli_coder',
      appSecret: 'super_secret_coder',
      targetBot: 'CoderBot',
      webhookUrl: 'https://hooks.local/secret-coder-token'
    })
    assert.equal(afterCreate.bots.length, 1)
    assert.equal(afterCreate.bots[0].connection.state, 'connected')
    assert.equal(afterCreate.bots[0].hasAppSecret, true)
    assert.equal(afterCreate.bots[0].webhookConfigured, true)
    assert.ok(!JSON.stringify(afterCreate).includes('super_secret_coder'))
    assert.ok(!JSON.stringify(afterCreate).includes('secret-coder-token'))

    const botId = afterCreate.bots[0].id

    // Update bot 1
    const afterUpdate = await worker.request('bot.update', {
      botId,
      groupReplyMode: 'owner-dm',
      allowedChatIds: 'oc_grp_1'
    })
    assert.equal(afterUpdate.bots[0].groupReplyMode, 'owner-dm')
    assert.deepEqual(afterUpdate.bots[0].allowedChatIds, ['oc_grp_1'])

    // Generate pairing code & revoke
    const pair = await worker.request('owner.generateCode', { botId })
    assert.match(pair.code, /^\d{6}$/)
    assert.equal(pair.snapshot.bots[0].ownerPairing.pendingCode?.code, pair.code)

    const afterRevoke = await worker.request('owner.revoke', { botId })
    assert.equal(afterRevoke.bots[0].ownerPairing.pendingCode, undefined)

    // Commands
    const statusText = await worker.command('feishu-bots.status')
    assert.ok(typeof statusText === 'string' && statusText.includes('1/1 bots online'))

    const reconnectText = await worker.command('feishu-bots.reconnect')
    assert.ok(typeof reconnectText === 'string' && reconnectText.includes('1/1 online'))

    const pairCmd = await worker.command('feishu-bots.generate-pairing-code', { botId })
    assert.ok(typeof pairCmd === 'string' && pairCmd.includes('/pair '))

    // Disconnect & Delete
    const afterDisc = await worker.request('bot.disconnect', { botId })
    assert.equal(afterDisc.bots[0].connection.state, 'offline')

    const afterDel = await worker.request('bot.delete', { botId })
    assert.equal(afterDel.bots.length, 0)

    assert.ok(worker.host.callsOf('statusBar.update').length > 0)
    assert.deepEqual(worker.refusals, [])
  })

  test('completes one-click registration, stores secret, prebinds owner, and connects bot', async () => {
    let poll = 0
    const regClient = new AppRegistrationClient({
      sleep: async () => undefined,
      fetchImpl: (async () => {
        poll++
        if (poll === 1) {
          return new Response(
            JSON.stringify({
              device_code: 'dev_1234',
              user_code: 'USER99',
              verification_uri_complete: 'https://open.feishu.cn/page/launcher?user_code=USER99',
              expire_in: 300,
              interval: 1
            })
          )
        }
        return new Response(
          JSON.stringify({
            client_id: 'cli_oneclick',
            client_secret: 'sec_oneclick_xyz',
            user_info: { open_id: 'ou_creator_oneclick', tenant_brand: 'feishu' }
          })
        )
      }) as typeof fetch
    })

    workerModule.setWorkerTestOverrides({
      runtimeFilePath: null,
      clientFactory: () => new StubFeishuClient(),
      registrationClient: regClient
    })

    const host = mockHost({
      capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
      settings: { callbackPort: 0, requestTimeoutSec: 300, autoConnect: true }
    })
    worker = await mountWorker(workerModule, { host })

    const reg = await worker.request('registration.start', { name: 'QuickBot', targetBot: 'QuickOrca' })
    assert.equal(reg.state, 'waiting')
    assert.ok(reg.verificationUrl?.includes('USER99'))

    for (let i = 0; i < 30; i++) {
      const snap = await worker.request('bridge.getSnapshot')
      if (snap.registration.state === 'succeeded') break
      await new Promise((r) => setTimeout(r, 15))
    }

    const finalSnap = await worker.request('bridge.getSnapshot')
    assert.equal(finalSnap.registration.state, 'succeeded')
    assert.equal(finalSnap.bots.length, 1)
    assert.equal(finalSnap.bots[0].appId, 'cli_oneclick')
    assert.equal(finalSnap.bots[0].ownerStatus, 'awaiting_first_dm')
    assert.equal(finalSnap.bots[0].connection.state, 'connected')
    assert.ok(!JSON.stringify(finalSnap).includes('sec_oneclick_xyz'))
    assert.deepEqual(worker.refusals, [])
  })

  test('prebinds owner BEFORE connecting WS during one-click registration so immediate first DM pairs without race', async () => {
    let poll = 0
    const regClient = new AppRegistrationClient({
      sleep: async () => undefined,
      fetchImpl: (async () => {
        poll++
        if (poll === 1) {
          return new Response(
            JSON.stringify({
              device_code: 'dev_race',
              user_code: 'RACE1',
              verification_uri_complete: 'https://open.feishu.cn/page/launcher?user_code=RACE1',
              expire_in: 300,
              interval: 1
            })
          )
        }
        return new Response(
          JSON.stringify({
            client_id: 'cli_race',
            client_secret: 'sec_race',
            user_info: { open_id: 'ou_creator_race', tenant_brand: 'feishu' }
          })
        )
      }) as typeof fetch
    })

    let firstDmResult: unknown
    workerModule.setWorkerTestOverrides({
      runtimeFilePath: null,
      clientFactory: () =>
        new StubFeishuClient('ou_bot_race', async (onMessage) => {
          // Simulate creator DM arriving immediately upon WS connect.
          const accepted = await onMessage({
            messageId: 'om_first_dm_race',
            chatId: 'oc_dm_race',
            chatType: 'p2p',
            senderOpenId: 'ou_creator_race',
            senderType: 'user',
            messageType: 'text',
            rawContent: JSON.stringify({ text: 'hello' }),
            text: 'hello',
            mentions: [],
            createTimeMs: Date.now()
          })
          if (accepted && 'completion' in accepted && accepted.completion) {
            firstDmResult = await accepted.completion
          }
        }),
      registrationClient: regClient
    })

    const host = mockHost({
      capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
      settings: { callbackPort: 0, requestTimeoutSec: 300, autoConnect: true }
    })
    worker = await mountWorker(workerModule, { host })

    await worker.request('registration.start', { name: 'RaceBot', targetBot: 'RaceOrca' })
    for (let i = 0; i < 30; i++) {
      const snap = await worker.request('bridge.getSnapshot')
      if (snap.registration.state === 'succeeded') break
      await new Promise((r) => setTimeout(r, 15))
    }

    const snap = await worker.request('bridge.getSnapshot')
    assert.equal(snap.registration.state, 'succeeded')
    assert.deepEqual(firstDmResult, { handled: true, reason: 'pair_success' })
    assert.equal(snap.bots[0].ownerStatus, 'paired')
    assert.deepEqual(worker.refusals, [])
  })

  test('handles config.export and config.import RPCs without exposing App Secret', async () => {
    const startedAppIds: string[] = []
    workerModule.setWorkerTestOverrides({
      runtimeFilePath: null,
      clientFactory: (bot) => {
        startedAppIds.push(bot.appId)
        return new StubFeishuClient()
      },
      dispatcher: { dispatch: async () => ({ accepted: true, statusCode: 200 }) }
    })

    const host = mockHost({
      capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
      settings: { callbackPort: 0, requestTimeoutSec: 300, autoConnect: true }
    })
    worker = await mountWorker(workerModule, { host })

    await worker.request('bot.create', {
      name: 'Alpha',
      appId: 'cli_alpha',
      appSecret: 'VAULT_SECRET_ALPHA',
      targetBot: 'AlphaBot',
      webhookUrl: 'https://hooks.orca.local/alpha',
      allowedChatIds: 'oc_grp_a'
    })

    const exported = await worker.request('config.export')
    assert.equal(exported.backup.schemaVersion, 1)
    assert.equal(exported.backup.includesAppSecrets, false)
    assert.equal(exported.backup.bots.length, 1)
    assert.ok(!exported.json.includes('VAULT_SECRET_ALPHA'))
    assert.ok(exported.json.includes('https://hooks.orca.local/alpha'))

    // Modify exported JSON: update Alpha + add Beta (new without secret).
    const payload = {
      ...exported.backup,
      bots: [
        { ...exported.backup.bots[0], name: 'Alpha Updated', groupReplyMode: 'owner-dm' as const },
        {
          name: 'Beta Imported',
          appId: 'cli_beta',
          domain: 'lark' as const,
          targetBot: 'BetaBot',
          webhookUrl: 'https://hooks.orca.local/beta',
          botRoutes: [],
          allowedGroups: [],
          allowGroupPrefixWithoutMention: false,
          groupReplyMode: 'in-place' as const,
          autoConnect: true,
          owner: null
        }
      ]
    }

    startedAppIds.length = 0
    const imported = await worker.request('config.import', { json: JSON.stringify(payload) })
    assert.equal(imported.added, 1)
    assert.equal(imported.updated, 1)
    assert.equal(imported.needsAppSecret, 1)
    assert.equal(imported.snapshot.bots.length, 2)

    const alpha = imported.snapshot.bots.find((b) => b.appId === 'cli_alpha')!
    const beta = imported.snapshot.bots.find((b) => b.appId === 'cli_beta')!
    assert.equal(alpha.name, 'Alpha Updated')
    assert.equal(alpha.hasAppSecret, true)
    assert.equal(beta.hasAppSecret, false)
    assert.equal(beta.connection.state, 'offline')
    assert.ok(!startedAppIds.includes('cli_beta'))
    assert.deepEqual(worker.refusals, [])
  })

  test('draft.save / draft.get / draft.clear persist silently without snapshot broadcasts and never write appSecret to storage', async () => {
    workerModule.setWorkerTestOverrides({
      runtimeFilePath: null,
      clientFactory: () => new StubFeishuClient(),
      dispatcher: { dispatch: async () => ({ accepted: true, statusCode: 200 }) }
    })

    const host = mockHost({
      capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
      settings: { callbackPort: 0, requestTimeoutSec: 300, autoConnect: true }
    })
    worker = await mountWorker(workerModule, { host })

    assert.equal(await worker.request('draft.get'), null)

    const postsBefore = worker.posts.length
    await worker.request('draft.save', {
      activeTab: 'bots',
      addMode: 'manual',
      addDraft: {
        name: 'HalfFilled',
        appId: 'cli_half',
        appSecret: 'SECRET_MUST_STAY_IN_RAM',
        domain: 'https://open.feishu.cn',
        targetBot: 'HalfBot',
        webhookUrl: 'https://hooks.orca.local/half',
        copyOwnerFromBotId: ''
      },
      updatedAt: Date.now()
    })

    // Zero snapshot broadcasts on draft.save!
    assert.equal(worker.posts.length, postsBefore)

    // In-memory draft retains secret for same-session panel remount.
    const fetched = await worker.request('draft.get')
    assert.equal(fetched?.addDraft?.name, 'HalfFilled')
    assert.equal(fetched?.addDraft?.appSecret, 'SECRET_MUST_STAY_IN_RAM')

    // Disk storage strictly strips appSecret!
    const storageDump = JSON.stringify(host.data().storage)
    assert.ok(!storageDump.includes('SECRET_MUST_STAY_IN_RAM'))
    assert.ok(storageDump.includes('HalfFilled'))

    // Clear scope also emits zero snapshot broadcasts.
    await worker.request('draft.clear', { scope: 'add' })
    assert.equal(worker.posts.length, postsBefore)
    const afterClear = await worker.request('draft.get')
    assert.equal(afterClear?.addDraft, undefined)
    assert.deepEqual(worker.refusals, [])
  })

  test('supports orcaBots.refresh, bot.addRoute/removeRoute, and webhook auto-reuse across manual and one-click RPCs', async () => {
    let poll = 0
    const regClient = new AppRegistrationClient({
      sleep: async () => undefined,
      fetchImpl: (async () => {
        poll++
        if (poll === 1) {
          return new Response(
            JSON.stringify({
              device_code: 'dev_reuse',
              user_code: 'REUSE1',
              verification_uri_complete: 'https://open.feishu.cn/page/launcher?user_code=REUSE1',
              expire_in: 300,
              interval: 1
            })
          )
        }
        return new Response(
          JSON.stringify({
            client_id: 'cli_oneclick_reuse',
            client_secret: 'sec_oneclick_reuse',
            user_info: { open_id: 'ou_creator_reuse', tenant_brand: 'feishu' }
          })
        )
      }) as typeof fetch
    })

    let localBots = [{ id: 'orca-dev', name: '开发专家', dirName: 'bot-8', agent: 'antigravity' }]
    workerModule.setWorkerTestOverrides({
      runtimeFilePath: null,
      clientFactory: () => new StubFeishuClient(),
      dispatcher: { dispatch: async () => ({ accepted: true, statusCode: 200 }) },
      registrationClient: regClient,
      discoverLocalOrcaBots: async () => localBots
    })

    const host = mockHost({
      capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
      settings: { callbackPort: 0, requestTimeoutSec: 300, autoConnect: true }
    })
    worker = await mountWorker(workerModule, { host })

    // Initial snapshot includes discovered local Orca bots.
    const snap0 = await worker.request('bridge.getSnapshot')
    assert.equal(snap0.localOrcaBots.length, 1)
    assert.equal(snap0.localOrcaBots[0].name, '开发专家')

    // On-demand refresh picks up newly added local bot.
    localBots = [
      ...localBots,
      { id: 'orca-prod', name: '产品专家', dirName: 'bot-3', agent: 'claude' }
    ]
    const refreshed = await worker.request('orcaBots.refresh')
    assert.equal(refreshed.localOrcaBots.length, 2)

    // Create Bot 1 with real webhook URL.
    const afterBot1 = await worker.request('bot.create', {
      name: 'DevPrimary',
      appId: 'cli_dev_primary',
      appSecret: 'sec_dev_primary',
      targetBot: '开发专家',
      webhookUrl: 'https://hooks.orca.local/secret-primary-dev-999'
    })
    assert.ok(afterBot1.knownWebhookBots['开发专家'])
    assert.ok(!JSON.stringify(afterBot1).includes('secret-primary-dev-999'))

    // Create Bot 2 with reuseWebhookFromBot (no raw URL passed by panel).
    const afterBot2 = await worker.request('bot.create', {
      name: 'DevSecondary',
      appId: 'cli_dev_secondary',
      appSecret: 'sec_dev_secondary',
      targetBot: '开发专家',
      reuseWebhookFromBot: '开发专家'
    })
    const bot2 = afterBot2.bots.find((b) => b.appId === 'cli_dev_secondary')!
    assert.equal(bot2.webhookConfigured, true)
    assert.equal(bot2.webhookUrlPreview, 'https://hooks.orca.local/…')
    assert.ok(!JSON.stringify(afterBot2).includes('secret-primary-dev-999'))

    // Add secondary route to Bot 1 using explicit URL, then reuse it on Bot 2 via bot.addRoute!
    const afterRoute1 = await worker.request('bot.addRoute', {
      botId: afterBot1.bots[0].id,
      routeName: '产品专家',
      webhookUrl: 'https://hooks.orca.local/secret-product-888'
    })
    assert.ok(afterRoute1.knownWebhookBots['产品专家'])
    assert.ok(!JSON.stringify(afterRoute1).includes('secret-product-888'))

    const afterRoute2 = await worker.request('bot.addRoute', {
      botId: bot2.id,
      routeName: '产品专家',
      reuseWebhookFromBot: '产品专家'
    })
    const bot2WithRoute = afterRoute2.bots.find((b) => b.id === bot2.id)!
    assert.ok(bot2WithRoute.routes.some((r) => !r.isDefault && r.name === '产品专家' && r.webhookConfigured))

    // Remove secondary route cleanly.
    const afterRemove = await worker.request('bot.removeRoute', {
      botId: bot2.id,
      routeName: '产品专家'
    })
    assert.ok(!afterRemove.bots.find((b) => b.id === bot2.id)!.routes.some((r) => r.name === '产品专家'))

    // One-click registration with reuseWebhookFromBot resolves saved URL on completion.
    await worker.request('registration.start', {
      name: 'OneClickDev',
      targetBot: '开发专家',
      reuseWebhookFromBot: '开发专家'
    })
    for (let i = 0; i < 30; i++) {
      const snap = await worker.request('bridge.getSnapshot')
      if (snap.registration.state === 'succeeded') break
      await new Promise((r) => setTimeout(r, 15))
    }
    const finalSnap = await worker.request('bridge.getSnapshot')
    const oneClickBot = finalSnap.bots.find((b) => b.appId === 'cli_oneclick_reuse')!
    assert.equal(oneClickBot.webhookConfigured, true)
    assert.equal(oneClickBot.webhookUrlPreview, 'https://hooks.orca.local/…')
    assert.ok(!JSON.stringify(finalSnap).includes('secret-primary-dev-999'))
    assert.deepEqual(worker.refusals, [])
  })
  test('panel RPC answers and posts are strict JSON (no undefined values, finite numbers only)', async () => {
    workerModule.setWorkerTestOverrides({
      runtimeFilePath: null,
      clientFactory: () => new StubFeishuClient(),
      dispatcher: { dispatch: async () => ({ accepted: true, statusCode: 200 }) }
    })
    worker = await mountWorker(workerModule, {
      host: mockHost({
        capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
        settings: { callbackPort: 0, requestTimeoutSec: 300, autoConnect: true }
      })
    })
    // Orca forks the host with `serialization: 'advanced'` and validates answers with zod `z.json()`,
    // which rejects `undefined` object values ("answered with a non-JSON value").
    const bad = (v: unknown, path = '$'): string | null => {
      if (v === undefined) return path
      if (typeof v === 'number') return Number.isFinite(v) ? null : path
      if (Array.isArray(v)) { for (const [i, x] of v.entries()) { const b = bad(x, `${path}[${i}]`); if (b) return b } return null }
      if (v && typeof v === 'object') { for (const [k, x] of Object.entries(v)) { const b = bad(x, `${path}.${k}`); if (b) return b } }
      return null
    }
    const created = await worker.request('bot.create', { name: 'J', appId: 'cli_j', appSecret: 's', targetBot: 'JBot', webhookUrl: 'https://hooks.local/j' })
    const botId = created.bots[0].id
    const pair = await worker.request('owner.generateCode', { botId })
    await worker.request('owner.revoke', { botId })
    const answers = [created, pair, await worker.request('bridge.getSnapshot'), await worker.request('registration.cancel')]
    for (const a of answers) assert.equal(bad(a), null)
    for (const p of worker.posts) assert.equal(bad(p.payload), null, p.event)
    assert.deepEqual(worker.refusals, [])
  })

  test('syncs stable mcp-bridge.ts on activation and writes strictly JSON-clean values to orca.storage', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'feishu-worker-mcp-'))
    const stablePath = join(dir, 'mcp-bridge.ts')
    const messageHandlers: FeishuMessageHandler[] = []
    try {
      workerModule.setWorkerTestOverrides({
        runtimeFilePath: null,
        mcpBridgeTargetPath: stablePath,
        clientFactory: () =>
          new StubFeishuClient('ou_bot_stable', (onMessage) => {
            messageHandlers.push(onMessage)
          }),
        dispatcher: { dispatch: async () => ({ accepted: true, statusCode: 200 }) }
      })
      const host = mockHost({
        capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
        settings: { callbackPort: 0, requestTimeoutSec: 300, autoConnect: true }
      })
      worker = await mountWorker(workerModule, { host })

      const snap0 = await worker.request('bridge.getSnapshot')
      assert.equal(snap0.setup.mcpBridgePath, stablePath)
      const syncedContent = await readFile(stablePath, 'utf8')
      const repoContent = await readFile(join(process.cwd(), 'scripts', 'mcp-bridge.ts'), 'utf8')
      assert.equal(syncedContent, repoContent)

      const created = await worker.request('bot.create', {
        name: 'WorkerStrict',
        appId: 'cli_ws_strict',
        appSecret: 'sec_ws_strict',
        targetBot: 'StrictBot',
        webhookUrl: 'https://hooks.local/strict-worker'
      })
      const botId = created.bots[0].id
      const { code } = await worker.request('owner.generateCode', { botId })
      const onMessageHandler = messageHandlers[0]
      assert.ok(onMessageHandler)

      const pairAccepted = await onMessageHandler({
        messageId: 'om_worker_pair',
        chatId: 'oc_worker_dm',
        chatType: 'p2p',
        senderOpenId: 'ou_worker_owner',
        senderType: 'user',
        messageType: 'text',
        rawContent: JSON.stringify({ text: `/pair ${code}` }),
        text: `/pair ${code}`,
        mentions: [],
        createTimeMs: Date.now()
      })
      if (pairAccepted && 'completion' in pairAccepted && pairAccepted.completion) await pairAccepted.completion

      const msgAccepted = await onMessageHandler({
        messageId: 'om_worker_msg',
        chatId: 'oc_worker_dm',
        chatType: 'p2p',
        senderOpenId: 'ou_worker_owner',
        senderType: 'user',
        messageType: 'text',
        rawContent: JSON.stringify({ text: 'ping from worker' }),
        text: 'ping from worker',
        mentions: [],
        createTimeMs: Date.now()
      })
      if (msgAccepted && 'completion' in msgAccepted && msgAccepted.completion) {
        const res = await msgAccepted.completion
        assert.equal((res as { reason?: string }).reason, 'dispatched')
      }

      assert.equal(findUndefined(host.data().storage), null)
      assert.deepEqual(worker.refusals, [])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('serves requests.query, usage.report, usage.refresh, and history maintenance RPCs end-to-end', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'feishu-worker-usage-'))
    const now = Date.parse('2026-12-09T06:00:00Z')
    try {
      const claudeProj = join(dir, 'claude', 'projects', '-Users-demo--orca-bots-bot-1')
      await mkdir(claudeProj, { recursive: true })

      let dispatchedRequestId = ''
      const handlers: FeishuMessageHandler[] = []
      workerModule.setWorkerTestOverrides({
        runtimeFilePath: null,
        now: () => now,
        usageTracker: new UsageTracker({
          orcaAppDataDir: join(dir, 'appdata'),
          orcaBotsDir: join(dir, 'bots'),
          claudeConfigDir: join(dir, 'claude'),
          codexHomeDir: join(dir, 'codex'),
          agySessionsDir: join(dir, 'appdata', 'agy-sessions'),
          now: () => now
        }),
        clientFactory: () => new StubFeishuClient('ou_usage_bot', (h) => { handlers.push(h) }),
        dispatcher: {
          dispatch: async (payload) => {
            dispatchedRequestId = payload.request_id
            return { accepted: true, statusCode: 200 }
          }
        }
      })

      const host = mockHost({
        capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
        settings: { callbackPort: 0, requestTimeoutSec: 300, autoConnect: true }
      })
      worker = await mountWorker(workerModule, { host })

      const created = await worker.request('bot.create', {
        name: 'UsageBot',
        appId: 'cli_usage',
        appSecret: 'sec_usage',
        targetBot: 'UsageOrca',
        webhookUrl: 'https://hooks.local/usage'
      })
      const botId = created.bots[0].id
      const { code } = await worker.request('owner.generateCode', { botId })
      const onMsg = handlers[0]
      const pairRes = await onMsg({
        messageId: 'om_pair_u',
        chatId: 'oc_dm_u',
        chatType: 'p2p',
        senderOpenId: 'ou_owner_u',
        senderType: 'user',
        messageType: 'text',
        rawContent: JSON.stringify({ text: `/pair ${code}` }),
        text: `/pair ${code}`,
        mentions: [],
        createTimeMs: now
      })
      if (pairRes && 'completion' in pairRes && pairRes.completion) await pairRes.completion

      const reqRes = await onMsg({
        messageId: 'om_req_u',
        chatId: 'oc_dm_u',
        chatType: 'p2p',
        senderOpenId: 'ou_owner_u',
        senderType: 'user',
        messageType: 'text',
        rawContent: JSON.stringify({ text: 'check token usage' }),
        text: 'check token usage',
        mentions: [],
        createTimeMs: now
      })
      if (reqRes && 'completion' in reqRes && reqRes.completion) await reqRes.completion
      assert.ok(dispatchedRequestId.startsWith('req_'))

      // Write matching Claude log and run `usage.refresh`
      const claudeLogPath = join(claudeProj, 'native-u1.jsonl')
      await writeFile(
        claudeLogPath,
        [
          JSON.stringify({ type: 'user', timestamp: '2026-12-09T06:00:00Z', message: { role: 'user', content: `request_id: ${dispatchedRequestId} check token usage` } }),
          JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T06:00:02Z', message: { id: 'm_u1', model: 'claude-sonnet-4-5', usage: { input_tokens: 1000, output_tokens: 500 } } })
        ].join('\n'),
        'utf8'
      )
      await utimes(claudeLogPath, new Date(now + 2000), new Date(now + 2000))

      const refreshed = await worker.request('usage.refresh', { windowHours: 24 })
      assert.equal(refreshed.updated, 1)
      assert.equal(refreshed.report.totals.tokens.total, 1500)

      // Delete the rotated log and re-run `usage.refresh`: previously attributed tokens & rollup must NOT be zeroed!
      await rm(claudeLogPath, { force: true })
      const refreshedAfterDelete = await worker.request('usage.refresh', { windowHours: 24 })
      assert.equal(refreshedAfterDelete.updated, 0)
      assert.equal(refreshedAfterDelete.report.totals.tokens.total, 1500)

      const convo = await worker.request('conversation.get', { requestId: dispatchedRequestId })
      assert.deepEqual(convo.items.map((r) => r.requestId), [dispatchedRequestId])
      assert.deepEqual(convo.relayHops, [])
      // Fallback-scan attribution has no Orca session id, so local context degrades with a reason.
      const ctx = await worker.request('conversation.localContext', { requestId: dispatchedRequestId })
      assert.equal(ctx.source, 'none')
      assert.match(ctx.reason ?? '', /补算/)

      const queried = await worker.request('requests.query', { keyword: 'token usage' })
      assert.equal(queried.total, 1)
      assert.equal(queried.items[0].usage?.total.total, 1500)
      assert.equal(queried.summary.totalTokens, 1500)

      const stats = await worker.request('history.stats')
      assert.equal(stats.requestCount, 1)

      const compacted = await worker.request('history.compact')
      assert.equal(compacted.storage.requestCount, 1)

      const cleared = await worker.request('history.clear')
      assert.equal(cleared.afterCount, 0)
      assert.equal(cleared.snapshot.bots.length, 1) // Bot config preserved!
      assert.equal(cleared.snapshot.bots[0].ownerStatus, 'paired') // Owner pairing preserved!
      assert.deepEqual(worker.refusals, [])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('opens the Bot home folder workspace via workspace.list + workspace.open and degrades without it', async () => {
    workerModule.setWorkerTestOverrides({
      runtimeFilePath: null,
      discoverLocalOrcaBots: async () => [{ id: 'ob_1', name: 'CoderBot', dirName: 'bot-3' }],
      dispatcher: { dispatch: async () => ({ accepted: true, statusCode: 200 }) }
    })
    const host = mockHost({
      capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show', 'workspace:read', 'workspace:write'],
      settings: { callbackPort: 0, requestTimeoutSec: 300, autoConnect: true },
      results: {
        'workspace.list': {
          workspaces: [
            { id: 'wt:repo', kind: 'worktree', name: 'repo', path: '/Users/demo/code/bot-3', branch: 'main', hostId: 'local' },
            { id: 'folder:home3', kind: 'folder', name: 'CoderBot', path: '/Users/demo/.orca/bots/bot-3/', branch: null, hostId: null }
          ],
          truncated: false
        },
        'workspace.open': { opened: true }
      }
    })
    worker = await mountWorker(workerModule, { host })

    assert.deepEqual(await worker.request('bot.openWorkspace', { targetBot: 'coderbot' }), { opened: true })
    assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: 'folder:home3' }])

    const missing = await worker.request('bot.openWorkspace', { targetBot: 'GhostBot' })
    assert.equal(missing.opened, false)
    assert.equal(host.callsOf('workspace.open').length, 1)
    assert.deepEqual(worker.refusals, [])
  })

  test('enforces enableUsageAttribution default=true, blocks local scans when false, and toggles cleanly at runtime', async () => {
    // parseGlobalSettings defaults enableUsageAttribution to true when omitted.
    assert.equal(workerModule.parseGlobalSettings({}).enableUsageAttribution, true)
    assert.equal(workerModule.parseGlobalSettings({ enableUsageAttribution: false }).enableUsageAttribution, false)

    const dir = await mkdtemp(join(tmpdir(), 'feishu-worker-toggle-'))
    const now = Date.parse('2026-12-09T06:00:00Z')
    try {
      const claudeProj = join(dir, 'claude', 'projects', '-Users-demo--orca-bots-bot-1')
      await mkdir(claudeProj, { recursive: true })

      let dispatchedRequestId = ''
      const handlers: FeishuMessageHandler[] = []
      workerModule.setWorkerTestOverrides({
        runtimeFilePath: null,
        startupUsageRefreshDelayMs: 25,
        now: () => now,
        usageTracker: new UsageTracker({
          orcaAppDataDir: join(dir, 'appdata'),
          orcaBotsDir: join(dir, 'bots'),
          claudeConfigDir: join(dir, 'claude'),
          codexHomeDir: join(dir, 'codex'),
          agySessionsDir: join(dir, 'appdata', 'agy-sessions'),
          now: () => now
        }),
        clientFactory: () => new StubFeishuClient('ou_toggle_bot', (h) => { handlers.push(h) }),
        dispatcher: {
          dispatch: async (payload) => {
            dispatchedRequestId = payload.request_id
            return { accepted: true, statusCode: 200 }
          }
        }
      })

      const host = mockHost({
        capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
        settings: { callbackPort: 0, requestTimeoutSec: 300, autoConnect: true, enableUsageAttribution: false }
      })
      worker = await mountWorker(workerModule, { host })

      const snap0 = await worker.request('bridge.getSnapshot')
      assert.equal(snap0.settings.enableUsageAttribution, false)

      const created = await worker.request('bot.create', {
        name: 'ToggleBot',
        appId: 'cli_toggle',
        appSecret: 'sec_toggle',
        targetBot: 'ToggleOrca',
        webhookUrl: 'https://hooks.local/toggle'
      })
      const botId = created.bots[0].id
      const { code } = await worker.request('owner.generateCode', { botId })
      const onMsg = handlers[0]
      const pairRes = await onMsg({
        messageId: 'om_pair_t',
        chatId: 'oc_dm_t',
        chatType: 'p2p',
        senderOpenId: 'ou_owner_t',
        senderType: 'user',
        messageType: 'text',
        rawContent: JSON.stringify({ text: `/pair ${code}` }),
        text: `/pair ${code}`,
        mentions: [],
        createTimeMs: now
      })
      if (pairRes && 'completion' in pairRes && pairRes.completion) await pairRes.completion

      const reqRes = await onMsg({
        messageId: 'om_req_t',
        chatId: 'oc_dm_t',
        chatType: 'p2p',
        senderOpenId: 'ou_owner_t',
        senderType: 'user',
        messageType: 'text',
        rawContent: JSON.stringify({ text: 'test usage toggle' }),
        text: 'test usage toggle',
        mentions: [],
        createTimeMs: now
      })
      if (reqRes && 'completion' in reqRes && reqRes.completion) await reqRes.completion

      // Put a matching Claude log on disk while attribution is disabled.
      const claudeLogPath = join(claudeProj, 'native-toggle.jsonl')
      await writeFile(
        claudeLogPath,
        [
          JSON.stringify({ type: 'user', timestamp: '2026-12-09T06:00:00Z', message: { role: 'user', content: `request_id: ${dispatchedRequestId} test usage toggle` } }),
          JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T06:00:02Z', message: { id: 'm_t1', model: 'claude-sonnet-4-5', usage: { input_tokens: 1000, output_tokens: 500 } } })
        ].join('\n'),
        'utf8'
      )
      await utimes(claudeLogPath, new Date(now + 2000), new Date(now + 2000))

      // While disabled: usage.refresh MUST NOT read the log and returns disabled=true.
      const blocked = await worker.request('usage.refresh', { windowHours: 24 })
      assert.equal(blocked.disabled, true)
      assert.equal(blocked.scanned, 0)
      assert.equal(blocked.updated, 0)
      assert.equal(blocked.report.totals.tokens.total, 0)

      // Enable at runtime via RPC -> persists to orca.settings and resumes attribution.
      const enabledSnap = await worker.request('settings.setUsageAttribution', { enabled: true })
      assert.equal(enabledSnap.settings.enableUsageAttribution, true)
      assert.equal(host.data().settings.enableUsageAttribution, true)

      const resumed = await worker.request('usage.refresh', { windowHours: 24 })
      assert.equal(resumed.disabled, undefined)
      assert.equal(resumed.updated, 1)
      assert.equal(resumed.report.totals.tokens.total, 1500)

      // Disable again at runtime -> preserves historical rollup in storage:own, blocks further scans.
      const disabledSnap = await worker.request('settings.setUsageAttribution', { enabled: false })
      assert.equal(disabledSnap.settings.enableUsageAttribution, false)
      assert.equal(host.data().settings.enableUsageAttribution, false)

      const blockedAgain = await worker.request('usage.refresh', { windowHours: 24 })
      assert.equal(blockedAgain.disabled, true)
      assert.equal(blockedAgain.scanned, 0)
      assert.equal(blockedAgain.report.totals.tokens.total, 1500)
      assert.deepEqual(worker.refusals, [])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('parses and clamps group relay settings and persists updates via settings.setGroupRelay RPC', async () => {
    assert.equal(workerModule.parseGlobalSettings({}).enableGroupRelay, true)
    assert.equal(workerModule.parseGlobalSettings({}).groupRelayMaxRounds, 3)
    assert.equal(workerModule.parseGlobalSettings({ enableGroupRelay: false }).enableGroupRelay, false)
    assert.equal(workerModule.parseGlobalSettings({ groupRelayMaxRounds: 99 }).groupRelayMaxRounds, 5)
    assert.equal(workerModule.parseGlobalSettings({ groupRelayMaxRounds: 0 }).groupRelayMaxRounds, 1)
    assert.equal(workerModule.parseGlobalSettings({ groupRelayMaxRounds: -10 }).groupRelayMaxRounds, 1)

    workerModule.setWorkerTestOverrides({
      runtimeFilePath: null,
      clientFactory: () => new StubFeishuClient(),
      dispatcher: { dispatch: async () => ({ accepted: true, statusCode: 200 }) }
    })

    const host = mockHost({
      capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
      settings: { callbackPort: 0, requestTimeoutSec: 300, autoConnect: true, enableGroupRelay: true, groupRelayMaxRounds: 3 }
    })
    worker = await mountWorker(workerModule, { host })

    const s1 = await worker.request('settings.setGroupRelay', { maxRounds: 2 })
    assert.equal(s1.settings.groupRelayMaxRounds, 2)
    assert.equal(host.data().settings.groupRelayMaxRounds, 2)

    const s2 = await worker.request('settings.setGroupRelay', { maxRounds: 99 })
    assert.equal(s2.settings.groupRelayMaxRounds, 5)
    assert.equal(host.data().settings.groupRelayMaxRounds, 5)

    const s3 = await worker.request('settings.setGroupRelay', { enabled: false })
    assert.equal(s3.settings.enableGroupRelay, false)
    assert.equal(host.data().settings.enableGroupRelay, false)
    assert.deepEqual(worker.refusals, [])
  })

  test('cloneJsonValue matches JSON.parse(JSON.stringify(v)) edge semantics for zod z.json() IPC', () => {
    assert.equal(workerModule.cloneJsonValue(undefined), undefined)
    assert.equal(workerModule.cloneJsonValue(null), null)
    assert.equal(workerModule.cloneJsonValue(NaN), null)
    assert.equal(workerModule.cloneJsonValue(Infinity), null)
    assert.equal(workerModule.cloneJsonValue(-Infinity), null)
    assert.equal(Object.is(workerModule.cloneJsonValue(-0), 0), true)
    assert.equal(workerModule.cloneJsonValue(new Date('2026-12-28T00:00:00.000Z')), '2026-12-28T00:00:00.000Z')
    assert.equal(workerModule.cloneJsonValue(new Date(NaN)), null)
    assert.equal(workerModule.cloneJsonValue({ toJSON: () => undefined }), undefined)

    // eslint-disable-next-line no-sparse-arrays
    const sparse = [1, , 3]
    const complex = {
      keep: 'ok',
      dropUndef: undefined,
      dropFn: () => 1,
      dropSym: Symbol('x'),
      nanVal: NaN,
      infVal: Infinity,
      negZero: -0,
      dateVal: new Date('2026-12-28T12:34:56.000Z'),
      badDate: new Date(NaN),
      arr: [1, undefined, () => 2, Symbol('y'), NaN, Infinity, { toJSON: () => undefined }, { a: undefined, b: 2 }],
      sparse,
      customToJson: {
        toJSON(key: string) {
          return { key, nestedUndef: undefined, nestedNan: NaN, nestedDate: new Date('2026-01-01T00:00:00.000Z') }
        }
      },
      returnedToJsonIgnored: {
        toJSON() {
          return { keep: 1, toJSON: () => 'should-not-run' }
        }
      },
      dropViaToJson: { toJSON: () => undefined },
      boxed: [new Number(42), new Number(NaN), new String('hi'), new Boolean(false)]
    }

    const cloned = workerModule.cloneJsonValue(complex)
    const viaJson = JSON.parse(JSON.stringify(complex))
    assert.deepEqual(cloned, viaJson)
    assert.equal(Object.is((cloned as Record<string, unknown>).negZero, 0), true)

    // __proto__ own property handled without mutating Object.prototype
    const protoPayload = JSON.parse('{"__proto__":{"polluted":true},"ok":1}') as Record<string, unknown>
    const protoCloned = workerModule.cloneJsonValue(protoPayload) as Record<string, unknown>
    assert.equal(Object.prototype.hasOwnProperty.call(protoCloned, '__proto__'), true)
    assert.deepEqual(Object.getOwnPropertyDescriptor(protoCloned, '__proto__')?.value, { polluted: true })
    assert.equal(({} as Record<string, unknown>).polluted, undefined)
  })
})
