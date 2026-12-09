import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, assert, describe, test } from 'orca/testing'
import {
  parseAntigravitySessionLog,
  parseClaudeSessionLog,
  parseCodexSessionLog,
  UsageTracker
} from './usage-tracker'

const createdDirs: string[] = []

async function makeTempDir(prefix = 'feishu-usage-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  createdDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

function createSessionDb(dbPath: string, rows: Array<{ sessionId: string; nativeId: string; record: Record<string, unknown> }>) {
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE agent_session_records (
      session_id TEXT PRIMARY KEY,
      record_json TEXT NOT NULL,
      adopted_native_id TEXT
    );
  `)
  const stmt = db.prepare('INSERT INTO agent_session_records (session_id, record_json, adopted_native_id) VALUES (?, ?, ?)')
  for (const r of rows) {
    stmt.run(r.sessionId, JSON.stringify(r.record), r.nativeId)
  }
  db.close()
}

function createOrchestrationDb(dbPath: string) {
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      created_by_terminal_handle TEXT,
      status TEXT,
      created_at TEXT
    );
    CREATE TABLE dispatch_contexts (
      id TEXT PRIMARY KEY,
      task_id TEXT,
      creator_handle TEXT,
      creator_orca_session_id TEXT,
      assignee_orca_session_id TEXT,
      process_incarnation TEXT,
      host_scope TEXT,
      status TEXT,
      created_at TEXT
    );
    CREATE TABLE message_dispatch_provenance (
      message_id TEXT PRIMARY KEY,
      dispatch_id TEXT,
      task_id TEXT
    );
    CREATE TABLE attempt_observation_facts (
      id TEXT PRIMARY KEY,
      dispatch_id TEXT,
      task_id TEXT
    );
    CREATE TABLE worker_dispatches (
      dispatch_id TEXT PRIMARY KEY,
      state TEXT,
      agent_terminal_handle TEXT
    );
    CREATE TABLE worker_terminal_resources (
      id TEXT PRIMARY KEY,
      origin_dispatch_id TEXT,
      owner_dispatch_id TEXT,
      terminal_handle TEXT,
      process_incarnation TEXT,
      host_scope TEXT
    );
    CREATE TABLE worker_terminal_archives (
      dispatch_id TEXT PRIMARY KEY,
      content TEXT
    );
    CREATE TABLE remote_dispatches (
      dispatch_id TEXT PRIMARY KEY,
      environment_id TEXT,
      creator_orca_session_id TEXT,
      creator_handle TEXT,
      created_at TEXT
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      type TEXT,
      from_handle TEXT,
      to_handle TEXT,
      created_at TEXT
    );
  `)
  return db
}

