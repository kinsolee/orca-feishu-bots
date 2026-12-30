// Step 05 History-into-Evals regression suite covering observed fleet failure clusters:
// - Cluster 11: Plugin/Runtime harness friction (`ORCA_FEISHU_BOTS_RUNTIME=none`, `tsconfig.ci.json` vs `tsconfig.json`, `bun run verify`)
// - Cluster 9: Secret lookup latency/timeout (`op-sa-env` / `secrets:own` vs `1password` MCP, fast-fail bridge)
// - Cluster 10: Group relay anti-ack / done loop guard (Replay Scenarios 10-11, no re-dispatch after terminal status / NO_REPLY)
// - Cluster 4: Zsh / JSON pipe safety in scripts & CLI (`dev-replay.ts --json`, `orca plugin validate --json`, `install.sh` empty-JSON guard)
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { JsonValue } from 'orca/host'
import { BotManager, type SecretStore } from '../src/core/bot-manager'
import { AUTOMATION_PROMPT } from '../src/core/setup-commands'
import { BridgeStore, type KeyValueStorage } from '../src/core/store'
import type { BotDispatchPayload } from '../src/core/webhook'
import type { FeishuClient, FeishuIncomingMessage, FeishuStatusHandler } from '../src/feishu/types'
import { DEFAULT_GLOBAL_SETTINGS, type BotConnectionSnapshot } from '../src/types'

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

class EvalMemStorage implements KeyValueStorage {
  readonly data = new Map<string, JsonValue>()
  async get(k: string) { return this.data.has(k) ? structuredClone(this.data.get(k)!) : null }
  async set(k: string, v: JsonValue) { this.data.set(k, structuredClone(v)) }
  async delete(k: string) { this.data.delete(k) }
  async keys() { return Array.from(this.data.keys()) }
}

class EvalMemSecrets implements SecretStore {
  readonly data = new Map<string, string>()
  async get(k: string) { return this.data.get(k) ?? null }
  async set(k: string, v: string) { this.data.set(k, v) }
  async delete(k: string) { this.data.delete(k) }
}

class EvalMockFeishuClient implements FeishuClient {
  status: BotConnectionSnapshot
  readonly replies: Array<{ messageId: string; card: Record<string, unknown>; replyInThread: boolean; outId: string }> = []
  readonly patches: Array<{ messageId: string; card: Record<string, unknown> }> = []
  readonly sentCards: Array<{ target: { receiveIdType: string; receiveId: string }; card: Record<string, unknown>; outId: string }> = []
  private seq = 0

  constructor(private readonly tag: string, botOpenId: string) {
    this.status = { state: 'offline', since: 0, botOpenId, botInfoStatus: 'ok', botInfoRetryCount: 0 }
  }
  async start(_onMsg: unknown, onStatus?: FeishuStatusHandler) {
    this.status = { ...this.status, state: 'connected', since: Date.now() }
    onStatus?.(this.getStatus())
  }
  async stop() { this.status = { ...this.status, state: 'offline', since: Date.now() } }
  getStatus() { return { ...this.status } }
  async refreshBotInfo() { return { openId: this.status.botOpenId } }
  async addReaction() { return `rx_${this.tag}_${++this.seq}` }
  async deleteReaction() {}
  async replyCard(p: { messageId: string; card: Record<string, unknown>; replyInThread: boolean }) {
    const outId = `om_${this.tag}_${++this.seq}`
    this.replies.push({ ...p, outId })
    return { messageId: outId, repliedInThread: p.replyInThread }
  }
  async patchCard(messageId: string, card: Record<string, unknown>) { this.patches.push({ messageId, card }) }
  async replyText() { return { messageId: `om_${this.tag}_txt_${++this.seq}`, repliedInThread: false } }
  async sendCard(p: { target: { receiveIdType: string; receiveId: string }; card: Record<string, unknown> }) {
    const outId = `om_${this.tag}_send_${++this.seq}`
    this.sentCards.push({ ...p, outId })
    return { messageId: outId }
  }
  async getMessage() { return [] }
}

