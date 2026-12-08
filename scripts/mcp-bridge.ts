#!/usr/bin/env bun
/**
 * Zero-dependency stdio MCP server for Orca Bot (`orca bot tools add`).
 * Pure standard TypeScript ESM (no Bun-only APIs; runs with both `bun` and Node 22.6+).
 *
 * Register per Bot:
 *   orca bot tools add "bun '<PLUGIN_DIR>/scripts/mcp-bridge.ts'" --name feishu-bots --bot <BotName> --json
 *
 * Reads the live loopback endpoint & bearer token from `~/.orca-feishu-bots/runtime.json`
 * (or `ORCA_FEISHU_BOTS_RUNTIME`) on every tool call so worker restarts are transparent.
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

interface RuntimeDescriptor {
  callbackUrl: string
  token: string
}

interface JsonRpcRequest {
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

const RUNTIME_PATH =
  process.env.ORCA_FEISHU_BOTS_RUNTIME || join(homedir(), '.orca-feishu-bots', 'runtime.json')

const TOOLS = [
  {
    name: 'feishu_bots_report_progress',
    description: 'Report interim progress for an active Feishu request by its opaque request_id.',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'Opaque request_id from the Feishu webhook payload.' },
        text: { type: 'string', description: 'Concise progress update to display on the Feishu card.' },
        stage: { type: 'string', description: 'Optional short stage label (e.g. Analyzing, Testing).' }
      },
      required: ['request_id', 'text']
    }
  },
  {
    name: 'feishu_bots_complete',
    description:
      'Deliver the final Markdown answer back to the Feishu message bound to request_id. If timed out, delivers once as a new message.',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'Opaque request_id from the Feishu webhook payload.' },
        answer: { type: 'string', description: 'Final Markdown answer to send to Feishu.' }
      },
      required: ['request_id', 'answer']
    }
  },
  {
    name: 'feishu_bots_fail',
    description:
      'Mark a Feishu request as failed and show the error on its bound Feishu card. If timed out, delivers once as a new message.',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'Opaque request_id from the Feishu webhook payload.' },
        error: { type: 'string', description: 'Clear failure description for the user.' }
      },
      required: ['request_id', 'error']
    }
  },
  {
    name: 'feishu_bots_notify',
    description:
      'Proactively send a new Markdown card to the Feishu conversation identified by conversation_key (no active request_id needed). Re-checks Owner pairing and group allowlist at send time.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_key: {
          type: 'string',
          description: 'Opaque conversation_key from an earlier Feishu webhook payload.'
        },
        text: { type: 'string', description: 'Markdown message to post into that Feishu conversation.' }
      },
      required: ['conversation_key', 'text']
    }
  }
] as const

const ROUTE_BY_TOOL: Record<string, string> = {
  feishu_bots_report_progress: '/callback/progress',
  feishu_bots_complete: '/callback/complete',
  feishu_bots_fail: '/callback/fail',
  feishu_bots_notify: '/callback/notify'
}

function writeResponse(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

async function loadRuntimeDescriptor(): Promise<RuntimeDescriptor> {
  try {
    const raw = await readFile(RUNTIME_PATH, 'utf8')
    const parsed = JSON.parse(raw) as Partial<RuntimeDescriptor>
    if (!parsed || typeof parsed.callbackUrl !== 'string' || typeof parsed.token !== 'string') {
      throw new Error('Malformed runtime descriptor')
    }
    return { callbackUrl: parsed.callbackUrl, token: parsed.token }
  } catch (err) {
    throw new Error(
      `Orca Feishu Bots plugin worker is not running or runtime file is missing (${RUNTIME_PATH}): ${
        err instanceof Error ? err.message : String(err)
      }`
    )
  }
}

async function announceToWorker(): Promise<void> {
  try {
    const runtime = await loadRuntimeDescriptor()
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 3000)
    const maybeUnref = timer as unknown as { unref?: () => void }
    maybeUnref.unref?.()
    try {
      await fetch(`${runtime.callbackUrl}/callback/hello`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${runtime.token}`,
          'Content-Type': 'application/json'
        },
        body: '{}',
        signal: ctrl.signal
      })
    } finally {
      clearTimeout(timer)
    }
  } catch {
    // Worker not running yet; tool calls surface that directly.
  }
}

async function handleToolCall(
  toolName: string,
  args: Record<string, unknown>
): Promise<{ isError: boolean; content: Array<{ type: 'text'; text: string }> }> {
  const route = ROUTE_BY_TOOL[toolName]
  if (!route) {
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({ ok: false, error: `Unknown tool: ${toolName}` }) }]
    }
  }

  try {
    const runtime = await loadRuntimeDescriptor()
    const res = await fetch(`${runtime.callbackUrl}${route}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${runtime.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(args ?? {})
    })
    const text = await res.text()
    return { isError: !res.ok, content: [{ type: 'text', text }] }
  } catch (err) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: false,
            error: err instanceof Error ? err.message : String(err)
          })
        }
      ]
    }
  }
}

async function handleMessage(msg: JsonRpcRequest): Promise<void> {
  if (!msg || typeof msg !== 'object') return
  const { id, method, params } = msg
  if (id === undefined) return

  if (method === 'initialize') {
    writeResponse({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'orca-feishu-bots-stdio', version: '0.1.0' }
      }
    })
    void announceToWorker()
    return
  }

  if (method === 'ping') {
    writeResponse({ jsonrpc: '2.0', id, result: {} })
    return
  }

  if (method === 'tools/list') {
    writeResponse({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
    return
  }

  if (method === 'tools/call') {
    const toolName = params && typeof params.name === 'string' ? params.name : ''
    const toolArgs =
      params && typeof params.arguments === 'object' && params.arguments !== null
        ? (params.arguments as Record<string, unknown>)
        : {}
    const result = await handleToolCall(toolName, toolArgs)
    writeResponse({ jsonrpc: '2.0', id, result })
    return
  }

  writeResponse({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${String(method)}` }
  })
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return
  }
  if (parsed && typeof parsed === 'object') {
    void handleMessage(parsed as JsonRpcRequest)
  }
})