describe('UsageTracker native log parsers', () => {
  test('parses Claude JSONL with streaming message.id deduplication, turn slicing, and subagents/', async () => {
    const root = await makeTempDir()
    const sessionFile = join(root, 'sess-claude-1.jsonl')
    const subDir = join(root, 'sess-claude-1', 'subagents')
    await mkdir(subDir, { recursive: true })

    const lines = [
      // Earlier unrelated turn
      JSON.stringify({ type: 'user', timestamp: '2026-12-09T01:00:00Z', message: { role: 'user', content: 'req_old_turn hello' } }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-09T01:00:05Z',
        message: { id: 'msg_old', model: 'claude-sonnet-4-5', usage: { input_tokens: 9999, output_tokens: 500 } }
      }),
      // Target turn
      JSON.stringify({ type: 'user', timestamp: '2026-12-09T02:00:00Z', message: { role: 'user', content: 'request_id: req_target_1 please check' } }),
      // Streaming partial chunk 1 for msg_stream_1
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-09T02:00:03Z',
        message: {
          id: 'msg_stream_1',
          model: 'linkyrouter-ccmax/claude-sonnet-4-5-20250929',
          usage: {
            input_tokens: 100,
            output_tokens: 12,
            cache_read_input_tokens: 1000,
            cache_creation_input_tokens: 500,
            cache_creation: { ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: 200 }
          }
        }
      }),
      // Streaming final chunk 2 for SAME msg_stream_1 (must overwrite chunk 1, NOT sum!)
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-09T02:00:05Z',
        message: {
          id: 'msg_stream_1',
          model: 'linkyrouter-ccmax/claude-sonnet-4-5-20250929',
          usage: {
            input_tokens: 100,
            output_tokens: 80,
            cache_read_input_tokens: 1000,
            cache_creation_input_tokens: 500,
            cache_creation: { ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: 200 }
          }
        }
      }),
      // Tool result user message inside same turn (must NOT end turn!)
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-09T02:00:06Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }] }
      }),
      // Second assistant message in same turn
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-09T02:00:10Z',
        message: { id: 'msg_turn_2', model: 'claude-sonnet-4-5', usage: { input_tokens: 50, output_tokens: 40, cache_read_input_tokens: 1200 } }
      }),
      // Next turn (must stop here)
      JSON.stringify({ type: 'user', timestamp: '2026-12-09T02:05:00Z', message: { role: 'user', content: 'req_next_turn another task' } }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-09T02:05:05Z',
        message: { id: 'msg_next', model: 'claude-sonnet-4-5', usage: { input_tokens: 8888, output_tokens: 888 } }
      })
    ]
    await writeFile(sessionFile, lines.join('\n'), 'utf8')

    // In-window subagent
    await writeFile(
      join(subDir, 'agent-sub1.jsonl'),
      [
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T02:00:07Z', message: { id: 'sub_m1', model: 'claude-haiku-4-5', usage: { input_tokens: 200, output_tokens: 50 } } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T02:00:08Z', message: { id: 'sub_m1', model: 'claude-haiku-4-5', usage: { input_tokens: 200, output_tokens: 100 } } })
      ].join('\n'),
      'utf8'
    )
    // Out-of-window subagent from earlier turn (must be excluded)
    await writeFile(
      join(subDir, 'agent-old.jsonl'),
      JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T01:00:02Z', message: { id: 'sub_old', model: 'claude-haiku-4-5', usage: { input_tokens: 5000, output_tokens: 500 } } }),
      'utf8'
    )

    const parsed = await parseClaudeSessionLog(sessionFile, { anchorMarker: 'req_target_1' })
    assert.equal(parsed.found, true)
    const sonnet = parsed.byModel.get('claude-sonnet-4-5')!
    assert.equal(sonnet.input, 150) // 100 + 50 (not 250!)
    assert.equal(sonnet.output, 120) // 80 + 40 (not 12 + 80 + 40!)
    assert.equal(sonnet.cacheRead, 2200)
    assert.equal(sonnet.cacheWrite, 500)
    assert.equal(sonnet.cacheWrite5m, 300)
    assert.equal(sonnet.cacheWrite1h, 200)

    assert.equal(parsed.subagentNodes.length, 1)
    assert.equal(parsed.subagentNodes[0].name, 'agent-sub1')
    assert.equal(parsed.subagentNodes[0].byModel.get('claude-haiku-4-5')?.output, 100)
  })

  test('parses Antigravity transcript.jsonl and recursively attributes invoke_subagent conversations', async () => {
    const root = await makeTempDir()
    const mainConv = '11111111-1111-4111-8111-111111111111'
    const subConv = '22222222-2222-4222-8222-222222222222'
    const brainDir = join(root, 'agy-sessions', 'acc1', 'brain')
    const mainLog = join(brainDir, mainConv, '.system_generated', 'logs', 'transcript.jsonl')
    const subLog = join(brainDir, subConv, '.system_generated', 'logs', 'transcript.jsonl')
    await mkdir(join(brainDir, mainConv, '.system_generated', 'logs'), { recursive: true })
    await mkdir(join(brainDir, subConv, '.system_generated', 'logs'), { recursive: true })

    await writeFile(
      mainLog,
      [
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-12-09T03:00:00Z', content: 'req_agy_1 analyze' }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-09T03:00:04Z',
          model: 'gemini-2.5-pro',
          input_tokens: 1000,
          cache_read_tokens: 4000,
          output_tokens: 250,
          tool_calls: [{ name: 'invoke_subagent' }]
        }),
        JSON.stringify({
          step_index: 3,
          type: 'GENERIC',
          created_at: '2026-12-09T03:00:05Z',
          content: `{"conversationId": "${subConv}"}`
        }),
        JSON.stringify({ step_index: 4, type: 'USER_INPUT', created_at: '2026-12-09T03:10:00Z', content: 'req_agy_2 next' }),
        JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', created_at: '2026-12-09T03:10:05Z', model: 'gemini-2.5-pro', input_tokens: 9000, output_tokens: 900 })
      ].join('\n'),
      'utf8'
    )

    await writeFile(
      subLog,
      [
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-12-09T03:00:05Z', content: 'research codebase' }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-09T03:00:08Z',
          model: 'gemini-2.5-flash',
          input_tokens: 500,
          cache_read_tokens: 1500,
          output_tokens: 120
        })
      ].join('\n'),
      'utf8'
    )

    const parsed = await parseAntigravitySessionLog(mainLog, {
      anchorMarker: 'req_agy_1',
      agySessionsDir: join(root, 'agy-sessions')
    })
    assert.equal(parsed.found, true)
    assert.equal(parsed.byModel.get('gemini-2.5-pro')?.total, 5250)
    assert.equal(parsed.subagentNodes.length, 1)
    assert.equal(parsed.subagentNodes[0].byModel.get('gemini-2.5-flash')?.total, 2120)
  })

  test('parses Codex JSONL using monotonic total_token_usage deltas without double-counting duplicates', async () => {
    const root = await makeTempDir()
    const codexLog = join(root, 'rollout-2026-12-09-codex1.jsonl')

    await writeFile(
      codexLog,
      [
        JSON.stringify({ type: 'session_meta', timestamp: '2026-12-09T04:00:00Z', payload: { id: 'codex1' } }),
        JSON.stringify({ type: 'turn_context', timestamp: '2026-12-09T04:00:01Z', payload: { model: 'linkyrouter-codex/gpt-5.3-codex' } }),
        JSON.stringify({ type: 'response_item', timestamp: '2026-12-09T04:00:02Z', payload: { type: 'message', role: 'user', content: 'req_codex_1 fix bug' } }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-09T04:00:05Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, cache_write_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 20 }
            }
          }
        }),
        // Duplicate heartbeat with same total_token_usage (delta must be 0!)
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-09T04:00:06Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, cache_write_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 20 }
            }
          }
        }),
        // Second call in same turn
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-09T04:00:09Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 1500, cached_input_tokens: 800, cache_write_input_tokens: 0, output_tokens: 250, reasoning_output_tokens: 50 }
            }
          }
        })
      ].join('\n'),
      'utf8'
    )

    const parsed = await parseCodexSessionLog(codexLog, { anchorMarker: 'req_codex_1' })
    assert.equal(parsed.found, true)
    const gpt = parsed.byModel.get('gpt-5.3')!
    assert.equal(gpt.input, 700) // 1500 - 800 cached
    assert.equal(gpt.cacheRead, 800)
    assert.equal(gpt.output, 250)
    assert.equal(gpt.reasoning, 50)
    assert.equal(gpt.total, 1750)
  })
})

