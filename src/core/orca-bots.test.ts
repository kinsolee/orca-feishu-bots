import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { JsonValue } from 'orca/host'
import { assert, describe, test } from 'orca/testing'
import type { FeishuClient, FeishuMessageHandler, FeishuStatusHandler } from '../feishu/types'
import { DEFAULT_GLOBAL_SETTINGS, type BotConnectionSnapshot, type LocalOrcaBot } from '../types'
import { BotManager, type SecretStore } from './bot-manager'
import { extractBotRouteCommand } from './guard'
import { discoverLocalOrcaBots } from './orca-bots'
import { buildKnownWebhookBots, findSavedWebhookUrlForOrcaBot, lookupKnownWebhookBot } from './routes'
import { BridgeStore, type KeyValueStorage } from './store'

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

class StubClient implements FeishuClient {
  status: BotConnectionSnapshot = {
    state: 'offline',
    since: 0,
    botOpenId: 'ou_stub',
    botInfoStatus: 'ok',
    botInfoRetryCount: 0
  }
  async start(_onMsg: FeishuMessageHandler, onStatus?: FeishuStatusHandler): Promise<void> {
    this.status = { ...this.status, state: 'connected', since: Date.now() }
    onStatus?.(this.getStatus())
  }
  async stop(): Promise<void> {
    this.status = { ...this.status, state: 'offline', since: Date.now() }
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

describe('discoverLocalOrcaBots', () => {
  test('returns empty array safely when baseDir does not exist', async () => {
    const missingDir = join(tmpdir(), `orca-bots-missing-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    const result = await discoverLocalOrcaBots({ baseDir: missingDir })
    assert.deepEqual(result, [])
  })

  test('extracts valid bots, ignores malformed/non-dir/invalid names, deduplicates and sorts deterministically', async () => {
    const baseDir = await mkdtemp(join(tmpdir(), 'orca-bots-test-'))
    try {
      // Regular file (non-dir) -> ignored
      await writeFile(join(baseDir, 'not-a-dir.json'), '{"id":"x","name":"FileBot"}', { encoding: 'utf8' })

      // Directory without bot.json -> ignored
      await mkdir(join(baseDir, 'empty-dir'))

      // Directory with malformed JSON -> ignored
      await mkdir(join(baseDir, 'broken-json'))
      await writeFile(join(baseDir, 'broken-json', 'bot.json'), '{not valid json', { encoding: 'utf8' })

      // Directory with non-object JSON -> ignored
      await mkdir(join(baseDir, 'array-json'))
      await writeFile(join(baseDir, 'array-json', 'bot.json'), '["nope"]', { encoding: 'utf8' })

      // Invalid names: empty, starts with '#', contains '=', contains newline -> all ignored
      for (const [dir, name] of [
        ['bad-empty', '   '],
        ['bad-hash', '#HiddenBot'],
        ['bad-eq', 'Key=ValBot'],
        ['bad-nl', 'Line1\nLine2']
      ]) {
        await mkdir(join(baseDir, dir))
        await writeFile(join(baseDir, dir, 'bot.json'), JSON.stringify({ id: dir, name }), { encoding: 'utf8' })
      }

      // Valid bots including CJK, spaces, missing id fallback, optional agent, and case-insensitive duplicate
      await mkdir(join(baseDir, 'bot-z'))
      await writeFile(
        join(baseDir, 'bot-z', 'bot.json'),
        JSON.stringify({ id: 'id-z', name: '开发专家', agent: 'antigravity' }),
        { encoding: 'utf8' }
      )

      await mkdir(join(baseDir, 'bot-a'))
      await writeFile(
        join(baseDir, 'bot-a', 'bot.json'),
        JSON.stringify({ id: 'id-a', name: 'AlphaBot', agent: 'claude' }),
        { encoding: 'utf8' }
      )

      // Duplicate of AlphaBot in a later directory (case-insensitive) -> ignored deterministically
      await mkdir(join(baseDir, 'bot-b'))
      await writeFile(
        join(baseDir, 'bot-b', 'bot.json'),
        JSON.stringify({ id: 'id-dup', name: 'alphabot', agent: 'codex' }),
        { encoding: 'utf8' }
      )

      // Valid bot with space in name and no id/agent -> falls back id to dirName, omits agent
      await mkdir(join(baseDir, 'issue-dir'))
      await writeFile(
        join(baseDir, 'issue-dir', 'bot.json'),
        JSON.stringify({ name: 'Issue 管家' }),
        { encoding: 'utf8' }
      )

      const bots = await discoverLocalOrcaBots({ baseDir })
      assert.deepEqual(bots, [
        { id: 'id-a', name: 'AlphaBot', dirName: 'bot-a', agent: 'claude' },
        { id: 'issue-dir', name: 'Issue 管家', dirName: 'issue-dir' },
        { id: 'id-z', name: '开发专家', dirName: 'bot-z', agent: 'antigravity' }
      ])
    } finally {
      await rm(baseDir, { recursive: true, force: true })
    }
  })

  test('discovers >20 directories concurrently with symlinks while preserving deterministic deduplication', async () => {
    const baseDir = await mkdtemp(join(tmpdir(), 'orca-bots-concurrent-'))
    const externalDir = await mkdtemp(join(tmpdir(), 'orca-bots-symlink-target-'))
    try {
      for (let i = 0; i < 20; i++) {
        const dirName = `dir-${String(i).padStart(2, '0')}`
        await mkdir(join(baseDir, dirName))
        await writeFile(
          join(baseDir, dirName, 'bot.json'),
          JSON.stringify({ id: `id-${i}`, name: `ConcurrentBot ${i}`, agent: 'claude' }),
          'utf8'
        )
      }
      // Duplicate name in a later directory than dir-05 across concurrency batches -> dir-05 must win
      await mkdir(join(baseDir, 'dir-99-dup'))
      await writeFile(
        join(baseDir, 'dir-99-dup', 'bot.json'),
        JSON.stringify({ id: 'id-dup-late', name: 'concurrentbot 5', agent: 'codex' }),
        'utf8'
      )
      // Symlink to valid external bot directory -> included
      await writeFile(
        join(externalDir, 'bot.json'),
        JSON.stringify({ id: 'id-sym', name: 'SymlinkBot' }),
        'utf8'
      )
      await symlink(externalDir, join(baseDir, 'dir-sym'))
      // Broken symlink -> safely ignored
      await symlink(join(externalDir, 'missing'), join(baseDir, 'dir-broken-sym'))

      const bots = await discoverLocalOrcaBots({ baseDir })
      assert.equal(bots.length, 21)
      const bot5 = bots.find((b) => b.name === 'ConcurrentBot 5')
      assert.deepEqual(bot5, { id: 'id-5', name: 'ConcurrentBot 5', dirName: 'dir-05', agent: 'claude' })
      assert.ok(bots.some((b) => b.id === 'id-sym' && b.name === 'SymlinkBot' && b.dirName === 'dir-sym'))
    } finally {
      await rm(baseDir, { recursive: true, force: true })
      await rm(externalDir, { recursive: true, force: true })
    }
  })
})

describe('Known Webhook URL auto-reuse & worker-side resolution', () => {
  test('reuses saved Webhook URLs across createBot, updateBot, and addBotRoute without leaking raw URLs', async () => {
    let clock = 1_000_000
    const storage = new MemoryStorage()
    const secrets = new MemorySecrets()
    const store = new BridgeStore(storage)
    let discovered: LocalOrcaBot[] = [
      { id: 'orca-1', name: '开发专家', dirName: 'bot-8', agent: 'antigravity' },
      { id: 'orca-2', name: 'Issue 管家', dirName: 'issue', agent: 'claude' }
    ]

    const manager = new BotManager({
      store,
      secrets,
      dispatcher: { dispatch: async () => ({ accepted: true }) },
      getSettings: () => ({ ...DEFAULT_GLOBAL_SETTINGS }),
      clientFactory: () => new StubClient(),
      discoverLocalOrcaBots: async () => discovered,
      now: () => ++clock
    })
    await manager.initialize()

    assert.equal(manager.getSnapshot().localOrcaBots.length, 2)

    // 1. Create Bot 1 with primary webhookUrl + secondary route webhookUrl.
    const bot1 = await manager.createBot({
      name: '主开发机器人',
      appId: 'cli_dev_1',
      appSecret: 'sec_dev_1',
      targetBot: '开发专家',
      webhookUrl: 'https://hooks.orca.local/secret-dev-token-111',
      botRoutes: 'ReviewBot=https://hooks.orca.local/secret-review-token-222'
    })

    const snap1 = manager.getSnapshot()
    // Snapshot exposes redacted knownWebhookBots metadata and NEVER leaks raw URL tokens.
    assert.ok(snap1.knownWebhookBots['开发专家'])
    assert.equal(snap1.knownWebhookBots['开发专家'].sourceLabel, '主开发机器人')
    assert.equal(snap1.knownWebhookBots['开发专家'].maskedUrl, 'https://hooks.orca.local/…')
    assert.ok(snap1.knownWebhookBots['ReviewBot'])
    assert.equal(snap1.knownWebhookBots['ReviewBot'].maskedUrl, 'https://hooks.orca.local/…')
    const snap1Json = JSON.stringify(snap1)
    assert.ok(!snap1Json.includes('secret-dev-token-111'))
    assert.ok(!snap1Json.includes('secret-review-token-222'))
    assert.ok(lookupKnownWebhookBot(snap1.knownWebhookBots, 'reviewbot'))

    // 2. Create Bot 2 bound to the same Orca Bot using reuseWebhookFromBot -> worker resolves saved URL!
    const bot2 = await manager.createBot({
      name: '群聊开发助手',
      appId: 'cli_dev_2',
      appSecret: 'sec_dev_2',
      targetBot: '开发专家',
      reuseWebhookFromBot: '开发专家'
    })
    assert.equal(store.getBot(bot2.id)?.webhookUrl, 'https://hooks.orca.local/secret-dev-token-111')

    // 3. Create Bot 3 with BOTH explicit webhookUrl AND reuseWebhookFromBot -> explicit URL ALWAYS wins!
    const bot3 = await manager.createBot({
      name: '自定义覆盖助手',
      appId: 'cli_dev_3',
      appSecret: 'sec_dev_3',
      targetBot: '开发专家',
      webhookUrl: 'https://hooks.orca.local/explicit-override-333',
      reuseWebhookFromBot: '开发专家'
    })
    assert.equal(store.getBot(bot3.id)?.webhookUrl, 'https://hooks.orca.local/explicit-override-333')

    // Newest updatedAt (bot3) now wins in known webhook lookup for '开发专家'.
    assert.equal(
      findSavedWebhookUrlForOrcaBot(store.listBots(), '开发专家'),
      'https://hooks.orca.local/explicit-override-333'
    )
    assert.equal(buildKnownWebhookBots(store.listBots())['开发专家'].sourceLabel, '自定义覆盖助手')

    // 4. Update Bot 2: switch targetBot to ReviewBot with reuseWebhookFromBot -> resolves secondary route URL!
    await manager.updateBot({
      botId: bot2.id,
      targetBot: 'ReviewBot',
      reuseWebhookFromBot: 'ReviewBot'
    })
    assert.equal(store.getBot(bot2.id)?.targetBot, 'ReviewBot')
    assert.equal(store.getBot(bot2.id)?.webhookUrl, 'https://hooks.orca.local/secret-review-token-222')

    // Update Bot 2 with explicit empty webhookUrl -> clears URL even if reuseWebhookFromBot were omitted.
    await manager.updateBot({
      botId: bot2.id,
      webhookUrl: ''
    })
    assert.equal(store.getBot(bot2.id)?.webhookUrl, '')

    // Update Bot 2 with unknown reuseWebhookFromBot -> rejects with clear error.
    await assert.rejects(
      () => manager.updateBot({ botId: bot2.id, reuseWebhookFromBot: 'NoSuchBot' }),
      /未找到「NoSuchBot」已保存的 Webhook URL/
    )

    // 5. Add Secondary Route to Bot 2 reusing saved URL for '开发专家' without passing webhookUrl!
    await manager.addBotRoute({
      botId: bot2.id,
      routeName: '开发专家',
      reuseWebhookFromBot: '开发专家'
    })
    assert.ok(store.getBot(bot2.id)?.botRoutes.includes('开发专家=https://hooks.orca.local/explicit-override-333'))

    // Add Secondary Route with space in name + explicit URL (overrides).
    await manager.addBotRoute({
      botId: bot2.id,
      routeName: 'Issue 管家',
      webhookUrl: 'https://hooks.orca.local/issue-route-444'
    })
    assert.ok(store.getBot(bot2.id)?.botRoutes.includes('Issue 管家=https://hooks.orca.local/issue-route-444'))

    // Reject duplicating primary targetBot as secondary route.
    await assert.rejects(
      () =>
        manager.addBotRoute({
          botId: bot2.id,
          routeName: 'ReviewBot',
          reuseWebhookFromBot: 'ReviewBot'
        }),
      /默认主 Bot/
    )

    // Reject adding route without URL or reuse.
    await assert.rejects(
      () => manager.addBotRoute({ botId: bot2.id, routeName: 'NewBot' }),
      /请填写次要路由的 Webhook URL/
    )

    // Config export & import round-trips cleanly including bot names with spaces!
    const exported = await manager.exportConfig()
    const imported = await manager.importConfig(exported.json)
    assert.equal(imported.totalImported, 3)

    // Remove secondary route.
    await manager.removeBotRoute({ botId: bot2.id, routeName: 'Issue 管家' })
    assert.ok(!store.getBot(bot2.id)?.botRoutes.includes('Issue 管家'))
    assert.ok(store.getBot(bot2.id)?.botRoutes.includes('开发专家='))

    // 6. On-demand refreshLocalOrcaBots picks up newly added local bots.
    discovered = [
      ...discovered,
      { id: 'orca-3', name: '运维小助手', dirName: 'bot-4', agent: 'antigravity' }
    ]
    await manager.refreshLocalOrcaBots()
    assert.equal(manager.getSnapshot().localOrcaBots.length, 3)
    assert.ok(manager.getSnapshot().localOrcaBots.some((b) => b.name === '运维小助手'))
    assert.ok(store.getBot(bot1.id))

    // 7. Consistent targetBot validation on createBot and updateBot.
    await assert.rejects(
      () =>
        manager.createBot({
          name: 'BadHash',
          appId: 'cli_bad_1',
          appSecret: 'sec_bad_1',
          targetBot: '#HiddenBot'
        }),
      /绑定 Orca Bot 名称格式无效/
    )
    await assert.rejects(
      () =>
        manager.createBot({
          name: 'BadEq',
          appId: 'cli_bad_2',
          appSecret: 'sec_bad_2',
          targetBot: 'Bad=Name'
        }),
      /绑定 Orca Bot 名称格式无效/
    )
    await assert.rejects(
      () => manager.updateBot({ botId: bot1.id, targetBot: '#BadUpdate' }),
      /绑定 Orca Bot 名称格式无效/
    )
    await assert.rejects(
      () => manager.updateBot({ botId: bot1.id, targetBot: 'Bad=Update' }),
      /绑定 Orca Bot 名称格式无效/
    )
    await assert.rejects(
      () => manager.updateBot({ botId: bot1.id, targetBot: 'a'.repeat(81) }),
      /绑定 Orca Bot 名称格式无效/
    )
    // Valid multi-word targetBot succeeds on updateBot.
    await manager.updateBot({ botId: bot1.id, targetBot: 'Issue 管家' })
    assert.equal(store.getBot(bot1.id)?.targetBot, 'Issue 管家')

    await manager.dispose()
  })

  test('ignores prototype keys like toString and constructor in lookupKnownWebhookBot', () => {
    const known = {
      开发专家: { botName: '开发专家', sourceLabel: 'Dev', maskedUrl: 'https://hooks.orca.local/…' }
    }
    assert.equal(lookupKnownWebhookBot(known, 'toString'), undefined)
    assert.equal(lookupKnownWebhookBot(known, 'constructor'), undefined)
    assert.equal(lookupKnownWebhookBot(known, 'valueOf'), undefined)
    assert.equal(lookupKnownWebhookBot(known, 'hasOwnProperty'), undefined)
    assert.equal(lookupKnownWebhookBot(known, '__proto__'), undefined)
    assert.equal(lookupKnownWebhookBot(known, '开发专家')?.botName, '开发专家')
  })

  test('extractBotRouteCommand matches multi-word routes longest-first without prefix collision', () => {
    const routes = [
      { name: 'CoderBot', webhookUrl: 'https://hooks.orca.local/coder', isDefault: true },
      { name: 'Issue', webhookUrl: 'https://hooks.orca.local/issue-short', isDefault: false },
      { name: 'Issue 管家', webhookUrl: 'https://hooks.orca.local/issue-full', isDefault: false },
      { name: 'Codex 账号池管家', webhookUrl: 'https://hooks.orca.local/codex', isDefault: false }
    ]

    // Multi-word route with prompt (longest-first beats shorter "Issue" prefix).
    const multi = extractBotRouteCommand('/Issue 管家 check this', routes)
    assert.equal(multi.matched, true)
    if (multi.matched) {
      assert.equal(multi.route.name, 'Issue 管家')
      assert.equal(multi.prompt, 'check this')
    }

    // Case-insensitive multi-word match with extra whitespace and newline.
    const multiCi = extractBotRouteCommand('/issue 管家   check\nline 2', routes)
    assert.equal(multiCi.matched, true)
    if (multiCi.matched) {
      assert.equal(multiCi.route.name, 'Issue 管家')
      assert.equal(multiCi.prompt, 'check\nline 2')
    }

    // Multi-word route with end-of-string (no prompt).
    const multiBare = extractBotRouteCommand('/Codex 账号池管家', routes)
    assert.equal(multiBare.matched, true)
    if (multiBare.matched) {
      assert.equal(multiBare.route.name, 'Codex 账号池管家')
      assert.equal(multiBare.prompt, '')
    }

    // Shorter prefix still matches when followed by whitespace.
    const shortMatch = extractBotRouteCommand('/Issue check this', routes)
    assert.equal(shortMatch.matched, true)
    if (shortMatch.matched) {
      assert.equal(shortMatch.route.name, 'Issue')
      assert.equal(shortMatch.prompt, 'check this')
    }

    // Prefix non-collision: non-whitespace immediately following route name must NOT match.
    assert.equal(extractBotRouteCommand('/Issue2 check this', routes).matched, false)
    assert.equal(extractBotRouteCommand('/Issue管家 check this', routes).matched, false)

    // Single-token behavior, colon delimiters, and leading @mention stripping remain intact.
    const colon = extractBotRouteCommand('/CoderBot: run tests', routes)
    assert.equal(colon.matched, true)
    if (colon.matched) {
      assert.equal(colon.route.name, 'CoderBot')
      assert.equal(colon.prompt, 'run tests')
    }

    const withMention = extractBotRouteCommand('@_user_1 /Issue 管家 帮我看下 PR #4', routes)
    assert.equal(withMention.matched, true)
    if (withMention.matched) {
      assert.equal(withMention.route.name, 'Issue 管家')
      assert.equal(withMention.prompt, '帮我看下 PR #4')
    }
  })
})
