import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, describe, test } from 'orca/testing'
import { COMPACT_MCP_TOOLS, LEGACY_MCP_TOOLS, OUTBOUND_MCP_TOOLS, getMcpTools, LocalCallbackServer } from './callback-server'
import { syncStableMcpBridge } from '../core/setup-guide'

describe('Outbound compact MCP compatibility', () => {
  test('routes att through MCP and HTTP, validates ids and preserves download errors', async () => {
    const requests: string[] = []
    const attachments = [{ path: '/tmp/fixture.opus', name: 'fixture.opus', size: 42, type: 'audio' as const }]
    const server = new LocalCallbackServer({
      port: 0, runtimeFilePath: null, legacyTools: false,
      handlers: {
        onProgress: async () => ({ ok: true }), onComplete: async () => ({ ok: true }),
        onFail: async () => ({ ok: true }), onNotify: async () => ({ ok: true }),
        onAttachments: async ({ requestId }) => {
          requests.push(requestId)
          return requestId === 'req_allowed' ? { ok: true, attachments } : { ok: false, error: '附件请求授权已失效' }
        }
      }
    })
    try {
      const started = await server.start()
      const headers = { Authorization: `Bearer ${started.token}`, 'Content-Type': 'application/json' }
      const call = async (args: Record<string, unknown>) => {
        const response = await fetch(`${started.callbackUrl}/mcp`, {
          method: 'POST', headers,
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'feishu', arguments: args } })
        })
        return (await response.json() as { result: { isError?: boolean; content: Array<{ text: string }> } }).result
      }
      assert.equal((await call({ op: 'att' })).isError, true)
      assert.equal((await call({ op: 'att', id: 5 })).isError, true)
      assert.equal(requests.length, 0)
      assert.deepEqual(JSON.parse((await call({ op: 'att', id: 'req_allowed' })).content[0].text), { ok: true, attachments })
      assert.equal((await call({ op: 'att', id: 'req_revoked' })).isError, true)
      const response = await fetch(`${started.callbackUrl}/callback/attachments`, {
        method: 'POST', headers, body: JSON.stringify({ request_id: 'req_allowed' })
      })
      assert.deepEqual(await response.json(), { ok: true, attachments })
      assert.deepEqual(requests, ['req_allowed', 'req_revoked', 'req_allowed'])
    } finally { await server.stop() }
  })

  test('default-off lists the exact upstream tools, toggles dynamically and validates msg parameters', async () => {
    assert.ok(JSON.stringify(OUTBOUND_MCP_TOOLS).length <= 500)
    let enabled = false
    const messages: unknown[] = []
    const completions: Array<{ type?: 'text' }> = []
    const server = new LocalCallbackServer({
      port: 0, runtimeFilePath: null, legacyTools: false,
      outboundMessagesEnabled: () => enabled,
      handlers: {
        onProgress: async () => ({ ok: true }),
        onComplete: async (input) => { completions.push(input); return { ok: true } },
        onFail: async () => ({ ok: true }),
        onNotify: async () => ({ ok: true }),
        onMessage: async (input) => { messages.push(input); return { ok: true, message_id: 'om_sent' } }
      }
    })
    try {
      const started = await server.start()
      const rpc = async (method: string, params?: Record<string, unknown>) => {
        const response = await fetch(`${started.callbackUrl}/mcp`, {
          method: 'POST', headers: { Authorization: `Bearer ${started.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
        })
        return (await response.json() as { result: { tools?: unknown; isError?: boolean; content?: Array<{ text: string }> } }).result
      }
      const call = (args: Record<string, unknown>) => rpc('tools/call', { name: 'feishu', arguments: args })
      assert.deepEqual((await rpc('tools/list')).tools, COMPACT_MCP_TOOLS)
      assert.equal((await call({ op: 'msg', id: 'req', t: 'text' })).isError, true)
      await call({ op: 'done', id: 'req', t: 'answer', ty: 'text' })
      assert.equal(completions[0].type, undefined)
      enabled = true
      assert.deepEqual((await rpc('tools/list')).tools, OUTBOUND_MCP_TOOLS)
      assert.deepEqual(getMcpTools(true, true), LEGACY_MCP_TOOLS)
      const sent = await call({ op: 'msg', ck: 'conv', t: '**md**' })
      assert.equal(JSON.parse(sent.content![0].text).message_id, 'om_sent')
      assert.deepEqual(messages[0], { requestId: undefined, conversationKey: 'conv', type: 'md', text: '**md**', file: undefined })
      for (const args of [{}, { id: 'r', ck: 'c', t: 'x' }, { id: 'r', ty: 'unknown', t: 'x' }, { id: 'r', ty: 'text', t: '' }, { id: 'r', ty: 'file' }, { id: 5, t: 'x' }]) {
        assert.equal((await call({ op: 'msg', ...args })).isError, true)
      }
      assert.equal(messages.length, 1)
      await call({ op: 'done', id: 'req', t: 'answer', ty: 'text' })
      assert.equal(completions[1].type, 'text')
      enabled = false
      assert.deepEqual((await rpc('tools/list')).tools, COMPACT_MCP_TOOLS)
      assert.equal((await call({ op: 'msg', ck: 'conv', t: 'blocked' })).isError, true)
      assert.equal(messages.length, 1)
    } finally { await server.stop() }
  })
})

function runMcpLines(
  lines: Record<string, unknown>[],
  env: Record<string, string | undefined>,
  preload?: string,
  scriptPath = join(process.cwd(), 'scripts', 'mcp-bridge.ts')
): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    const child = spawn('bun', [...(preload ? ['--preload', preload] : []), scriptPath], {
      cwd: dirname(scriptPath),
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe']
    })
    const responses: Array<Record<string, unknown>> = []
    let stdoutBuf = ''
    let stderrBuf = ''

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk
      const parts = stdoutBuf.split('\n')
      stdoutBuf = parts.pop() ?? ''
      for (const line of parts) {
        const trimmed = line.trim()
        if (!trimmed) continue
        responses.push(JSON.parse(trimmed) as Record<string, unknown>)
        if (responses.length >= lines.length) {
          child.stdin.end()
        }
      }
    })
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk
    })
    child.on('error', reject)
    child.on('exit', (code) => {
      if (code !== 0 || responses.length < lines.length) {
        reject(new Error(`mcp-bridge exited (${code}) before answering all requests. stderr: ${stderrBuf}`))
        return
      }
      resolve(responses)
    })

    for (const msg of lines) {
      child.stdin.write(`${JSON.stringify(msg)}\n`)
    }
  })
}

describe('LocalCallbackServer + scripts/mcp-bridge.ts end-to-end', () => {
  test('starts the standalone stable bridge copy outside the repository with attachments disabled', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'feishu-standalone-bridge-'))
    const server = new LocalCallbackServer({
      port: 0, runtimeFilePath: join(dir, 'runtime.json'),
      handlers: {
        onProgress: async () => ({ ok: true }), onComplete: async () => ({ ok: true }),
        onFail: async () => ({ ok: true }), onNotify: async () => ({ ok: true })
      }
    })
    try {
      const scriptPath = await syncStableMcpBridge(join(process.cwd(), 'scripts', 'mcp-bridge.ts'), join(dir, '.orca-feishu-bots', 'mcp-bridge.ts'))
      await server.start()
      const replies = await runMcpLines([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }], { ORCA_FEISHU_BOTS_RUNTIME: join(dir, 'runtime.json') }, undefined, scriptPath)
      assert.deepEqual((replies[0].result as { tools: unknown }).tools, COMPACT_MCP_TOOLS)
    } finally { await server.stop(); await rm(dir, { recursive: true, force: true }) }
  })

  test('takes the caller session from the process environment header only, never from arguments or the body', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'feishu-caller-'))
    const seen: Array<string | null> = []
    const record = async (input: { session: string | null }) => { seen.push(input.session); return { ok: false, code: 'not_found' as const } }
    const unused = async () => ({ ok: true })
    const server = new LocalCallbackServer({ port: 0, runtimeFilePath: join(dir, 'runtime.json'), handlers: {
      onProgress: unused, onComplete: unused, onFail: unused, onNotify: unused, onContext: record, onAttachments: record } })
    try {
      const started = await server.start()
      const forged = { id: 'req_x', session: 'forged', bot: 'forged', caller: 'forged', 'x-orca-agent-session-id': 'forged' }
      const lines = ['att', 'ctx'].map((op, id) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'feishu', arguments: { op, ...forged } } }))
      const runtime = { ORCA_FEISHU_BOTS_RUNTIME: join(dir, 'runtime.json') }
      await runMcpLines(lines, { ...runtime, ORCA_AGENT_SESSION_ID: 'session-1' })
      await runMcpLines(lines, { ...runtime, ORCA_AGENT_SESSION_ID: 'bad\nvalue' })
      await runMcpLines(lines, { ...runtime, ORCA_AGENT_SESSION_ID: undefined })
      const statuses: number[] = []
      for (const path of ['attachments', 'context']) {
        for (const extra of [{}, { 'X-Orca-Agent-Session-Id': 'session-2' }] as Record<string, string>[]) {
          statuses.push((await fetch(`${started.callbackUrl}/callback/${path}`, { method: 'POST', body: JSON.stringify(forged),
            headers: { Authorization: `Bearer ${started.token}`, 'Content-Type': 'application/json', ...extra } })).status)
        }
      }
      assert.deepEqual(seen, ['session-1', 'session-1', null, null, null, null, null, 'session-2', null, 'session-2'])
      assert.deepEqual(statuses, [404, 404, 404, 404])
    } finally { await server.stop(); await rm(dir, { recursive: true, force: true }) }
  })

  test('waits beyond the normal bridge deadline for att and preserves per-file results', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'feishu-slow-attachment-'))
    const preload = join(dir, 'timeout-scale.ts')
    await writeFile(preload, 'const originalTimeout = AbortSignal.timeout.bind(AbortSignal); AbortSignal.timeout = (ms) => originalTimeout(ms / 100);')
    const attachments = [{ path: '/tmp/synthetic.pdf', name: 'synthetic.pdf', size: 4, type: 'file' as const }]
    const failed = [{ name: 'large.pdf', type: 'file' as const, code: 'too_large' as const, reason: '附件超过 100MB 上限' }]
    const server = new LocalCallbackServer({
      port: 0, runtimeFilePath: join(dir, 'runtime.json'),
      handlers: {
        onProgress: async () => ({ ok: true }), onComplete: async () => ({ ok: true }),
        onFail: async () => ({ ok: true }), onNotify: async () => ({ ok: true }),
        onAttachments: async () => { await new Promise((resolve) => setTimeout(resolve, 400)); return { ok: true, attachments, failed } }
      }
    })
    try {
      await server.start()
      const replies = await runMcpLines([
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'feishu', arguments: { op: 'att', id: 'req_slow' } } }
      ], { ORCA_FEISHU_BOTS_RUNTIME: join(dir, 'runtime.json') }, preload)
      const result = replies[0].result as { isError?: boolean; content: Array<{ text: string }> }
      assert.ok(!result.isError)
      assert.deepEqual(JSON.parse(result.content[0].text), { ok: true, attachments, failed })
    } finally { await server.stop(); await rm(dir, { recursive: true, force: true }) }
  })

  test('enforces compact single-tool feishu schema (<= 360 chars), serves compact + legacy 4 tools, /callback/context, and ORCA_FEISHU_LEGACY_TOOLS=1 fallback', async () => {
    const compactChars = JSON.stringify(COMPACT_MCP_TOOLS).length
    const legacyChars = JSON.stringify(LEGACY_MCP_TOOLS).length
    assert.ok(compactChars <= 360, `Expected compact MCP schema <= 360 chars, got ${compactChars}`)
    assert.ok(compactChars / legacyChars < 0.2, `Expected >80% schema reduction (${compactChars} vs ${legacyChars})`)

    const dir = await mkdtemp(join(tmpdir(), 'feishu-bots-e2e-'))
    const runtimeFile = join(dir, 'runtime.json')
    const seenCalls: Array<{ kind: string; payload: unknown }> = []
    const lazyStore = new Map<string, string>([['req_lazy_1', '<<<REFERENCE_CONTEXT\nUser 1: Full thread\nREFERENCE_CONTEXT>>>']])

    const server = new LocalCallbackServer({
      port: 0,
      runtimeFilePath: runtimeFile,
      handlers: {
        onProgress: async (input) => {
          seenCalls.push({ kind: 'progress', payload: input })
          return { ok: true }
        },
        onComplete: async (input) => {
          seenCalls.push({ kind: 'complete', payload: input })
          return { ok: true }
        },
        onFail: async (input) => {
          seenCalls.push({ kind: 'fail', payload: input })
          return { ok: true }
        },
        onNotify: async (input) => {
          seenCalls.push({ kind: 'notify', payload: input })
          return { ok: true, delivery: 'new_message', notify_id: 'ntf_e2e' }
        },
        onContext: async (input) => {
          seenCalls.push({ kind: 'context', payload: input })
          const ctx = lazyStore.get(input.requestId)
          if (!ctx) return { ok: false, code: 'not_found', error: 'context_not_found' }
          return { ok: true, request_id: input.requestId, context: ctx }
        }
      }
    })

    try {
      const started = await server.start()

      // Unauthorized request -> 401.
      const unauth = await fetch(`${started.callbackUrl}/callback/complete`, {
        method: 'POST',
        headers: { Authorization: 'Bearer wrong', 'Content-Type': 'application/json' },
        body: JSON.stringify({ request_id: 'req_1', answer: 'hi' })
      })
      assert.equal(unauth.status, 401)

      // Oversized payload (> 1 MiB) -> clean HTTP 413 with Connection: close (no abrupt socket reset).
      const oversized = await fetch(`${started.callbackUrl}/callback/complete`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${started.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ request_id: 'req_big', answer: 'a'.repeat(1024 * 1024 + 4096) })
      })
      assert.equal(oversized.status, 413)
      assert.equal(oversized.headers.get('connection')?.toLowerCase(), 'close')
      const oversizedJson = (await oversized.json()) as { ok: boolean; error: string }
      assert.deepEqual(oversizedJson, { ok: false, error: 'payload_too_large' })

      // Direct HTTP /callback/context -> 200 when present, 404 context_not_found when absent.
      const ctxOk = await fetch(`${started.callbackUrl}/callback/context`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${started.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ request_id: 'req_lazy_1' })
      })
      assert.equal(ctxOk.status, 200)
      const ctxOkJson = (await ctxOk.json()) as { ok: boolean; context: string }
      assert.equal(ctxOkJson.ok, true)
      assert.ok(ctxOkJson.context.includes('Full thread'))

      const ctxMiss = await fetch(`${started.callbackUrl}/callback/context`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${started.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ request_id: 'req_missing' })
      })
      assert.equal(ctxMiss.status, 404)
      const ctxMissJson = (await ctxMiss.json()) as { ok: boolean; error: string }
      assert.equal(ctxMissJson.ok, false)
      assert.equal(ctxMissJson.error, 'context_not_found')

      // End-to-end over real `bun scripts/mcp-bridge.ts`: default lists ONLY compact `feishu`,
      // while tools/call supports BOTH `feishu(op=...)` and all 4 legacy `feishu_bots_*` tool names!
      const replies = await runMcpLines(
        [
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
          { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
          { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'feishu', arguments: { op: 'prog', id: 'req_42', t: 'Running tests', st: 'Test' } } },
          { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'feishu', arguments: { op: 'ctx', id: 'req_lazy_1' } } },
          { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'feishu', arguments: { op: 'ctx', id: 'req_nope' } } },
          { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'feishu', arguments: { op: 'done', id: 'req_42', t: 'All passed!', to: 'Reviewer', msg: 'Please review' } } },
          { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'feishu', arguments: { op: 'fail', id: 'req_43', t: 'Boom' } } },
          { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'feishu', arguments: { op: 'notify', ck: 'conv_abc', t: 'Nightly build ok' } } },
          // 100% backwards-compatible legacy 4 tool names & legacy field names:
          { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'feishu_bots_report_progress', arguments: { request_id: 'req_old', text: 'Legacy prog', stage: 'Build' } } },
          { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'feishu_bots_complete', arguments: { request_id: 'req_old', answer: 'Legacy done', relay_to: 'Architect', relay_prompt: 'Check arch' } } },
          { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'feishu_bots_fail', arguments: { request_id: 'req_old2', error: 'Legacy fail' } } },
          { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'feishu_bots_notify', arguments: { conversation_key: 'conv_old', text: 'Legacy notify' } } },
          // Non-string fanout `to` is forwarded to handler so RequestEngine can reject fanout gracefully without dropping answer:
          { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'feishu', arguments: { op: 'done', id: 'req_fan', t: 'Done', to: ['Reviewer', 'Architect'] } } }
        ],
        { ORCA_FEISHU_BOTS_RUNTIME: runtimeFile }
      )

      const byId = new Map(replies.map((r) => [r.id, r]))
      const listRes = byId.get(2)!.result as { tools: Array<{ name: string }> }
      assert.deepEqual(listRes.tools.map((t) => t.name), ['feishu'])

      const parseCall = (id: number) => {
        const res = byId.get(id)!.result as { isError: boolean; content: Array<{ text: string }> }
        return { isError: res.isError, body: JSON.parse(res.content[0].text) as Record<string, unknown> }
      }
      assert.equal(parseCall(3).isError, false)
      assert.equal(parseCall(4).body.ok, true)
      assert.ok(String(parseCall(4).body.context).includes('Full thread'))
      assert.equal(parseCall(5).isError, true)
      assert.equal(parseCall(5).body.error, 'context_not_found')
      assert.equal(parseCall(6).body.ok, true)
      assert.equal(parseCall(7).body.ok, true)
      assert.equal(parseCall(8).body.notify_id, 'ntf_e2e')
      for (const id of [9, 10, 11, 12, 13]) {
        assert.equal(parseCall(id).isError, false)
        assert.equal(parseCall(id).body.ok, true)
      }
      const completeByReq = new Map(
        seenCalls
          .filter((c) => c.kind === 'complete')
          .map((c) => c.payload as Record<string, unknown>)
          .map((p) => [String(p.requestId), p])
      )
      assert.deepEqual(completeByReq.get('req_42'), { requestId: 'req_42', answer: 'All passed!', relayTo: 'Reviewer', relayPrompt: 'Please review' })
      assert.deepEqual(completeByReq.get('req_old'), { requestId: 'req_old', answer: 'Legacy done', relayTo: 'Architect', relayPrompt: 'Check arch' })
      assert.deepEqual(completeByReq.get('req_fan'), { requestId: 'req_fan', answer: 'Done', relayTo: ['Reviewer', 'Architect'] })

      // ORCA_FEISHU_LEGACY_TOOLS=1 fallback lists all 4 legacy tool names in tools/list.
      const prevEnv = process.env.ORCA_FEISHU_LEGACY_TOOLS
      process.env.ORCA_FEISHU_LEGACY_TOOLS = '1'
      try {
        const legacyListRes = await fetch(`${started.callbackUrl}/mcp`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${started.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} })
        })
        const legacyListJson = (await legacyListRes.json()) as { result: { tools: Array<{ name: string }> } }
        assert.deepEqual(
          legacyListJson.result.tools.map((t) => t.name),
          ['feishu_bots_report_progress', 'feishu_bots_complete', 'feishu_bots_fail', 'feishu_bots_notify']
        )
      } finally {
        if (prevEnv === undefined) delete process.env.ORCA_FEISHU_LEGACY_TOOLS
        else process.env.ORCA_FEISHU_LEGACY_TOOLS = prevEnv
      }
    } finally {
      await server.stop()
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('does not retry non-401 HTTP 500 responses from worker /mcp', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'feishu-bots-500-'))
    const runtimeFile = join(dir, 'runtime.json')
    let hits = 0
    const server = createServer((_req, res) => {
      hits++
      res.statusCode = 500
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ ok: false, error: 'boom' }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address()
    assert.ok(addr && typeof addr !== 'string')
    await writeFile(
      runtimeFile,
      JSON.stringify({ callbackUrl: `http://127.0.0.1:${addr.port}`, token: 'tok_500' }),
      { encoding: 'utf8' }
    )
    try {
      const replies = await runMcpLines(
        [
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'feishu_bots_complete', arguments: { request_id: 'req_1', answer: 'done' } }
          }
        ],
        { ORCA_FEISHU_BOTS_RUNTIME: runtimeFile }
      )
      const res = replies[0].result as { isError: boolean; content: Array<{ text: string }> }
      assert.equal(res.isError, true)
      assert.match(res.content[0].text, /HTTP 500/)
      assert.equal(hits, 1)
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
      await rm(dir, { recursive: true, force: true })
    }
  })
})