describe('UsageTracker full-chain orchestration recursion & graceful degradation', () => {
  test('traces primary Bot -> handoff Bot -> dispatched Worker -> prevents cycles & flags remote nodes', async () => {
    const root = await makeTempDir()
    const appData = join(root, 'orca-appdata')
    const botsDir = join(root, 'orca-bots')
    const claudeDir = join(root, 'claude')
    const codexDir = join(root, 'codex')
    const agyDir = join(appData, 'agy-sessions')

    await mkdir(join(botsDir, 'bot-5'), { recursive: true })
    await writeFile(join(botsDir, 'bot-5', 'bot.json'), JSON.stringify({ id: 'b5', name: 'MainBot', agent: 'claude' }), 'utf8')

    // 1. Primary Bot (Claude) log
    const claudeProj = join(claudeDir, 'projects', '-Users-demo--orca-bots-bot-5')
    await mkdir(claudeProj, { recursive: true })
    await writeFile(
      join(claudeProj, 'native-primary.jsonl'),
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-09T05:00:00Z', message: { role: 'user', content: 'request_id: req_chain_1 build feature' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T05:00:10Z', message: { id: 'p1', model: 'claude-sonnet-4-5', usage: { input_tokens: 1000, output_tokens: 200 } } })
      ].join('\n'),
      'utf8'
    )

    // 2. Handoff target Bot (Antigravity, reused session anchored by msg_handoff_1)
    const handoffNative = '33333333-3333-4333-8333-333333333333'
    const handoffLogDir = join(agyDir, 's1', 'brain', handoffNative, '.system_generated', 'logs')
    await mkdir(handoffLogDir, { recursive: true })
    await writeFile(
      join(handoffLogDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-12-09T01:00:00Z', content: 'earlier chat' }),
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-12-09T01:00:05Z', model: 'gemini-2.5-pro', input_tokens: 99999, output_tokens: 9999 }),
        JSON.stringify({ step_index: 3, type: 'USER_INPUT', created_at: '2026-12-09T05:00:12Z', content: '[msg_handoff_1] handle sub-work' }),
        JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', created_at: '2026-12-09T05:00:18Z', model: 'gemini-2.5-flash', input_tokens: 2000, cache_read_tokens: 500, output_tokens: 300 })
      ].join('\n'),
      'utf8'
    )

    // 3. Dispatched Worker (Codex, spawned by Handoff Bot via tasks + worker_terminal_resources)
    const workerCodexDir = join(codexDir, 'sessions', '2026', '12', '09')
    await mkdir(workerCodexDir, { recursive: true })
    await writeFile(
      join(workerCodexDir, 'rollout-2026-12-09-native-worker.jsonl'),
      [
        JSON.stringify({ type: 'turn_context', timestamp: '2026-12-09T05:00:20Z', payload: { model: 'gpt-5' } }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-09T05:00:25Z',
          payload: {
            type: 'token_count',
            info: { total_token_usage: { input_tokens: 3000, cached_input_tokens: 1000, output_tokens: 400 } }
          }
        })
      ].join('\n'),
      'utf8'
    )

    const baseMs = Date.parse('2026-12-09T05:00:00Z')
    createSessionDb(join(appData, 'agent-session-domain.db'), [
      {
        sessionId: 'sid-primary',
        nativeId: 'native-primary',
        record: {
          provider: 'claude',
          accountHome: { path: claudeDir },
          location: { executionHostId: 'local', workspaceId: 'folder:bot-5' },
          createdAt: baseMs - 60_000,
          updatedAt: baseMs + 20_000
        }
      },
      {
        sessionId: 'sid-handoff',
        nativeId: handoffNative,
        record: {
          provider: 'antigravity',
          location: { executionHostId: 'local', workspaceId: 'folder:bot-8' },
          createdAt: baseMs - 3_600_000, // Reused older session!
          updatedAt: baseMs + 30_000
        }
      },
      {
        sessionId: 'sid-worker',
        nativeId: 'native-worker',
        record: {
          provider: 'codex',
          accountHome: { path: codexDir },
          location: { executionHostId: 'local', workspaceId: 'wt:repo' },
          createdAt: baseMs + 20_000,
          updatedAt: baseMs + 30_000
        }
      }
    ])

    const odb = createOrchestrationDb(join(appData, 'orchestration.db'))
    // Primary -> Handoff Bot
    odb.prepare('INSERT INTO messages (id, type, from_handle, to_handle, created_at) VALUES (?, ?, ?, ?, ?)').run(
      'msg_handoff_1',
      'handoff',
      'orca_session_id:sid-primary',
      'orca_session_id:sid-handoff',
      '2026-12-09 05:00:12'
    )
    // Cycle back: Handoff Bot -> Primary (must NOT loop or double-count!)
    odb.prepare('INSERT INTO messages (id, type, from_handle, to_handle, created_at) VALUES (?, ?, ?, ?, ?)').run(
      'msg_cycle_back',
      'question',
      'orca_session_id:sid-handoff',
      'orca_session_id:sid-primary',
      '2026-12-09 05:00:15'
    )
    // Handoff Bot -> Local Worker via tasks + message_dispatch_provenance + worker_terminal_resources
    odb.prepare('INSERT INTO tasks (id, created_by_terminal_handle, status, created_at) VALUES (?, ?, ?, ?)').run(
      'task_w1',
      'orca_session_id:sid-handoff',
      'completed',
      '2026-12-09 05:00:19'
    )
    odb.prepare('INSERT INTO message_dispatch_provenance (message_id, dispatch_id, task_id) VALUES (?, ?, ?)').run(
      'msg_prov_1',
      'ctx_w1',
      'task_w1'
    )
    odb.prepare('INSERT INTO worker_terminal_resources (id, origin_dispatch_id, owner_dispatch_id, terminal_handle, process_incarnation, host_scope) VALUES (?, ?, ?, ?, ?, ?)').run(
      'res_w1',
      'ctx_w1',
      'ctx_w1',
      'structworker_1',
      'structured:sid-worker',
      '{"kind":"local","hostId":"local"}'
    )
    // Primary -> Remote Worker (must flag remoteNodes & unattributedCount without crashing)
    odb.prepare('INSERT INTO dispatch_contexts (id, task_id, creator_orca_session_id, host_scope, status, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      'ctx_remote_1',
      'task_r1',
      'sid-primary',
      '{"kind":"remote","hostId":"linux-box"}',
      'completed',
      '2026-12-09 05:00:14'
    )
    odb.close()

    const tracker = new UsageTracker({
      orcaAppDataDir: appData,
      orcaBotsDir: botsDir,
      claudeConfigDir: claudeDir,
      codexHomeDir: codexDir,
      agySessionsDir: agyDir,
      now: () => baseMs + 60_000
    })

    const res = await tracker.attributeRequest({
      requestId: 'req_chain_1',
      targetBot: 'MainBot',
      createdAt: baseMs,
      completedAt: baseMs + 30_000,
      status: 'posted'
    })

    // Primary = 1000 + 200 = 1200
    assert.equal(res.primary.total, 1200)
    // Downstream = Handoff (2000 + 500 + 300 = 2800) + Worker (2000 in + 1000 cached + 400 out = 3400) = 6200
    assert.equal(res.downstream.total, 6200)
    assert.equal(res.total.total, 7400)
    assert.equal(res.byModel.length, 3)
    assert.equal(res.remoteNodes, 1)
    assert.equal(res.unattributedCount, 1)
    assert.ok(res.costUsd !== null && res.costUsd > 0)
    assert.equal(res.status, 'partial') // unattributed remote node present
  })

  test('silently degrades when Orca databases and log directories are missing', async () => {
    const emptyRoot = await makeTempDir()
    const tracker = new UsageTracker({
      orcaAppDataDir: join(emptyRoot, 'no-appdata'),
      orcaBotsDir: join(emptyRoot, 'no-bots'),
      claudeConfigDir: join(emptyRoot, 'no-claude'),
      codexHomeDir: join(emptyRoot, 'no-codex'),
      agySessionsDir: join(emptyRoot, 'no-agy'),
      now: () => 1_765_000_000_000
    })

    const res = await tracker.attributeRequest({
      requestId: 'req_missing_1',
      targetBot: 'GhostBot',
      createdAt: 1_765_000_000_000,
      status: 'posted'
    })

    assert.equal(res.status, 'pending')
    assert.equal(res.total.total, 0)
    assert.equal(res.costUsd, 0)
    assert.deepEqual(res.byModel, [])
  })
})

