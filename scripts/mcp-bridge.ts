#!/usr/bin/env bun
/**
 * Zero-dependency stdio <-> HTTP `/mcp` JSON-RPC proxy for Orca Bot (`orca bot tools add`).
 * Caches `~/.orca-feishu-bots/runtime.json` in memory; reloads only on connection error or HTTP 401.
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

interface RuntimeDescriptor {
  callbackUrl: string
  token: string
}

const RUNTIME_PATH = process.env.ORCA_FEISHU_BOTS_RUNTIME || join(homedir(), '.orca-feishu-bots', 'runtime.json')
// Set by Orca for the session that launched this process. Never taken from tool arguments.
const CALLER_SESSION = /^[\w-]{1,128}$/.exec(process.env.ORCA_AGENT_SESSION_ID ?? '')?.[0]
const REQUEST_TIMEOUT_MS = 30_000
const ATTACHMENT_BRIDGE_TIMEOUT_MS = 130_000
let cachedRuntime: RuntimeDescriptor | null = null

const send = (msg: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify(msg)}\n`)
}

async function loadRuntime(force = false): Promise<RuntimeDescriptor> {
  if (cachedRuntime && !force) return cachedRuntime
  try {
    const parsed = JSON.parse(await readFile(RUNTIME_PATH, 'utf8')) as Partial<RuntimeDescriptor>
    if (!parsed || typeof parsed.callbackUrl !== 'string' || typeof parsed.token !== 'string') {
      throw new Error('Malformed runtime descriptor')
    }
    cachedRuntime = { callbackUrl: parsed.callbackUrl, token: parsed.token }
    return cachedRuntime
  } catch (err) {
    cachedRuntime = null
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(`Orca Feishu Bots plugin worker is not running or runtime file is missing (${RUNTIME_PATH}): ${detail}`)
  }
}

async function forwardToWorker(msg: Record<string, unknown>): Promise<Record<string, unknown>> {
  const params = msg.params as { name?: string; arguments?: { op?: string } } | undefined
  const timeoutMs = msg.method === 'tools/call' && params?.name === 'feishu' && params.arguments?.op === 'att' ? ATTACHMENT_BRIDGE_TIMEOUT_MS : REQUEST_TIMEOUT_MS
  for (let attempt = 0; attempt < 2; attempt++) {
    const rt = await loadRuntime(attempt > 0)
    let res: Response
    try {
      res = await fetch(`${rt.callbackUrl}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rt.token}`, 'Content-Type': 'application/json',
          ...(CALLER_SESSION ? { 'X-Orca-Agent-Session-Id': CALLER_SESSION } : {}) },
        body: JSON.stringify(msg),
        signal: AbortSignal.timeout(timeoutMs)
      })
    } catch (err) {
      cachedRuntime = null
      const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
      if (params?.name === 'feishu' && params.arguments?.op === 'send') {
        const reason = isTimeout ? '桥接请求超时' : '桥接连接失败，地址可能已失效'
        throw new Error(reason + '，消息可能已送达。请先核对，重试时使用同一请求编号，不要换编号。')
      }
      if (isTimeout || attempt === 1) throw err
      continue
    }
    if (res.status === 401 && attempt === 0) {
      cachedRuntime = null
      continue
    }
    if (!res.ok) throw new Error(`Worker /mcp returned HTTP ${res.status}`)
    return (await res.json()) as Record<string, unknown>
  }
  throw new Error('Failed to reach Orca Feishu Bots worker')
}

async function handleMessage(msg: Record<string, unknown>): Promise<void> {
  if (msg.id === undefined) return
  try {
    send(await forwardToWorker(msg))
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (msg.method === 'tools/call') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }) }] }
      })
      return
    }
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message } })
  }
}

createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      void handleMessage(parsed as Record<string, unknown>)
    }
  } catch {
    // Ignore malformed stdin lines.
  }
})
