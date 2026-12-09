import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, test } from 'orca/testing'
import { LocalCallbackServer } from './callback-server'

function runMcpLines(
  lines: Record<string, unknown>[],
  env: Record<string, string | undefined>
): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    const child = spawn('bun', [join(process.cwd(), 'scripts', 'mcp-bridge.ts')], {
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
      if (responses.length < lines.length) {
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
  test('authenticates callbacks, rejects bad tokens, and serves 4 feishu_bots_* tools over bun stdio MCP', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'feishu-bots-e2e-'))
    const runtimeFile = join(dir, 'runtime.json')
    const seenCalls: Array<{ kind: string; payload: unknown }> = []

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

      // End-to-end over real `bun scripts/mcp-bridge.ts`.
      const replies = await runMcpLines(
        [
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
          { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
          {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: {
              name: 'feishu_bots_report_progress',
              arguments: { request_id: 'req_42', text: 'Running tests', stage: 'Test' }
            }
          },
          {
            jsonrpc: '2.0',
            id: 4,
            method: 'tools/call',
            params: {
              name: 'feishu_bots_complete',
              arguments: { request_id: 'req_42', answer: 'All passed!' }
            }
          },
          {
            jsonrpc: '2.0',
            id: 5,
            method: 'tools/call',
            params: {
              name: 'feishu_bots_notify',
              arguments: { conversation_key: 'conv_abc', text: 'Nightly build ok' }
            }
          }
        ],
        { ORCA_FEISHU_BOTS_RUNTIME: runtimeFile }
      )

      const byId = new Map(replies.map((r) => [r.id, r]))
      const listRes = byId.get(2)!.result as { tools: Array<{ name: string }> }
      assert.deepEqual(
        listRes.tools.map((t) => t.name),
        ['feishu_bots_report_progress', 'feishu_bots_complete', 'feishu_bots_fail', 'feishu_bots_notify']
      )

      const call3 = byId.get(3)!.result as { isError: boolean; content: Array<{ text: string }> }
      assert.equal(call3.isError, false)
      assert.equal(JSON.parse(call3.content[0].text).ok, true)

      const call4 = byId.get(4)!.result as { isError: boolean; content: Array<{ text: string }> }
      assert.equal(call4.isError, false)
      assert.equal(JSON.parse(call4.content[0].text).ok, true)

      const call5 = byId.get(5)!.result as { isError: boolean; content: Array<{ text: string }> }
      assert.equal(call5.isError, false)
      assert.equal(JSON.parse(call5.content[0].text).notify_id, 'ntf_e2e')

      assert.equal(seenCalls.length, 3)
      const kinds = new Set(seenCalls.map((c) => c.kind))
      assert.ok(kinds.has('progress'))
      assert.ok(kinds.has('complete'))
      assert.ok(kinds.has('notify'))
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