function runCmd(
  cmd: string,
  args: readonly string[],
  options: { cwd?: string; env?: Record<string, string | undefined>; stdinText?: string } = {}
): Promise<{ code: number; stdout: string; stderr: string; durationMs: number }> {
  return new Promise((resolve, reject) => {
    const t0 = performance.now()
    const child = spawn(cmd, args, {
      cwd: options.cwd ?? REPO_ROOT,
      env: { ...process.env, ...options.env },
      stdio: ['pipe', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (c) => { stdout += c })
    child.stderr.on('data', (c) => { stderr += c })
    child.on('error', reject)
    child.on('exit', (code) => {
      resolve({ code: code ?? 1, stdout, stderr, durationMs: Math.round(performance.now() - t0) })
    })
    if (options.stdinText !== undefined) {
      child.stdin.write(options.stdinText)
    }
    child.stdin.end()
  })
}

function hasBinary(cmd: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(cmd, ['--version'], { stdio: ['pipe', 'pipe', 'pipe'] })
    child.on('error', () => resolve(false))
    child.on('exit', (code) => resolve(code === 0))
    child.stdin.end()
  })
}

test('README explains linked Orca answers and private automation queueing', async () => {
  const readme = await readFile(join(REPO_ROOT, 'README.md'), 'utf8')
  const setup = readme.slice(readme.indexOf('### 3. 创建 Bot'), readme.indexOf('### 4. 完成 Owner'))
  assert.ok(/私聊和决定卡写回共用主 Webhook.*排队.*90 秒.*专用聊天/.test(setup))
  assert.ok(/Feishu-Request: .*在 Orca 直接作答.*原话题.*done/.test(readme))
})