describe('UsageTracker regression guards (cross-turn isolation, bounded fallback, invoke_subagent scoping)', () => {
  test('prevents cross-turn attribution bleed in shared Claude sessions when consecutive turns are <60s apart', async () => {
    const root = await makeTempDir()
    const sessionFile = join(root, 'sess-shared.jsonl')
    const subDir = join(root, 'sess-shared', 'subagents')
    await mkdir(subDir, { recursive: true })

    // Two turns only 20 seconds apart in the same shared session:
    // Turn 1: 02:00:00Z .. 02:00:10Z (nextTurnStartMs = 02:00:20Z)
    // Turn 2: 02:00:20Z .. 02:00:30Z (last turn)
    await writeFile(
      sessionFile,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-09T02:00:00Z', message: { role: 'user', content: 'request_id: req_turn_1 first' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T02:00:10Z', message: { id: 'm1', model: 'claude-sonnet-4-5', usage: { input_tokens: 100, output_tokens: 50 } } }),
        JSON.stringify({ type: 'user', timestamp: '2026-12-09T02:00:20Z', message: { role: 'user', content: 'request_id: req_turn_2 second' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T02:00:30Z', message: { id: 'm2', model: 'claude-sonnet-4-5', usage: { input_tokens: 200, output_tokens: 80 } } })
      ].join('\n'),
      'utf8'
    )

    // Subagent 1 started during Turn 1 (02:00:05Z) and finished AFTER Turn 2 started (02:00:25Z) -> must belong ONLY to Turn 1!
    await writeFile(
      join(subDir, 'agent-turn1.jsonl'),
      [
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T02:00:05Z', message: { id: 's1a', model: 'claude-haiku-4-5', usage: { input_tokens: 300, output_tokens: 50 } } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T02:00:25Z', message: { id: 's1b', model: 'claude-haiku-4-5', usage: { input_tokens: 100, output_tokens: 20 } } })
      ].join('\n'),
      'utf8'
    )
    // Subagent 2 started right at Turn 2's boundary (02:00:20Z) -> half-open [t1, t2) puts it ONLY in Turn 2!
    await writeFile(
      join(subDir, 'agent-turn2-boundary.jsonl'),
      JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T02:00:20Z', message: { id: 's2b', model: 'claude-haiku-4-5', usage: { input_tokens: 400, output_tokens: 60 } } }),
      'utf8'
    )
    // Subagent 3 started during Turn 2 (02:00:24Z, <60s after Turn 1) -> must belong ONLY to Turn 2!
    await writeFile(
      join(subDir, 'agent-turn2.jsonl'),
      JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T02:00:24Z', message: { id: 's2', model: 'claude-haiku-4-5', usage: { input_tokens: 500, output_tokens: 100 } } }),
      'utf8'
    )

    const turn1 = await parseClaudeSessionLog(sessionFile, { anchorMarker: 'req_turn_1' })
    const turn2 = await parseClaudeSessionLog(sessionFile, { anchorMarker: 'req_turn_2' })

    assert.equal(turn1.found, true)
    assert.equal(turn1.nextTurnStartMs, Date.parse('2026-12-09T02:00:20Z'))
    assert.deepEqual(turn1.subagentNodes.map((n) => n.name), ['agent-turn1'])

    assert.equal(turn2.found, true)
    assert.equal(turn2.hasPrevTurn, true)
    assert.equal(turn2.nextTurnStartMs, null)
    assert.deepEqual(turn2.subagentNodes.map((n) => n.name).sort(), ['agent-turn2', 'agent-turn2-boundary'])
  })

  test('prevents cross-turn worker and handoff bleed in shared sessions spaced <60s apart', async () => {
    const root = await makeTempDir()
    const appData = join(root, 'orca-appdata')
    const botsDir = join(root, 'orca-bots')
    const claudeDir = join(root, 'claude')
    const codexDir = join(root, 'codex')
    const agyDir = join(appData, 'agy-sessions')

    await mkdir(join(botsDir, 'bot-shared'), { recursive: true })
    await writeFile(join(botsDir, 'bot-shared', 'bot.json'), JSON.stringify({ id: 'bs', name: 'SharedBot', agent: 'claude' }), 'utf8')

    const claudeProj = join(claudeDir, 'projects', '-Users-demo--orca-bots-bot-shared')
    await mkdir(claudeProj, { recursive: true })
    await writeFile(
      join(claudeProj, 'native-shared.jsonl'),
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-09T05:00:00Z', message: { role: 'user', content: 'request_id: req_shared_1 task one' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T05:00:10Z', message: { id: 'p1', model: 'claude-sonnet-4-5', usage: { input_tokens: 1000, output_tokens: 100 } } }),
        JSON.stringify({ type: 'user', timestamp: '2026-12-09T05:00:20Z', message: { role: 'user', content: 'request_id: req_shared_2 task two' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T05:00:30Z', message: { id: 'p2', model: 'claude-sonnet-4-5', usage: { input_tokens: 2000, output_tokens: 200 } } })
      ].join('\n'),
      'utf8'
    )

    // Worker 1 (spawned in Turn 1 at 05:00:05Z) & Worker 2 (spawned in Turn 2 at 05:00:22Z)
    const workerCodexDir = join(codexDir, 'sessions', '2026', '12', '09')
    await mkdir(workerCodexDir, { recursive: true })
    await writeFile(
      join(workerCodexDir, 'rollout-w1.jsonl'),
      [
        JSON.stringify({ type: 'turn_context', timestamp: '2026-12-09T05:00:05Z', payload: { model: 'gpt-5' } }),
        JSON.stringify({ type: 'event_msg', timestamp: '2026-12-09T05:00:08Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 300, output_tokens: 50 } } } })
      ].join('\n'),
      'utf8'
    )
    await writeFile(
      join(workerCodexDir, 'rollout-w2.jsonl'),
      [
        JSON.stringify({ type: 'turn_context', timestamp: '2026-12-09T05:00:22Z', payload: { model: 'gpt-5' } }),
        JSON.stringify({ type: 'event_msg', timestamp: '2026-12-09T05:00:26Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 700, output_tokens: 100 } } } })
      ].join('\n'),
      'utf8'
    )

    // Handoff 2 (sent in Turn 2 at 05:00:24Z, <60s after Turn 1)
    const handoffNative = '44444444-4444-4444-8444-444444444444'
    const handoffDir = join(agyDir, 's1', 'brain', handoffNative, '.system_generated', 'logs')
    await mkdir(handoffDir, { recursive: true })
    await writeFile(
      join(handoffDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-12-09T05:00:24Z', content: '[msg_h2] do turn 2 work' }),
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-12-09T05:00:28Z', model: 'gemini-2.5-flash', input_tokens: 900, output_tokens: 100 })
      ].join('\n'),
      'utf8'
    )

    const baseMs = Date.parse('2026-12-09T05:00:00Z')
    createSessionDb(join(appData, 'agent-session-domain.db'), [
      {
        sessionId: 'sid-shared',
        nativeId: 'native-shared',
        record: { provider: 'claude', accountHome: { path: claudeDir }, location: { executionHostId: 'local', workspaceId: 'folder:bot-shared' }, createdAt: baseMs - 60_000, updatedAt: baseMs + 40_000 }
      },
      {
        sessionId: 'sid-w1',
        nativeId: 'w1',
        record: { provider: 'codex', accountHome: { path: codexDir }, location: { executionHostId: 'local' }, createdAt: baseMs + 5_000, updatedAt: baseMs + 9_000 }
      },
      {
        sessionId: 'sid-w2',
        nativeId: 'w2',
        record: { provider: 'codex', accountHome: { path: codexDir }, location: { executionHostId: 'local' }, createdAt: baseMs + 22_000, updatedAt: baseMs + 27_000 }
      },
      {
        sessionId: 'sid-h2',
        nativeId: handoffNative,
        record: { provider: 'antigravity', location: { executionHostId: 'local' }, createdAt: baseMs + 24_000, updatedAt: baseMs + 29_000 }
      }
    ])

    const odb = createOrchestrationDb(join(appData, 'orchestration.db'))
    odb.prepare('INSERT INTO dispatch_contexts (id, task_id, creator_orca_session_id, assignee_orca_session_id, host_scope, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'ctx_w1', 'task_1', 'sid-shared', 'sid-w1', 'local', 'completed', '2026-12-09 05:00:05'
    )
    odb.prepare('INSERT INTO dispatch_contexts (id, task_id, creator_orca_session_id, assignee_orca_session_id, host_scope, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'ctx_w2', 'task_2', 'sid-shared', 'sid-w2', 'local', 'completed', '2026-12-09 05:00:22'
    )
    odb.prepare('INSERT INTO messages (id, type, from_handle, to_handle, created_at) VALUES (?, ?, ?, ?, ?)').run(
      'msg_h2', 'handoff', 'orca_session_id:sid-shared', 'orca_session_id:sid-h2', '2026-12-09 05:00:24'
    )
    odb.close()

    const tracker = new UsageTracker({
      orcaAppDataDir: appData,
      orcaBotsDir: botsDir,
      claudeConfigDir: claudeDir,
      codexHomeDir: codexDir,
      agySessionsDir: agyDir,
      now: () => baseMs + 60_000
    })

    const res1 = await tracker.attributeRequest({
      requestId: 'req_shared_1',
      targetBot: 'SharedBot',
      createdAt: baseMs,
      completedAt: baseMs + 10_000,
      status: 'posted'
    })
    const res2 = await tracker.attributeRequest({
      requestId: 'req_shared_2',
      targetBot: 'SharedBot',
      createdAt: baseMs + 20_000,
      completedAt: baseMs + 30_000,
      status: 'posted'
    })

    // Turn 1: primary (1100) + worker 1 (350) = 1450; MUST NOT include worker 2 or handoff 2!
    assert.equal(res1.primary.total, 1100)
    assert.equal(res1.downstream.total, 350)
    assert.equal(res1.total.total, 1450)

    // Turn 2: primary (2200) + worker 2 (800) + handoff 2 (1000) = 4000; MUST NOT include worker 1!
    assert.equal(res2.primary.total, 2200)
    assert.equal(res2.downstream.total, 1800)
    assert.equal(res2.total.total, 4000)
  })

  test('enforces mtime filtering, file-count cap, single-file size cap, and stale failed skip on fallback scan', async () => {
    const root = await makeTempDir()
    const claudeProj = join(root, 'claude', 'projects', '-Users-demo-proj')
    await mkdir(claudeProj, { recursive: true })
    const baseMs = Date.parse('2026-12-09T06:00:00Z')

    // 1. Old file modified 2 hours before request -> must be excluded by mtimeMs filter even if it has requestId.
    const oldFile = join(claudeProj, 'old.jsonl')
    await writeFile(
      oldFile,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-09T06:00:00Z', message: { role: 'user', content: 'req_old_mtime' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T06:00:02Z', message: { id: 'm_old', model: 'claude-sonnet-4-5', usage: { input_tokens: 100, output_tokens: 50 } } })
      ].join('\n'),
      'utf8'
    )
    const twoHoursBefore = new Date(baseMs - 2 * 3_600_000)
    await utimes(oldFile, twoHoursBefore, twoHoursBefore)

    // 2. Oversized file (> maxFallbackFileBytes) -> must be skipped by size cap.
    const bigFile = join(claudeProj, 'oversized.jsonl')
    await writeFile(
      bigFile,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-09T06:00:00Z', message: { role: 'user', content: `req_oversized ${'x'.repeat(2048)}` } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T06:00:02Z', message: { id: 'm_big', model: 'claude-sonnet-4-5', usage: { input_tokens: 100, output_tokens: 50 } } })
      ].join('\n'),
      'utf8'
    )
    const inWin = new Date(baseMs + 3_000)
    await utimes(bigFile, inWin, inWin)

    // 3. Three in-window files; only newest 2 scanned when maxFallbackFiles=2 (mtime DESC).
    const olderInWin = join(claudeProj, 'inwin-oldest.jsonl')
    await writeFile(
      olderInWin,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-09T06:00:00Z', message: { role: 'user', content: 'req_capped_out' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T06:00:02Z', message: { id: 'm_cap', model: 'claude-sonnet-4-5', usage: { input_tokens: 100, output_tokens: 50 } } })
      ].join('\n'),
      'utf8'
    )
    await utimes(olderInWin, new Date(baseMs + 1_000), new Date(baseMs + 1_000))

    const newer1 = join(claudeProj, 'inwin-newer1.jsonl')
    await writeFile(newer1, JSON.stringify({ type: 'user', timestamp: '2026-12-09T06:00:05Z', message: { role: 'user', content: 'unrelated_1' } }), 'utf8')
    await utimes(newer1, new Date(baseMs + 5_000), new Date(baseMs + 5_000))

    const newer2 = join(claudeProj, 'inwin-newer2.jsonl')
    await writeFile(
      newer2,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-09T06:00:06Z', message: { role: 'user', content: 'req_newest_ok' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T06:00:07Z', message: { id: 'm_new', model: 'claude-sonnet-4-5', usage: { input_tokens: 300, output_tokens: 100 } } })
      ].join('\n'),
      'utf8'
    )
    await utimes(newer2, new Date(baseMs + 10_000), new Date(baseMs + 10_000))

    const tracker = new UsageTracker({
      orcaAppDataDir: join(root, 'appdata'),
      orcaBotsDir: join(root, 'bots'),
      claudeConfigDir: join(root, 'claude'),
      codexHomeDir: join(root, 'codex'),
      agySessionsDir: join(root, 'agy'),
      maxFallbackFiles: 2,
      maxFallbackFileBytes: 1024,
      now: () => baseMs + 30_000
    })

    // Excluded by mtimeMs filter
    const oldRes = await tracker.attributeRequest({ requestId: 'req_old_mtime', targetBot: 'AnyBot', createdAt: baseMs, status: 'posted' })
    assert.equal(oldRes.status, 'pending')

    // Excluded by single-file size cap (1024 bytes)
    const bigRes = await tracker.attributeRequest({ requestId: 'req_oversized', targetBot: 'AnyBot', createdAt: baseMs, status: 'posted' })
    assert.equal(bigRes.status, 'pending')

    // Excluded by maxFallbackFiles=2 (mtime DESC puts newer2 & newer1 ahead of olderInWin)
    const cappedRes = await tracker.attributeRequest({ requestId: 'req_capped_out', targetBot: 'AnyBot', createdAt: baseMs, status: 'posted' })
    assert.equal(cappedRes.status, 'pending')

    // Found because it is the newest file within cap & size limit
    const okRes = await tracker.attributeRequest({ requestId: 'req_newest_ok', targetBot: 'AnyBot', createdAt: baseMs, status: 'posted' })
    assert.equal(okRes.total.total, 400)

    // Stale failed request (>15 min old) skips fallback scan even when a matching file exists
    const staleTracker = new UsageTracker({
      orcaAppDataDir: join(root, 'appdata'),
      orcaBotsDir: join(root, 'bots'),
      claudeConfigDir: join(root, 'claude'),
      codexHomeDir: join(root, 'codex'),
      agySessionsDir: join(root, 'agy'),
      now: () => baseMs + 20 * 60_000
    })
    const staleFailed = await staleTracker.attributeRequest({
      requestId: 'req_newest_ok',
      targetBot: 'AnyBot',
      createdAt: baseMs,
      completedAt: baseMs + 10_000,
      status: 'failed'
    })
    assert.equal(staleFailed.status, 'pending')
    assert.equal(staleFailed.total.total, 0)
  })

  test('scopes Antigravity invoke_subagent extraction to matching callId / immediate step and ignores later unrelated UUIDs', async () => {
    const root = await makeTempDir()
    const mainConv = '11111111-1111-4111-8111-111111111111'
    const realSubConv = '22222222-2222-4222-8222-222222222222'
    const unrelatedSameStepConv = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const unrelatedLaterStepConv = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const brainDir = join(root, 'agy-sessions', 'acc1', 'brain')

    const writeConv = async (id: string, lines: string[]) => {
      const logDir = join(brainDir, id, '.system_generated', 'logs')
      await mkdir(logDir, { recursive: true })
      const p = join(logDir, 'transcript.jsonl')
      await writeFile(p, lines.join('\n'), 'utf8')
      return p
    }

    const mainLog = await writeConv(mainConv, [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-12-09T03:00:00Z', content: 'req_agy_strict' }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-09T03:00:02Z',
        model: 'gemini-2.5-pro',
        input_tokens: 1000,
        output_tokens: 200,
        tool_calls: [
          { id: 'call_read_1', name: 'read_file' },
          { id: 'call_sub_1', name: 'invoke_subagent' }
        ]
      }),
      // Result for read_file mentioning another conversationId -> MUST be ignored!
      JSON.stringify({
        step_index: 3,
        type: 'GENERIC',
        callId: 'call_read_1',
        created_at: '2026-12-09T03:00:03Z',
        content: `{"conversationId": "${unrelatedSameStepConv}"}`
      }),
      // Matching result for invoke_subagent callId -> MUST be attributed!
      JSON.stringify({
        step_index: 4,
        type: 'GENERIC',
        callId: 'call_sub_1',
        created_at: '2026-12-09T03:00:04Z',
        content: `{"conversationId": "${realSubConv}"}`
      }),
      // Subsequent PLANNER_RESPONSE with NO invoke_subagent -> resets state!
      JSON.stringify({
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-09T03:00:06Z',
        model: 'gemini-2.5-pro',
        input_tokens: 500,
        output_tokens: 100,
        tool_calls: [{ name: 'run_command' }]
      }),
      // Later unrelated tool output containing a conversationId -> MUST NOT leak!
      JSON.stringify({
        step_index: 6,
        type: 'GENERIC',
        created_at: '2026-12-09T03:00:07Z',
        content: `log output: conversationId=${unrelatedLaterStepConv}`
      })
    ])

    await writeConv(realSubConv, [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-09T03:00:05Z', model: 'gemini-2.5-flash', input_tokens: 400, output_tokens: 50 })
    ])
    await writeConv(unrelatedSameStepConv, [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-09T03:00:03Z', model: 'gemini-2.5-flash', input_tokens: 9999, output_tokens: 999 })
    ])
    await writeConv(unrelatedLaterStepConv, [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-09T03:00:07Z', model: 'gemini-2.5-flash', input_tokens: 8888, output_tokens: 888 })
    ])

    const parsed = await parseAntigravitySessionLog(mainLog, {
      anchorMarker: 'req_agy_strict',
      agySessionsDir: join(root, 'agy-sessions')
    })

    assert.equal(parsed.found, true)
    assert.equal(parsed.subagentNodes.length, 1)
    assert.equal(parsed.subagentNodes[0].sessionId, realSubConv)
    assert.equal(parsed.subagentNodes[0].byModel.get('gemini-2.5-flash')?.total, 450)
  })

  test('queries agent_session_records via journal_chat_state time window and PK lookup without full-table scan', async () => {
    const root = await makeTempDir()
    const appData = join(root, 'orca-appdata')
    const botsDir = join(root, 'orca-bots')
    const claudeDir = join(root, 'claude')
    const codexDir = join(root, 'codex')
    const agyDir = join(appData, 'agy-sessions')

    await mkdir(appData, { recursive: true })
    await mkdir(join(botsDir, 'bot-jcs'), { recursive: true })
    await writeFile(join(botsDir, 'bot-jcs', 'bot.json'), JSON.stringify({ id: 'bj', name: 'JcsBot', agent: 'claude' }), 'utf8')

    const claudeProj = join(claudeDir, 'projects', '-Users-demo--orca-bots-bot-jcs')
    await mkdir(claudeProj, { recursive: true })
    await writeFile(
      join(claudeProj, 'native-active.jsonl'),
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-09T07:00:00Z', message: { role: 'user', content: 'request_id: req_jcs_1 hello' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T07:00:05Z', message: { id: 'j1', model: 'claude-sonnet-4-5', usage: { input_tokens: 600, output_tokens: 150 } } })
      ].join('\n'),
      'utf8'
    )

    // Worker session is NOT in journal_chat_state (e.g. older/separate record), so downstream must resolve it via PK lookup!
    const workerCodexDir = join(codexDir, 'sessions', '2026', '12', '09')
    await mkdir(workerCodexDir, { recursive: true })
    await writeFile(
      join(workerCodexDir, 'rollout-pk-worker.jsonl'),
      [
        JSON.stringify({ type: 'turn_context', timestamp: '2026-12-09T07:00:06Z', payload: { model: 'gpt-5' } }),
        JSON.stringify({ type: 'event_msg', timestamp: '2026-12-09T07:00:08Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 250, output_tokens: 50 } } } })
      ].join('\n'),
      'utf8'
    )

    const baseMs = Date.parse('2026-12-09T07:00:00Z')
    const db = new DatabaseSync(join(appData, 'agent-session-domain.db'))
    db.exec(`
      CREATE TABLE agent_session_records (
        session_id TEXT PRIMARY KEY,
        record_json TEXT NOT NULL,
        adopted_native_id TEXT
      );
      CREATE TABLE journal_chat_state (
        session_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        last_activity_at INTEGER NOT NULL DEFAULT 0
      );
    `)
    const insRec = db.prepare('INSERT INTO agent_session_records (session_id, record_json, adopted_native_id) VALUES (?, ?, ?)')
    const insJcs = db.prepare('INSERT INTO journal_chat_state (session_id, workspace_id, last_activity_at) VALUES (?, ?, ?)')
    // Stale old session from 10 days ago
    insRec.run('sid-ancient', JSON.stringify({ provider: 'claude', accountHome: { path: claudeDir }, location: { executionHostId: 'local' }, createdAt: baseMs - 10 * 86_400_000, updatedAt: baseMs - 10 * 86_400_000 }), 'native-ancient')
    insJcs.run('sid-ancient', 'folder:old', baseMs - 10 * 86_400_000)
    // Active primary session
    insRec.run('sid-active', JSON.stringify({ provider: 'claude', accountHome: { path: claudeDir }, location: { executionHostId: 'local', workspaceId: 'folder:bot-jcs' }, createdAt: baseMs - 60_000, updatedAt: baseMs + 10_000 }), 'native-active')
    insJcs.run('sid-active', 'folder:bot-jcs', baseMs + 10_000)
    // Downstream worker session intentionally absent from journal_chat_state -> tests PK lookup by session_id!
    insRec.run('sid-pk-worker', JSON.stringify({ provider: 'codex', accountHome: { path: codexDir }, location: { executionHostId: 'local' }, createdAt: baseMs + 6_000, updatedAt: baseMs + 9_000 }), 'pk-worker')
    db.close()

    const odb = createOrchestrationDb(join(appData, 'orchestration.db'))
    odb.prepare('INSERT INTO dispatch_contexts (id, task_id, creator_orca_session_id, assignee_orca_session_id, host_scope, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'ctx_pk_1', 'task_pk_1', 'sid-active', 'sid-pk-worker', 'local', 'completed', '2026-12-09 07:00:06'
    )
    odb.close()

    const tracker = new UsageTracker({
      orcaAppDataDir: appData,
      orcaBotsDir: botsDir,
      claudeConfigDir: claudeDir,
      codexHomeDir: codexDir,
      agySessionsDir: agyDir,
      maxFallbackFiles: 0, // Guarantee SQLite path is used, not fallback!
      now: () => baseMs + 30_000
    })

    const res = await tracker.attributeRequest({
      requestId: 'req_jcs_1',
      targetBot: 'JcsBot',
      createdAt: baseMs,
      completedAt: baseMs + 10_000,
      status: 'posted'
    })
    assert.equal(res.primary.total, 750)
    assert.equal(res.downstream.total, 300)
    assert.equal(res.total.total, 1050)
  })
})
