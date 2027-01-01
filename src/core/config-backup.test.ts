import { assert, describe, test } from 'orca/testing'
import { MemorySecrets, MemoryStorage } from '../../tests/helpers'
import type { FeishuClient, FeishuMessageHandler, FeishuStatusHandler } from '../feishu/types'
import {
  CONFIG_BACKUP_SCHEMA_VERSION,
  DEFAULT_GLOBAL_SETTINGS,
  FEISHU_OPEN_DOMAIN,
  LARK_OPEN_DOMAIN,
  secretKeyForBot,
  type BotConnectionSnapshot,
  type PanelDraftState
} from '../types'
import { BotManager } from './bot-manager'
import { MAX_IMPORT_BOTS, parseAndValidateConfigBackup } from './config-backup'
import { normalizePanelDraft, PanelDraftStore, stripDraftSecretsForStorage } from './draft-store'
import { parseExtraBotRoutes } from './routes'
import { BridgeStore, STORAGE_KEYS } from './store'

class StubClient implements FeishuClient {
  status: BotConnectionSnapshot = {
    state: 'offline',
    since: 0,
    botOpenId: 'ou_stub',
    botInfoStatus: 'ok',
    botInfoRetryCount: 0
  }
  onStatus?: FeishuStatusHandler

  async start(_onMsg: FeishuMessageHandler, onStatus?: FeishuStatusHandler): Promise<void> {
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
  async refreshBotInfo() {
    return { openId: 'ou_stub' }
  }
  async addReaction() {
    return 'rx'
  }
  async deleteReaction() {}
  async replyCard() {
    return { messageId: 'om_r', repliedInThread: false }
  }
  async patchCard() {}
  async replyText() {
    return { messageId: 'om_t', repliedInThread: false }
  }
  async sendCard() {
    return { messageId: 'om_s' }
  }
  async getMessage() {
    return []
  }
}

async function pairedImport(mode: 'all' | 'off' = 'all') {
  const storage = new MemoryStorage()
  const store = new BridgeStore(storage)
  let now = 100
  const manager = new BotManager({
    store, secrets: new MemorySecrets(), dispatcher: { dispatch: async () => ({ accepted: true }) },
    getSettings: () => ({ ...DEFAULT_GLOBAL_SETTINGS, autoConnect: false }), now: () => now
  })
  const { id } = await manager.createBot({
    name: 'Example', appId: 'example', targetBot: 'Example', appSecret: 'fixture',
    webhookUrl: 'https://example.invalid/hook', needsYouMode: mode
  })
  const owner = { ownerOpenId: 'owner-a', ownerDmChatId: 'chat-a', pairedAt: 10 }
  await store.saveOwnerState(id, owner)
  const { backup } = await manager.exportConfig()
  now = 200
  const restore = (fields: Partial<typeof backup.bots[number]>) => manager.importConfig(JSON.stringify({
    ...backup, bots: [{ ...backup.bots[0], needsYouMode: 'urgent-only', ...fields }]
  }))
  return { storage, store, manager, id, owner, restore }
}

describe('Config backup export & import validation', () => {
  test('backs up the delivery mode without carrying over the source cutoff', async () => {
    const store = new BridgeStore(new MemoryStorage())
    let now = 100
    const manager = new BotManager({
      store, secrets: new MemorySecrets(), dispatcher: { dispatch: async () => ({ accepted: true }) },
      getSettings: () => ({ ...DEFAULT_GLOBAL_SETTINGS, autoConnect: false }), now: () => now
    })
    try {
      const bot = await manager.createBot({ name: 'Example', appId: 'example', targetBot: 'Example',
        appSecret: 'fixture', needsYouMode: 'urgent-only' })
      const { backup, json } = await manager.exportConfig()
      assert.equal(backup.bots[0].needsYouMode, 'urgent-only')
      assert.equal(json.includes('needsYouSince'), false)
      now = 200
      await manager.updateBot({ botId: bot.id, needsYouMode: 'all' })
      await manager.importConfig(json)
      assert.equal(store.getBot(bot.id)?.needsYouSince, 100)
      await manager.updateBot({ botId: bot.id, needsYouMode: 'off' })
      const restored = await manager.importConfig(json)
      assert.equal(restored.snapshot.bots[0].needsYouMode, 'urgent-only')
      assert.equal(restored.snapshot.bots[0].enableNeedsYou, true)
      assert.equal(store.getBot(bot.id)?.needsYouSince, 200)
    } finally { await manager.dispose() }
  })

  test('starts a fresh delivery window for each change to the imported owner binding', async () => {
    for (const change of [{ ownerOpenId: 'owner-b' }, { ownerDmChatId: 'chat-b' }, { pairedAt: 20 }]) {
      const { store, manager, id, owner, restore } = await pairedImport()
      try {
        await restore({ owner: { ...owner, ...change } })
        assert.deepEqual(store.getOwnerState(id), { ...owner, ...change })
        assert.equal(store.getBot(id)?.needsYouSince, 200)
      } finally { await manager.dispose() }
    }
  })

  test('preserves the delivery window for equivalent owner and group bindings', async () => {
    const { store, manager, id, owner, restore } = await pairedImport()
    try {
      await store.saveBot({ ...store.getBot(id)!, groupWebhookUrl: ' https://example.invalid/group ' })
      await store.saveOwnerState(id, { ...owner, ownerOpenId: ' owner-a ', ownerDmChatId: ' chat-a ' })
      await restore({ owner, groupWebhookUrl: 'https://example.invalid/group' })
      assert.equal(store.getBot(id)?.needsYouSince, 100)
    } finally { await manager.dispose() }
  })

  test('an unpaired backup cannot opt a local owner into delivery', async () => {
    const { store, manager, id, owner, restore } = await pairedImport('off')
    try {
      await restore({ owner: null })
      assert.deepEqual(store.getOwnerState(id), owner)
      assert.equal(store.getBot(id)?.needsYouMode, 'off')
      assert.equal(store.getBot(id)?.needsYouSince, undefined)
    } finally { await manager.dispose() }
  })

  test('a failed owner write leaves delivery disabled in memory and after restart', async () => {
    for (const mode of ['off', 'all'] as const) {
      const { storage, store, manager, id, owner, restore } = await pairedImport(mode)
      try {
        storage.onSet = key => {
          if (key === STORAGE_KEYS.owners) throw new Error('owner write failed')
        }
        await assert.rejects(() => restore({ owner: { ...owner, ownerOpenId: 'owner-b' } }), /owner write failed/)
        const reloaded = new BridgeStore(storage)
        await reloaded.load()
        for (const state of [store, reloaded]) {
          assert.deepEqual(state.getOwnerState(id), owner)
          assert.equal(state.getBot(id)?.needsYouMode, 'off')
          assert.equal(state.getBot(id)?.enableNeedsYou, false)
          assert.equal(state.getBot(id)?.needsYouSince, undefined)
        }
      } finally { await manager.dispose() }
    }
  })

  test('a failed activation cannot expose the previous delivery window to the new owner', async () => {
    const { storage, store, manager, id, owner, restore } = await pairedImport()
    try {
      const next = { ...owner, ownerOpenId: 'owner-b' }
      storage.onSet = key => {
        if (key === STORAGE_KEYS.bots && store.getOwnerState(id).ownerOpenId === next.ownerOpenId) {
          throw new Error('activation failed')
        }
      }
      await assert.rejects(() => restore({ owner: next }), /activation failed/)
      const reloaded = new BridgeStore(storage)
      await reloaded.load()
      assert.deepEqual(reloaded.getOwnerState(id), next)
      assert.equal(reloaded.getBot(id)?.needsYouMode, 'off')
      assert.equal(reloaded.getBot(id)?.needsYouSince, undefined)
    } finally { await manager.dispose() }
  })

  test('rejects invalid delivery modes in both drafts even with a legacy flag', () => {
    for (const key of ['addDraft', 'editDraft']) {
      assert.throws(() => normalizePanelDraft({ [key]: { needsYouMode: 'unknown', enableNeedsYou: true } }), /needsYouMode/)
    }
  })

  test('restores delivery preferences in both panel drafts, including legacy edits', () => {
    const draft = normalizePanelDraft({ addDraft: { needsYouMode: 'urgent-only' }, editDraft: { enableNeedsYou: true } })
    assert.equal(draft?.addDraft?.needsYouMode, 'urgent-only')
    assert.equal(draft?.editDraft?.needsYouMode, 'all')
  })

  test('exports versioned schema v1 with routes, allowlist, and owner while strictly excluding App Secret', async () => {
    const storage = new MemoryStorage()
    const secrets = new MemorySecrets()
    const store = new BridgeStore(storage)
    const now = 1_765_000_000_000

    const manager = new BotManager({
      store,
      secrets,
      dispatcher: { dispatch: async () => ({ accepted: true }) },
      getSettings: () => DEFAULT_GLOBAL_SETTINGS,
      clientFactory: () => new StubClient(),
      now: () => now
    })
    await manager.initialize()

    const bot = await manager.createBot({
      name: 'Coder',
      appId: 'cli_coder_100',
      appSecret: 'TOP_SECRET_DO_NOT_EXPORT_123',
      domain: LARK_OPEN_DOMAIN,
      targetBot: 'CoderBot',
      webhookUrl: 'https://hooks.orca.local/coder-token',
      groupWebhookUrl: 'https://group.invalid/test-hook',
      fastWebhookUrl: 'https://hooks.orca.local/fast-token',
      botRoutes: 'ReviewBot=https://hooks.orca.local/review-token\nOpsBot=https://hooks.orca.local/ops-token',
      allowedChatIds: 'oc_grp_1\noc_grp_2',
      allowGroupPrefixWithoutMention: true,
      groupReplyMode: 'owner-dm',
      sessionMode: 'new',
      enableOutboundMessages: true,
      enableAttachments: true,
      attachmentLookbackMinutes: 15,
      enableMemberAccess: true,
      groupAccess: { oc_grp_1: { wake: 'roster', roster: [{ openId: 'ou_mom', label: '妈妈', role: 'decider' }] }, oc_grp_2: { wake: 'all', allRole: 'member' } },
      memberRejectionText: '请联系管理员',
      allowedFileRoots: ['/Volumes/cases', '/tmp/approved'],
      autoConnect: true
    })

    await store.saveOwnerState(bot.id, {
      ownerOpenId: 'ou_owner_real',
      ownerDmChatId: 'oc_dm_real',
      ownerUnionId: 'on_union_real',
      ownerName: 'Yak',
      pairedAt: now - 10_000,
      pendingCode: { code: '999888', createdAt: now, expiresAt: now + 600_000, attempts: 0, maxAttempts: 5 }
    })

    const { backup, json } = await manager.exportConfig()
    assert.equal(backup.schemaVersion, CONFIG_BACKUP_SCHEMA_VERSION)
    assert.equal(backup.includesAppSecrets, false)
    assert.equal(backup.exportedAt, new Date(now).toISOString())
    assert.equal(backup.bots.length, 1)

    const exportedBot = backup.bots[0]
    assert.equal(exportedBot.name, 'Coder')
    assert.equal(exportedBot.appId, 'cli_coder_100')
    assert.equal(exportedBot.domain, 'lark')
    assert.equal(exportedBot.targetBot, 'CoderBot')
    assert.equal(exportedBot.webhookUrl, 'https://hooks.orca.local/coder-token')
    assert.equal(exportedBot.fastWebhookUrl, 'https://hooks.orca.local/fast-token')
    assert.equal(exportedBot.sessionMode, 'new')
    assert.equal(exportedBot.enableOutboundMessages, true)
    assert.equal(exportedBot.enableAttachments, true)
    assert.equal(exportedBot.attachmentLookbackMinutes, 15)
    assert.equal(exportedBot.enableMemberAccess, true)
    assert.equal(exportedBot.groupAccess?.oc_grp_1.roster?.[0].label, '妈妈')
    assert.equal(exportedBot.groupAccess?.oc_grp_2.wake, 'all')
    assert.equal(exportedBot.memberRejectionText, '请联系管理员')
    assert.equal(exportedBot.groupWebhookUrl, 'https://group.invalid/test-hook')
    await manager.updateBot({ botId: bot.id, groupWebhookUrl: '' })
    const restored = await manager.importConfig(json)
    assert.equal(store.getBot(bot.id)?.groupWebhookUrl, exportedBot.groupWebhookUrl)
    assert.equal(restored.snapshot.bots[0].groupWebhookUrlPreview, 'https://group.invalid/…')
    assert.ok(!JSON.stringify(restored.snapshot).includes('test-hook'))
    assert.equal(restored.snapshot.bots[0].groupAccess?.oc_grp_1.roster?.[0].role, 'decider')
    assert.equal(restored.snapshot.bots[0].enableMemberAccess, true)
    assert.equal(restored.snapshot.bots[0].enableAttachments, true)
    assert.equal(restored.snapshot.bots[0].attachmentLookbackMinutes, 15)
    const legacy = JSON.parse(json)
    delete legacy.bots[0].enableAttachments
    delete legacy.bots[0].attachmentLookbackMinutes
    delete legacy.bots[0].enableMemberAccess
    delete legacy.bots[0].groupAccess
    delete legacy.bots[0].memberRejectionText
    const migrated = await manager.importConfig(JSON.stringify(legacy))
    assert.equal(migrated.snapshot.bots[0].enableMemberAccess, false)
    assert.equal(migrated.snapshot.bots[0].enableAttachments, false)
    assert.equal(migrated.snapshot.bots[0].attachmentLookbackMinutes, 10)
    assert.deepEqual(Object.keys(migrated.snapshot.bots[0].groupAccess ?? {}), [])
    const invalid = JSON.parse(json)
    invalid.bots[0].groupAccess.oc_grp_1.roster[0].role = 'owner'
    assert.throws(() => parseAndValidateConfigBackup(JSON.stringify(invalid)), /role/)
    assert.deepEqual(exportedBot.allowedFileRoots, ['/Volumes/cases', '/tmp/approved'])
    assert.deepEqual(exportedBot.botRoutes, [
      { name: 'ReviewBot', webhookUrl: 'https://hooks.orca.local/review-token' },
      { name: 'OpsBot', webhookUrl: 'https://hooks.orca.local/ops-token' }
    ])
    assert.deepEqual(exportedBot.allowedGroups, ['oc_grp_1', 'oc_grp_2'])
    assert.equal(exportedBot.allowGroupPrefixWithoutMention, true)
    assert.equal(exportedBot.groupReplyMode, 'owner-dm')
    assert.equal(exportedBot.autoConnect, true)
    assert.deepEqual(exportedBot.owner, {
      ownerOpenId: 'ou_owner_real',
      ownerDmChatId: 'oc_dm_real',
      ownerUnionId: 'on_union_real',
      ownerName: 'Yak',
      pairedAt: now - 10_000
    })

    // Strict security boundary: secret & ephemeral pairing code must NEVER appear in exported JSON.
    assert.ok(!json.includes('TOP_SECRET_DO_NOT_EXPORT_123'))
    assert.ok(!json.includes('appSecret'))
    assert.ok(!json.includes('999888'))
    await manager.dispose()
  })

  test('rejects invalid backup payloads with clear Chinese error messages', () => {
    const validBot = {
      name: 'Alpha',
      appId: 'cli_alpha',
      domain: 'feishu',
      targetBot: 'AlphaBot',
      webhookUrl: 'https://hooks.orca.local/a',
      botRoutes: [],
      allowedGroups: ['oc_1'],
      allowGroupPrefixWithoutMention: false,
      groupReplyMode: 'in-place',
      autoConnect: true,
      owner: null
    }

    const wrap = (overrides: Record<string, unknown> = {}) =>
      JSON.stringify({
        schemaVersion: 1,
        exportedAt: '2026-12-08T00:00:00.000Z',
        includesAppSecrets: false,
        bots: [validBot],
        ...overrides
      })

    const parse = (fields: Record<string, unknown>) =>
      parseAndValidateConfigBackup(wrap({ bots: [{ ...validBot, ...fields }] })).bots[0]
    assert.equal(parse({}).needsYouMode, 'off')
    assert.equal(parse({ enableNeedsYou: true }).needsYouMode, 'all')
    assert.equal(parse({ enableNeedsYou: false }).needsYouMode, 'off')
    assert.equal(parse({ enableNeedsYou: true, needsYouMode: 'off' }).enableNeedsYou, false)
    assert.equal(parse({ enableNeedsYou: false, needsYouMode: 'urgent-only' }).enableNeedsYou, true)
    for (const needsYouMode of ['urgent', 'ALL', 'off ', '', null, true, 1, []]) {
      assert.throws(() => parse({ needsYouMode }), /needsYouMode/)
    }
    assert.throws(() => parse({ enableNeedsYou: 'yes' }), /enableNeedsYou/)
    assert.throws(() => parseAndValidateConfigBackup(''), /请粘贴/)
    assert.throws(() => parseAndValidateConfigBackup('{bad json'), /JSON 格式无效/)
    assert.throws(() => parseAndValidateConfigBackup('[]'), /JSON 对象/)
    assert.throws(() => parseAndValidateConfigBackup(wrap({ schemaVersion: 2 })), /不支持的配置版本/)
    assert.throws(() => parseAndValidateConfigBackup(wrap({ includesAppSecrets: true })), /includesAppSecrets: false/)
    assert.throws(() => parseAndValidateConfigBackup(wrap({ bots: [] })), /非空数组/)
    assert.throws(
      () => parseAndValidateConfigBackup(wrap({ bots: [{ ...validBot, appSecret: 'sec_leak' }] })),
      /明文 appSecret/
    )
    assert.throws(
      () => parseAndValidateConfigBackup(wrap({ bots: [validBot, { ...validBot, name: 'Dup' }] })),
      /重复的 App ID/
    )
    assert.throws(
      () => parseAndValidateConfigBackup(wrap({ bots: [{ ...validBot, domain: 'https://evil.example' }] })),
      /domain 无效/
    )
    assert.throws(
      () => parseAndValidateConfigBackup(wrap({ bots: [{ ...validBot, webhookUrl: 'javascript:alert(1)' }] })),
      /协议无效/
    )
    assert.throws(
      () =>
        parseAndValidateConfigBackup(
          wrap({ bots: [{ ...validBot, botRoutes: [{ name: 'Sub', webhookUrl: 'not-a-url' }] }] })
        ),
      /webhookUrl格式无效/
    )
    // P2 #1: Disallow '=' and leading '#' in route names and targetBot.
    assert.throws(
      () =>
        parseAndValidateConfigBackup(
          wrap({ bots: [{ ...validBot, botRoutes: [{ name: 'Foo=Bar', webhookUrl: 'https://hooks.orca.local/x' }] }] })
        ),
      /Bot 名称格式无效/
    )
    assert.throws(
      () =>
        parseAndValidateConfigBackup(
          wrap({ bots: [{ ...validBot, botRoutes: [{ name: '#HiddenBot', webhookUrl: 'https://hooks.orca.local/x' }] }] })
        ),
      /Bot 名称格式无效/
    )
    assert.throws(
      () => parseAndValidateConfigBackup(wrap({ bots: [{ ...validBot, targetBot: '#Main' }] })),
      /targetBot 格式无效/
    )
    assert.throws(
      () => parseAndValidateConfigBackup(wrap({ bots: [{ ...validBot, targetBot: 'Main=1' }] })),
      /targetBot 格式无效/
    )
    assert.deepEqual(
      parseExtraBotRoutes(
        JSON.stringify({
          '#CommentBot': 'https://hooks.orca.local/c',
          'Bad=Name': 'https://hooks.orca.local/b',
          ValidBot: 'https://hooks.orca.local/ok'
        })
      ),
      [{ name: 'ValidBot', webhookUrl: 'https://hooks.orca.local/ok' }]
    )
    // P2 #4: Reject mismatched owner.expectedOwnerAppId.
    assert.throws(
      () =>
        parseAndValidateConfigBackup(
          wrap({
            bots: [
              {
                ...validBot,
                appId: 'cli_alpha',
                owner: { expectedOwnerOpenId: 'ou_1', expectedOwnerAppId: 'cli_other' }
              }
            ]
          })
        ),
      /expectedOwnerAppId.*不一致/
    )
    const matchedOwner = parseAndValidateConfigBackup(
      wrap({
        bots: [
          {
            ...validBot,
            appId: 'cli_alpha',
            owner: { expectedOwnerOpenId: 'ou_1', expectedOwnerAppId: 'cli_alpha' }
          }
        ]
      })
    )
    assert.equal(matchedOwner.bots[0].owner?.expectedOwnerAppId, 'cli_alpha')
    assert.throws(
      () => parseAndValidateConfigBackup(wrap({ bots: [{ ...validBot, groupReplyMode: 'broadcast' }] })),
      /groupReplyMode/
    )
    assert.throws(
      () => parseAndValidateConfigBackup(wrap({ bots: [{ ...validBot, sessionMode: 'invalid' }] })),
      /sessionMode/
    )
    assert.throws(
      () => parseAndValidateConfigBackup(wrap({ bots: [{ ...validBot, fastWebhookUrl: 'ftp://bad.local/fast' }] })),
      /fastWebhookUrl协议无效/
    )
    for (const groupWebhookUrl of ['ftp://bad.invalid/group', 'https://group.invalid/a\nb']) {
      assert.throws(() => parseAndValidateConfigBackup(wrap({ bots: [{ ...validBot, groupWebhookUrl }] })), /groupWebhookUrl/)
    }
    // Legacy v1 backups without sessionMode/fastWebhookUrl default safely to sessionMode='chat'.
    const legacyDefault = parseAndValidateConfigBackup(wrap({ bots: [validBot] }))
    assert.equal(legacyDefault.bots[0].sessionMode, 'chat')
    assert.equal(legacyDefault.bots[0].groupWebhookUrl, undefined)
    assert.equal(legacyDefault.bots[0].fastWebhookUrl, undefined)
    assert.throws(
      () => parseAndValidateConfigBackup(wrap({ bots: [{ ...validBot, allowedGroups: ['bad group id'] }] })),
      /白名单群 ID 格式无效/
    )
    assert.throws(
      () =>
        parseAndValidateConfigBackup(
          wrap({
            bots: Array.from({ length: MAX_IMPORT_BOTS + 1 }, (_, i) => ({
              ...validBot,
              appId: `cli_${i}`
            }))
          })
        ),
      /单次最多导入/
    )
  })

  test('merges by appId preserving local appSecret & unrelated bots, and leaves new bots safely disconnected', async () => {
    const storage = new MemoryStorage()
    const secrets = new MemorySecrets()
    const store = new BridgeStore(storage)
    const connectedAppIds: string[] = []

    const manager = new BotManager({
      store,
      secrets,
      dispatcher: { dispatch: async () => ({ accepted: true }) },
      getSettings: () => DEFAULT_GLOBAL_SETTINGS,
      clientFactory: (bot) => {
        connectedAppIds.push(bot.appId)
        return new StubClient()
      }
    })
    await manager.initialize()

    // Existing bot 1 (will be updated by import; its secret MUST be preserved!)
    const existingBot = await manager.createBot({
      name: 'OldCoder',
      appId: 'cli_coder',
      appSecret: 'PRESERVED_LOCAL_SECRET',
      domain: FEISHU_OPEN_DOMAIN,
      targetBot: 'OldBot',
      webhookUrl: 'https://hooks.orca.local/old'
    })

    // Unrelated bot 2 (not in backup; MUST NOT be wiped!)
    const unrelatedBot = await manager.createBot({
      name: 'KeepMe',
      appId: 'cli_keep_me',
      appSecret: 'KEEP_ME_SECRET',
      domain: FEISHU_OPEN_DOMAIN,
      targetBot: 'KeepBot'
    })

    connectedAppIds.length = 0

    const backupJson = JSON.stringify({
      schemaVersion: 1,
      exportedAt: '2026-12-08T00:00:00.000Z',
      includesAppSecrets: false,
      bots: [
        {
          name: 'NewCoder',
          enableOutboundMessages: true,
          allowedFileRoots: ['/Volumes/cases'],
          appId: 'cli_coder',
          domain: 'feishu',
          targetBot: 'CoderBot',
          webhookUrl: 'https://hooks.orca.local/new-coder',
          botRoutes: [{ name: 'QA', webhookUrl: 'https://hooks.orca.local/qa' }],
          allowedGroups: ['oc_grp_new'],
          allowGroupPrefixWithoutMention: true,
          groupReplyMode: 'owner-dm',
          autoConnect: true,
          owner: { ownerOpenId: 'ou_restored', ownerDmChatId: 'oc_dm_restored', ownerName: 'Owner' }
        },
        {
          name: 'FreshBot',
          appId: 'cli_fresh_no_secret',
          domain: 'lark',
          targetBot: 'FreshOrca',
          webhookUrl: 'https://hooks.orca.local/fresh',
          botRoutes: [],
          allowedGroups: ['oc_grp_fresh'],
          allowGroupPrefixWithoutMention: false,
          groupReplyMode: 'in-place',
          autoConnect: true,
          owner: null
        }
      ]
    })

    const result = await manager.importConfig(backupJson)
    assert.equal(result.added, 1)
    assert.equal(result.updated, 1)
    assert.equal(result.needsAppSecret, 1)
    assert.equal(result.totalImported, 2)
    assert.equal(result.snapshot.bots.length, 3)

    // Existing bot kept same ID & preserved secret in vault, updated non-secret config.
    assert.equal(await secrets.get(secretKeyForBot(existingBot.id)), 'PRESERVED_LOCAL_SECRET')
    const updatedSnap = result.snapshot.bots.find((b) => b.id === existingBot.id)!
    assert.equal(updatedSnap.name, 'NewCoder')
    assert.equal(updatedSnap.enableOutboundMessages, true)
    assert.deepEqual(updatedSnap.allowedFileRoots, ['/Volumes/cases'])
    assert.equal(updatedSnap.targetBot, 'CoderBot')
    assert.equal(updatedSnap.hasAppSecret, true)
    assert.equal(updatedSnap.groupReplyMode, 'owner-dm')
    assert.deepEqual(updatedSnap.allowedChatIds, ['oc_grp_new'])
    assert.equal(updatedSnap.routes.length, 2)
    assert.equal(updatedSnap.ownerStatus, 'paired')

    // Unrelated bot stayed completely intact.
    assert.ok(result.snapshot.bots.some((b) => b.id === unrelatedBot.id && b.name === 'KeepMe'))
    assert.equal(await secrets.get(secretKeyForBot(unrelatedBot.id)), 'KEEP_ME_SECRET')

    // New bot created in clean disconnected state with ZERO connection attempts!
    const freshSnap = result.snapshot.bots.find((b) => b.appId === 'cli_fresh_no_secret')!
    assert.equal(freshSnap.hasAppSecret, false)
    assert.equal(freshSnap.connection.state, 'offline')
    assert.equal(freshSnap.domain, LARK_OPEN_DOMAIN)
    assert.ok(!connectedAppIds.includes('cli_fresh_no_secret'))

    // Bulk reconnect skips secretless bot cleanly; single reconnect throws helpful Chinese message.
    await manager.reconnectAll()
    assert.ok(!connectedAppIds.includes('cli_fresh_no_secret'))
    await assert.rejects(() => manager.reconnectAll(freshSnap.id), /尚未补填 App Secret/)

    // Once user fills App Secret via updateBot, it connects immediately.
    await manager.updateBot({ botId: freshSnap.id, appSecret: 'sec_filled_later' })
    assert.ok(connectedAppIds.includes('cli_fresh_no_secret'))
    const afterFill = manager.getSnapshot().bots.find((b) => b.id === freshSnap.id)!
    assert.equal(afterFill.hasAppSecret, true)
    assert.equal(afterFill.connection.state, 'connected')

    await manager.dispose()
  })
})

describe('PanelDraftStore memory vs storage secret boundary', () => {
  test('retains incomplete member roster drafts for later editing', () => {
    const draft = normalizePanelDraft({ editDraft: { enableMemberAccess: true, groupAccess: { oc_group: { wake: 'roster', roster: [{ openId: '', label: '', role: 'decider' }] } } } })
    assert.equal(draft?.editDraft?.enableMemberAccess, true)
    assert.deepEqual(draft?.editDraft?.groupAccess?.oc_group.roster, [{ openId: '', label: '', role: 'decider' }])
  })
  test('keeps appSecret in worker memory only and strictly strips it before writing to storage', async () => {
    const storage = new MemoryStorage()
    const draftStore = new PanelDraftStore(storage, { now: () => 1_765_000_000_000 })

    const draft: PanelDraftState = {
      activeTab: 'bots',
      addMode: 'manual',
      addDraft: {
        name: 'DraftBot',
        appId: 'cli_draft',
        appSecret: 'IN_MEMORY_ONLY_SECRET_ADD',
        domain: FEISHU_OPEN_DOMAIN,
        targetBot: 'DraftOrca',
        webhookUrl: 'https://hooks.orca.local/draft',
        copyOwnerFromBotId: ''
      },
      editingBotId: 'bot_1',
      editDraft: {
        name: 'EditedBot',
        appId: 'cli_1',
        appSecret: 'IN_MEMORY_ONLY_SECRET_EDIT',
        domain: FEISHU_OPEN_DOMAIN,
        targetBot: 'Bot1',
        webhookUrl: '',
        clearWebhook: false,
        groupWebhookUrl: 'https://group.invalid/draft',
        botRoutes: 'Sub=https://hooks.orca.local/sub',
        clearBotRoutes: false,
        allowedChatIds: 'oc_grp_1',
        enableOutboundMessages: true,
        allowedFileRoots: ['/Volumes/cases'],
        allowGroupPrefixWithoutMention: true,
        groupReplyMode: 'owner-dm',
        autoConnect: true
      },
      importJsonDraft: '{"schemaVersion":1}',
      updatedAt: 1_765_000_000_000
    }

    await draftStore.save(draft)

    // In-memory draft retains full fields including appSecret across panel unmount/remount.
    const inMemory = draftStore.get()
    assert.equal(inMemory?.addDraft?.appSecret, 'IN_MEMORY_ONLY_SECRET_ADD')
    assert.equal(inMemory?.editDraft?.appSecret, 'IN_MEMORY_ONLY_SECRET_EDIT')

    // Persisted storage MUST NEVER contain any appSecret!
    const rawStored = storage.data.get(STORAGE_KEYS.panelDraft)
    assert.ok(rawStored)
    const serializedStorage = JSON.stringify(rawStored)
    assert.ok(!serializedStorage.includes('IN_MEMORY_ONLY_SECRET_ADD'))
    assert.ok(!serializedStorage.includes('IN_MEMORY_ONLY_SECRET_EDIT'))
    assert.ok(serializedStorage.includes('DraftBot'))
    assert.ok(serializedStorage.includes('oc_grp_1'))

    // Helper sanity check.
    const stripped = stripDraftSecretsForStorage(draft)
    assert.equal(stripped.addDraft?.appSecret, '')
    assert.equal(stripped.editDraft?.appSecret, '')

    // Fresh store (simulating worker restart) loads non-secret draft with empty appSecret.
    const restartedStore = new PanelDraftStore(storage)
    await restartedStore.load()
    const reloaded = restartedStore.get()
    assert.equal(reloaded?.addDraft?.name, 'DraftBot')
    assert.equal(reloaded?.addDraft?.appSecret, '')
    assert.equal(reloaded?.editDraft?.groupWebhookUrl, 'https://group.invalid/draft')
    assert.equal(reloaded?.editDraft?.allowedChatIds, 'oc_grp_1')
    assert.equal(reloaded?.editDraft?.enableOutboundMessages, true)
    assert.deepEqual(reloaded?.editDraft?.allowedFileRoots, ['/Volumes/cases'])
    assert.equal(reloaded?.editDraft?.appSecret, '')

    // Scoped clear removes only requested slice.
    await draftStore.clear('add')
    assert.equal(draftStore.get()?.addDraft, undefined)
    assert.equal(draftStore.get()?.editingBotId, 'bot_1')
    assert.equal(draftStore.get()?.importJsonDraft, '{"schemaVersion":1}')

    await draftStore.clear('edit')
    assert.equal(draftStore.get()?.editingBotId, undefined)
    assert.equal(draftStore.get()?.editDraft, undefined)
    assert.equal(draftStore.get()?.importJsonDraft, '{"schemaVersion":1}')

    await draftStore.clear('all')
    assert.equal(draftStore.get(), null)
    assert.equal(storage.data.has(STORAGE_KEYS.panelDraft), false)
  })
})