describe('Cluster 11: Plugin/Runtime Harness & Typecheck Friction', () => {
  test('11.1 AGENTS.md and CLAUDE.md exist and document runtime, typecheck:ci vs tsconfig.json, and verify workflow', async () => {
    await access(join(REPO_ROOT, 'AGENTS.md'))
    await access(join(REPO_ROOT, 'CLAUDE.md'))
    const agents = await readFile(join(REPO_ROOT, 'AGENTS.md'), 'utf8')
    const claude = await readFile(join(REPO_ROOT, 'CLAUDE.md'), 'utf8')

    assert.ok(claude.includes('@AGENTS.md'), 'CLAUDE.md must reference @AGENTS.md')
    assert.ok(agents.includes('ORCA_FEISHU_BOTS_RUNTIME=none'), 'AGENTS.md must document ORCA_FEISHU_BOTS_RUNTIME=none')
    assert.ok(agents.includes('tsconfig.ci.json'), 'AGENTS.md must explain tsconfig.ci.json')
    assert.ok(agents.includes('tsconfig.json'), 'AGENTS.md must explain tsconfig.json')
    assert.ok(agents.includes('orca plugin types .') || agents.includes('bun run types'), 'AGENTS.md must document generating .orca/types')
    assert.ok(agents.includes('bun run verify'), 'AGENTS.md must document bun run verify')
    assert.ok(agents.includes('bun run test:fast'), 'AGENTS.md must document bun run test:fast')
    assert.ok(agents.includes('bun run replay'), 'AGENTS.md must document bun run replay')
    assert.ok(agents.includes('--frozen-lockfile'), 'AGENTS.md must document bun install --frozen-lockfile in fresh worktrees')
  })

  test('11.2 package.json scripts isolate ORCA_FEISHU_BOTS_RUNTIME=none for headless checks and include step05 evals in test:fast', async () => {
    const pkg = JSON.parse(await readFile(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>
    }
    const verifyTs = await readFile(join(REPO_ROOT, 'scripts', 'verify.ts'), 'utf8')

    for (const key of ['check', 'test', 'test:fast', 'test:pbt', 'replay'] as const) {
      assert.ok(
        typeof pkg.scripts[key] === 'string' && pkg.scripts[key].includes('ORCA_FEISHU_BOTS_RUNTIME=none'),
        `package.json scripts.${key} must set ORCA_FEISHU_BOTS_RUNTIME=none`
      )
    }
    assert.ok(pkg.scripts['test:fast']?.includes('tests/step05-evals.test.ts'), 'test:fast must include tests/step05-evals.test.ts')
    assert.ok(verifyTs.includes("ORCA_FEISHU_BOTS_RUNTIME ?? 'none'"), 'scripts/verify.ts must default ORCA_FEISHU_BOTS_RUNTIME to none')
  })

  test('11.3 standalone typecheck:ci succeeds without relying on .orca/types while tsconfig.json extends .orca/types/tsconfig.json', { timeout: 30_000 }, async () => {
    const tsconfig = JSON.parse(await readFile(join(REPO_ROOT, 'tsconfig.json'), 'utf8')) as { extends?: string }
    const tsconfigCi = JSON.parse(await readFile(join(REPO_ROOT, 'tsconfig.ci.json'), 'utf8')) as { include?: string[] }
    assert.equal(tsconfig.extends, './.orca/types/tsconfig.json')
    assert.ok(Array.isArray(tsconfigCi.include) && tsconfigCi.include.includes('ci') && tsconfigCi.include.includes('tests'))

    const res = await runCmd(join(REPO_ROOT, 'node_modules', '.bin', 'tsc'), ['-p', 'tsconfig.ci.json'])
    assert.equal(res.code, 0, `tsc -p tsconfig.ci.json failed: ${res.stdout}\n${res.stderr}`)
  })
})

describe('Cluster 9: Secret Lookup Latency/Timeout & Secret Store Contract', () => {
  test('9.1 AGENTS.md routes secret lookups to op-sa-env and Orca secrets:own instead of hanging 1password MCP', async () => {
    const agents = await readFile(join(REPO_ROOT, 'AGENTS.md'), 'utf8')
    assert.ok(agents.includes('op-sa-env'), 'AGENTS.md must document op-sa-env for 1Password service-account lookups')
    assert.ok(agents.includes('secrets:own') || agents.includes('orca.secrets'), 'AGENTS.md must document secrets:own / orca.secrets')
    assert.ok(agents.includes('1password') || agents.includes('1Password'), 'AGENTS.md must warn against hanging 1password MCP calls')
  })

  test('9.2 plugin manifest declares secrets:own and BotManager/backup never leak App Secret into storage or config exports', async () => {
    const manifest = JSON.parse(await readFile(join(REPO_ROOT, 'orca-plugin.json'), 'utf8')) as {
      capabilities: Array<{ kind: string }>
    }
    const caps = new Set(manifest.capabilities.map((c) => c.kind))
    assert.ok(caps.has('secrets:own'))
    assert.ok(caps.has('storage:own'))

    const storage = new EvalMemStorage()
    const secrets = new EvalMemSecrets()
    const manager = new BotManager({
      store: new BridgeStore(storage),
      secrets,
      dispatcher: { dispatch: async () => ({ accepted: true, statusCode: 200 }) },
      getSettings: () => ({ ...DEFAULT_GLOBAL_SETTINGS }),
      clientFactory: (b) => new EvalMockFeishuClient(b.name, `ou_${b.appId}`)
    })
    try {
      await manager.initialize()
      await manager.createBot({
        name: 'SecretGuardBot',
        appId: 'cli_secret_guard',
        appSecret: 'sec_top_secret_value_do_not_leak',
        targetBot: 'GuardOrca',
        webhookUrl: 'https://hooks.orca.local/secret-guard-webhook',
        allowedChatIds: 'oc_grp_sec'
      })
      const storageJson = JSON.stringify(Array.from(storage.data.entries()))
      assert.ok(!storageJson.includes('sec_top_secret_value_do_not_leak'), 'App Secret must never be persisted to storage:own')
      assert.ok(Array.from(secrets.data.values()).includes('sec_top_secret_value_do_not_leak'), 'App Secret must be stored in secrets:own')

      const exported = await manager.exportConfig()
      assert.ok(exported.json.length > 0)
      assert.ok(!exported.json.includes('sec_top_secret_value_do_not_leak'), 'Config backup must never contain App Secret')
    } finally {
      await manager.dispose()
    }
  })

  test('9.3 mcp-bridge fails fast (< 3s) with JSON-RPC error when runtime descriptor is missing instead of hanging', async () => {
    const missingRuntime = join(tmpdir(), `step05-missing-runtime-${Date.now()}.json`)
    const res = await runCmd('bun', ['scripts/mcp-bridge.ts'], {
      env: { ORCA_FEISHU_BOTS_RUNTIME: missingRuntime },
      stdinText: `${JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'feishu', arguments: { op: 'done', id: 'req_1', t: 'hi' } } })}\n`
    })
    assert.equal(res.code, 0)
    assert.ok(res.durationMs < 3000, `mcp-bridge took too long (${res.durationMs}ms)`)
    const parsed = JSON.parse(res.stdout.trim()) as {
      id: number
      result: { isError: boolean; content: Array<{ text: string }> }
    }
    assert.equal(parsed.id, 42)
    assert.equal(parsed.result.isError, true)
    const inner = JSON.parse(parsed.result.content[0].text) as { ok: boolean; error: string }
    assert.equal(inner.ok, false)
    assert.ok(inner.error.includes('missing') || inner.error.includes('not running'))
  })
})

describe('Cluster 10: Group Relay Anti-Ack / Done Loop Guard', () => {
  test('10.1 scripts/dev-replay.ts --json passes >= 11 scenarios including Scenarios 10 and 11', async () => {
    const res = await runCmd('bun', ['scripts/dev-replay.ts', '--json'], {
      env: { ORCA_FEISHU_BOTS_RUNTIME: 'none' }
    })
    assert.equal(res.code, 0, `dev-replay --json failed: ${res.stdout}\n${res.stderr}`)
    const report = JSON.parse(res.stdout) as {
      ok: boolean
      total: number
      passed: number
      scenarios: Array<{ name: string; ms: number }>
    }
    assert.equal(report.ok, true)
    assert.ok(report.total >= 11, `expected >= 11 replay scenarios, got ${report.total}`)
    assert.equal(report.passed, report.total)
    assert.ok(report.scenarios.some((s) => s.name.startsWith('10.')), 'missing Replay Scenario 10')
    assert.ok(report.scenarios.some((s) => s.name.startsWith('11.')), 'missing Replay Scenario 11')
  })

  test('10.2 relay does not re-dispatch an already-completed peer or loop on duplicate done / NO_REPLY ack', async () => {
    const storage = new EvalMemStorage()
    const secrets = new EvalMemSecrets()
    const dispatches: Array<{ payload: BotDispatchPayload; webhookUrl?: string }> = []
    const clients = new Map<string, EvalMockFeishuClient>()
    const manager = new BotManager({
      store: new BridgeStore(storage),
      secrets,
      dispatcher: {
        dispatch: async (payload, opts) => {
          dispatches.push({ payload, webhookUrl: opts?.webhookUrl })
          return { accepted: true, statusCode: 200 }
        }
      },
      getSettings: () => ({ ...DEFAULT_GLOBAL_SETTINGS, enableGroupRelay: true, groupRelayMaxRounds: 2 }),
      clientFactory: (b) => {
        const c = new EvalMockFeishuClient(b.name.toLowerCase(), `ou_bot_${b.appId}`)
        clients.set(b.id, c)
        return c
      }
    })
    try {
      await manager.initialize()
      const coder = await manager.createBot({
        name: 'Coder',
        appId: 'cli_coder_eval',
        appSecret: 'sec_coder_eval',
        targetBot: 'CoderBot',
        webhookUrl: 'http://127.0.0.1:9999/coder',
        allowedChatIds: 'oc_grp_eval',
        groupReplyMode: 'in-place'
      })
      const reviewer = await manager.createBot({
        name: 'Reviewer',
        appId: 'cli_rev_eval',
        appSecret: 'sec_rev_eval',
        targetBot: 'ReviewBot',
        webhookUrl: 'http://127.0.0.1:9999/reviewer',
        allowedChatIds: 'oc_grp_eval',
        groupReplyMode: 'in-place'
      })
      const { code: c1 } = await manager.createPairingCode(coder.id)
      const { code: c2 } = await manager.createPairingCode(reviewer.id)
      const inbound = (overrides: Partial<FeishuIncomingMessage>): FeishuIncomingMessage => ({
        messageId: `om_${Math.random().toString(36).slice(2, 8)}`,
        chatId: 'oc_grp_eval',
        chatType: 'group',
        senderOpenId: 'ou_owner_eval',
        senderUnionId: 'on_owner_eval',
        senderType: 'user',
        messageType: 'text',
        rawContent: JSON.stringify({ text: overrides.text ?? 'hi' }),
        text: 'hi',
        mentions: [],
        createTimeMs: 1_765_000_000_000,
        ...overrides
      })
      await manager.handleIncomingMessage(coder.id, inbound({ chatId: 'oc_dm_c', chatType: 'p2p', text: `/pair ${c1}` }))
      await manager.handleIncomingMessage(reviewer.id, inbound({ chatId: 'oc_dm_r', chatType: 'p2p', text: `/pair ${c2}` }))

      const start = await manager.handleIncomingMessage(coder.id, inbound({
        text: '@_user_1 审查改动',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_cli_coder_eval', name: 'Coder' }]
      }))
      assert.equal(start.reason, 'dispatched')
      assert.equal(dispatches.length, 1)

      const handoff = await manager.handleBotComplete({
        requestId: start.requestId!,
        answer: '初版完成，交由 Reviewer 复核',
        relayTo: 'Reviewer',
        relayPrompt: '请给出最终意见'
      })
      assert.equal(handoff.ok, true)
      assert.equal(handoff.relay?.ok, true)
      assert.equal(dispatches.length, 2)

      // Duplicate ack on already-settled Coder request must NOT re-dispatch Reviewer.
      const dupAckCoder = await manager.handleBotComplete({
        requestId: start.requestId!,
        answer: '收到',
        relayTo: 'Reviewer'
      })
      assert.equal(dupAckCoder.ok, false)
      assert.equal(dupAckCoder.code, 'already_settled')
      assert.equal(dispatches.length, 2)

      // Reviewer completes terminally; subsequent duplicate NO_REPLY / ack loop is blocked.
      const req1 = handoff.relay!.request_id!
      const revDone = await manager.handleBotComplete({ requestId: req1, answer: '复核通过' })
      assert.equal(revDone.ok, true)
      assert.equal(revDone.relay, undefined)

      const revLoopAck = await manager.handleBotComplete({
        requestId: req1,
        answer: 'NO_REPLY',
        relayTo: 'Coder'
      })
      assert.equal(revLoopAck.ok, false)
      assert.equal(revLoopAck.code, 'already_settled')
      assert.equal(dispatches.length, 2)
    } finally {
      await manager.dispose()
    }
  })

  test('10.3 AUTOMATION_PROMPT mandates NO_REPLY after done/fail and group relay rejects self-relay and fanout', async () => {
    assert.ok(AUTOMATION_PROMPT.includes('NO_REPLY'), 'AUTOMATION_PROMPT must instruct NO_REPLY after done/fail')
    const storage = new EvalMemStorage()
    const secrets = new EvalMemSecrets()
    const dispatches: BotDispatchPayload[] = []
    const manager = new BotManager({
      store: new BridgeStore(storage),
      secrets,
      dispatcher: { dispatch: async (p) => { dispatches.push(p); return { accepted: true, statusCode: 200 } } },
      getSettings: () => ({ ...DEFAULT_GLOBAL_SETTINGS, enableGroupRelay: true }),
      clientFactory: (b) => new EvalMockFeishuClient(b.name, `ou_bot_${b.appId}`)
    })
    try {
      await manager.initialize()
      const bot = await manager.createBot({
        name: 'Solo',
        appId: 'cli_solo',
        appSecret: 'sec_solo',
        targetBot: 'SoloBot',
        webhookUrl: 'http://127.0.0.1:9999/solo',
        allowedChatIds: 'oc_grp_solo',
        groupReplyMode: 'in-place'
      })
      const { code } = await manager.createPairingCode(bot.id)
      await manager.handleIncomingMessage(bot.id, {
        messageId: 'om_pair_solo', chatId: 'oc_dm_solo', chatType: 'p2p',
        senderOpenId: 'ou_owner_solo', senderType: 'user', messageType: 'text',
        rawContent: JSON.stringify({ text: `/pair ${code}` }), text: `/pair ${code}`, mentions: [], createTimeMs: 1
      })
      const reqSelf = await manager.handleIncomingMessage(bot.id, {
        messageId: 'om_self_loop', chatId: 'oc_grp_solo', chatType: 'group',
        senderOpenId: 'ou_owner_solo', senderType: 'user', messageType: 'text',
        rawContent: '{"text":"@_user_1 test"}', text: '@_user_1 test',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_cli_solo', name: 'Solo' }], createTimeMs: 2
      })
      const doneSelf = await manager.handleBotComplete({ requestId: reqSelf.requestId!, answer: 'ok', relayTo: 'Solo' })
      assert.equal(doneSelf.ok, true)
      assert.equal(doneSelf.relay?.ok, false)
      assert.equal(doneSelf.relay?.code, 'self_relay_forbidden')
      assert.equal(dispatches.length, 1)
    } finally {
      await manager.dispose()
    }
  })
})

describe('Cluster 4: Zsh / JSON Pipe Safety in Scripts & CLI', () => {
  test('4.1 dev-replay.ts --json produces valid non-empty JSON report on stdout', async () => {
    const res = await runCmd('bun', ['scripts/dev-replay.ts', '--json'], {
      env: { ORCA_FEISHU_BOTS_RUNTIME: 'none' }
    })
    assert.equal(res.code, 0)
    assert.ok(res.stdout.trim().length > 0)
    const parsed = JSON.parse(res.stdout) as { ok: unknown; total: unknown; passed: unknown; scenarios: unknown }
    assert.equal(parsed.ok, true)
    assert.equal(typeof parsed.total, 'number')
    assert.equal(parsed.passed, parsed.total)
    assert.ok(Array.isArray(parsed.scenarios))
  })

  test('4.2 CLI/script JSON pipelines output valid JSON and tolerate empty or malformed JSON inputs', async () => {
    if (await hasBinary('orca')) {
      const okRes = await runCmd('orca', ['plugin', 'validate', '.', '--json'])
      assert.equal(okRes.code, 0, `orca plugin validate failed: ${okRes.stderr}`)
      const okJson = JSON.parse(okRes.stdout) as { ok: boolean }
      assert.equal(okJson.ok, true)

      const missingDir = join(tmpdir(), `step05-missing-plugin-${Date.now()}`)
      const errRes = await runCmd('orca', ['plugin', 'validate', missingDir, '--json'])
      assert.notEqual(errRes.code, 0)
      const errJson = JSON.parse(errRes.stdout) as { ok: boolean; error?: { code?: string } }
      assert.equal(errJson.ok, false)
      assert.equal(typeof errJson.error?.code, 'string')
    }

    // Verify install.sh python fallback handles empty and malformed inputs safely (no JSONDecodeError crash).
    const installSh = await readFile(join(REPO_ROOT, 'scripts', 'install.sh'), 'utf8')
    const match = installSh.match(/python3 - [^\n]+<<'PY'\n([\s\S]*?)\nPY\b/)
    assert.ok(match?.[1], 'install.sh python fallback heredoc missing')
    const dir = await mkdtemp(join(tmpdir(), 'step05-install-json-'))
    try {
      const emptyFile = join(dir, 'empty.json')
      const badFile = join(dir, 'bad.json')
      const outDir = join(dir, 'out')
      await mkdir(outDir, { recursive: true })
      await writeFile(emptyFile, '', 'utf8')
      await writeFile(badFile, '{not-json', 'utf8')
      const emptyRes = await runCmd('python3', ['-c', match[1], emptyFile, outDir, 'yakwu/orca-feishu-bots'])
      assert.equal(emptyRes.code, 0, `install.sh python fallback crashed on empty input: ${emptyRes.stderr}`)
      const badRes = await runCmd('python3', ['-c', match[1], badFile, outDir, 'yakwu/orca-feishu-bots'])
      assert.equal(badRes.code, 0, `install.sh python fallback crashed on malformed input: ${badRes.stderr}`)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }

    // Verify mcp-bridge ignores malformed stdin lines and still emits valid JSON-RPC error output.
    const missingRuntime = join(tmpdir(), `step05-pipe-missing-${Date.now()}.json`)
    const bridgeRes = await runCmd('bun', ['scripts/mcp-bridge.ts'], {
      env: { ORCA_FEISHU_BOTS_RUNTIME: missingRuntime },
      stdinText: `not-json\n${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' })}\n`
    })
    assert.equal(bridgeRes.code, 0)
    const bridgeJson = JSON.parse(bridgeRes.stdout.trim()) as { id: number; error?: { code: number; message: string } }
    assert.equal(bridgeJson.id, 7)
    assert.equal(typeof bridgeJson.error?.code, 'number')
  })

  test('4.3 AGENTS.md documents zsh glob quoting, JSON pipe guards, and no sleep polling', async () => {
    const agents = await readFile(join(REPO_ROOT, 'AGENTS.md'), 'utf8')
    assert.ok(agents.includes('zsh') || agents.includes('Zsh'), 'AGENTS.md must mention zsh shell safety')
    assert.ok(agents.includes('*.ts') && (agents.includes("'") || agents.includes('quote')), 'AGENTS.md must show quoting globs like *.ts')
    assert.ok(agents.includes('JSON') && agents.includes('sleep'), 'AGENTS.md must cover JSON pipe checks and avoiding sleep polling')
  })
})
