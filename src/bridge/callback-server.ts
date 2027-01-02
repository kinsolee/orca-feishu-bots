// Authenticated loopback-only (`127.0.0.1`) callback & Streamable HTTP MCP server.
// Writes a mode-0600 runtime descriptor (`~/.orca-feishu-bots/runtime.json`) for `scripts/mcp-bridge.ts`.
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CALLER_SESSION_HEADER } from '../core/caller-identity'
import { errText, isPlainObject } from '../core/utils'
import type { OutboundMessageInput } from '../core/outbound-message'
import type { DownloadedAttachment, FailedAttachment } from '../feishu/attachments'

export interface RelayCallbackResult {
  ok: boolean
  code?: string
  message?: string
  request_id?: string
  root_request_id?: string
  target_bot?: string
  bot_name?: string
  relay_depth?: number
  max_rounds?: number
  relay_chain?: string[]
}

export interface CallbackOutcome {
  ok: boolean
  code?: 'not_found' | 'already_settled' | 'invalid_params' | 'forbidden' | 'unavailable' | 'delivery_failed'
  error?: string
  message?: string
  delivery?: 'new_message'
  notify_id?: string
  request_id?: string
  context?: string
  attachments?: DownloadedAttachment[]
  failed?: FailedAttachment[]
  groups?: { group: string; name: string }[]
  next?: number
  messages?: import('../core/active-messaging').RecentMessage[]
  message_id?: string
  relay?: RelayCallbackResult
}

export interface CallbackHandlers {
  onDecision?(id: string, ticket: string, data: string): Promise<CallbackOutcome>
  onProgress(input: { requestId: string; text: string; stage?: string }): Promise<CallbackOutcome>
  onComplete(input: { requestId: string; answer: string; type?: 'text'; relayTo?: unknown; relayPrompt?: string }): Promise<CallbackOutcome>
  onFail(input: { requestId: string; error: string }): Promise<CallbackOutcome>
  onNotify(input: { conversationKey: string; text: string }): Promise<CallbackOutcome>
  /** `session` comes from the request header only, never from the body or tool arguments. */
  onContext?(input: { requestId: string; session: string | null }): Promise<CallbackOutcome>
  onAttachments?(input: { requestId: string; session: string | null }): Promise<CallbackOutcome>
  onActive?(input: Record<string, unknown>): Promise<CallbackOutcome>
  onMessage?(input: OutboundMessageInput): Promise<CallbackOutcome>
}

export interface CallbackServerOptions {
  port?: number
  token?: string
  runtimeFilePath?: string | null
  legacyTools?: boolean
  activeEnabled?: () => boolean
  outboundMessagesEnabled?: () => boolean
  handlers: CallbackHandlers
  log?: (msg: string) => void
  onActivity?: () => void
}

export interface CallbackRuntimeDescriptor { callbackUrl: string; token: string; pid: number; updatedAt: number }

type CallbackKind = 'decision' | 'active' | 'progress' | 'complete' | 'fail' | 'notify' | 'context' | 'message' | 'attachments'
const MAX_BODY_BYTES = 1024 * 1024
const STATUS_BY_CODE: Record<NonNullable<CallbackOutcome['code']>, number> = {
  not_found: 404, already_settled: 409, forbidden: 403, unavailable: 503, delivery_failed: 502, invalid_params: 400
}
const PATH_TO_KIND: Record<string, CallbackKind> = {
  '/callback/progress': 'progress',
  '/callback/complete': 'complete',
  '/callback/fail': 'fail',
  '/callback/notify': 'notify',
  '/callback/context': 'context',
  '/callback/attachments': 'attachments'
}
const TOOL_TO_KIND: Record<string, CallbackKind> = {
  feishu_bots_report_progress: 'progress',
  feishu_bots_complete: 'complete',
  feishu_bots_fail: 'fail',
  feishu_bots_notify: 'notify'
}
const OP_TO_KIND: Record<string, CallbackKind> = {
  prog: 'progress',
  bind: 'decision',
  done: 'complete',
  fail: 'fail',
  notify: 'notify',
  ctx: 'context',
  att: 'attachments'
}

export const COMPACT_MCP_TOOLS = [
  {
    name: 'feishu',
    description: 'done/fail/prog/ctx/att(id)|notify(ck,t)',
    inputSchema: {
      type: 'object' as const,
      properties: {
        op: { type: 'string' as const, enum: ['done', 'fail', 'prog', 'notify', 'ctx', 'att', 'bind'] as const },
        id: { type: 'string' as const },
        ck: { type: 'string' as const },
        t: { type: 'string' as const },
        st: { type: 'string' as const },
        to: { type: 'string' as const },
        msg: { type: 'string' as const }
      },
      required: ['op'] as const
    }
  }
] as const

export const OUTBOUND_MCP_TOOLS = [{
  ...COMPACT_MCP_TOOLS[0],
  description: 'done/fail/prog/ctx/att(id)|notify(ck,t)|msg(id|ck,ty=text|md|file,t?,f?);done ty=text',
  inputSchema: {
    ...COMPACT_MCP_TOOLS[0].inputSchema,
    properties: {
      ...COMPACT_MCP_TOOLS[0].inputSchema.properties,
      op: { type: 'string', enum: ['done', 'fail', 'prog', 'notify', 'ctx', 'att', 'bind', 'msg'] },
      ty: { type: 'string', enum: ['text', 'md', 'file'] },
      f: { type: 'string' }
    }
  }
}]

const LEGACY_TOOL_SPECS = [
  ['feishu_bots_report_progress', 'Report an interim progress update to the Feishu card bound to `request_id`.', {
    request_id: 'Opaque request_id from the Feishu webhook payload.',
    text: 'Concise progress update shown on the Feishu card.',
    stage: 'Optional short stage label (e.g. Analyzing, Testing).'
  }, ['request_id', 'text']],
  ['feishu_bots_complete', 'Deliver the final Markdown answer to the Feishu message bound to `request_id`. Optionally hand off a group follow-up to one peer bot via `relay_to`/`relay_prompt`.', {
    request_id: 'Opaque request_id from the Feishu webhook payload.',
    answer: 'Final Markdown answer to post back to Feishu.',
    relay_to: 'Optional single peer bot name for controlled group relay (ignored if omitted).',
    relay_prompt: 'Optional handoff task/instruction for the target peer bot.'
  }, ['request_id', 'answer']],
  ['feishu_bots_fail', 'Mark a Feishu request as failed and show the error on its bound Feishu card. If timed out, delivers once as a new message.', {
    request_id: 'Opaque request_id from the Feishu webhook payload.',
    error: 'Human-readable failure reason.'
  }, ['request_id', 'error']],
  ['feishu_bots_notify', 'Proactively send a new Markdown card to the Feishu conversation identified by `conversation_key`. Re-checks Owner pairing and group allowlist.', {
    conversation_key: 'Opaque conversation_key from an earlier Feishu webhook payload.',
    text: 'Markdown message to post into that Feishu conversation.'
  }, ['conversation_key', 'text']]
] as const

export const LEGACY_MCP_TOOLS = LEGACY_TOOL_SPECS.map(([name, description, props, required]) => ({
  name,
  description,
  inputSchema: {
    type: 'object' as const,
    properties: Object.fromEntries(Object.entries(props).map(([k, d]) => [k, { type: 'string' as const, description: d }])),
    required
  }
}))

export const MCP_TOOLS = COMPACT_MCP_TOOLS
export function getMcpTools(legacy = process.env.ORCA_FEISHU_LEGACY_TOOLS === '1', outbound = false, active = false) {
  if (legacy) return LEGACY_MCP_TOOLS
  const tools = outbound ? OUTBOUND_MCP_TOOLS : COMPACT_MCP_TOOLS
  if (!active) return tools
  const base = tools[0]
  return [{ ...base,
    description: base.description + '|find(bot,ref,offset?)|read(bot,ref,group,thread?,limit?)|send(bot,ref,id,group=alias|owner,thread?,ty=text|md|file,t?,f?). thread=message id. Never retry uncertain sends.',
    inputSchema: { ...base.inputSchema, properties: {
      ...base.inputSchema.properties,
      op: { type: 'string', enum: [...base.inputSchema.properties.op.enum, 'find', 'read', 'send'] },
      bot: { type: 'string' }, ref: { type: 'string' }, group: { type: 'string' }, thread: { type: 'string' },
      limit: { type: 'integer', minimum: 1, maximum: 50 }, offset: { type: 'integer', minimum: 0 },
      ty: { type: 'string', enum: ['text', 'md', 'file'] }, f: { type: 'string' }
    } }
  }]
}

let cachedVersion: Promise<string> | null = null
const getPackageVersion = (): Promise<string> =>
  (cachedVersion ??= readFile(fileURLToPath(new URL('../../package.json', import.meta.url).href), 'utf8')
    .then((raw) => {
      const v = (JSON.parse(raw) as { version?: unknown }).version
      return typeof v === 'string' && v.trim() ? v.trim() : '0.0.0'
    })
    .catch(() => '0.0.0'))

export const defaultRuntimeDescriptorPath = (): string => join(homedir(), '.orca-feishu-bots', 'runtime.json')

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = []
    let total = 0, settled = false
    const fail = (err: Error): void => { if (!settled) { settled = true; reject(err) } }
    req.on('data', (chunk) => {
      if (settled) return
      total += chunk.length
      if (total > MAX_BODY_BYTES) { req.pause(); fail(new Error('payload_too_large')); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try {
        const parsed = JSON.parse(raw) as unknown
        if (!isPlainObject(parsed)) return reject(new Error('invalid_json'))
        resolve(parsed)
      } catch { reject(new Error('invalid_json')) }
    })
    req.on('error', fail)
  })
}

const sendJson = (res: ServerResponse, statusCode: number, body: Record<string, unknown>): void => {
  res.statusCode = statusCode
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(body))
}

const verifyBearer = (header: string | undefined, expected: string): boolean => {
  if (!header?.startsWith('Bearer ')) return false
  const a = Buffer.from(header.slice(7).trim(), 'utf8'), b = Buffer.from(expected, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

const callerSession = (req: IncomingMessage): string | null => {
  const raw = req.headers[CALLER_SESSION_HEADER]
  return typeof raw === 'string' && /^[\w-]{1,128}$/.test(raw) ? raw : null
}

const reqAnyField = (body: Record<string, unknown>, keys: readonly string[], trim = true): string | CallbackOutcome => {
  for (const key of keys) {
    if (typeof body[key] === 'string') {
      const val = trim ? body[key].trim() : body[key]
      if (val.trim()) return val
    }
  }
  return { ok: false, code: 'invalid_params', message: `Missing required string field: ${keys[0]}` }
}

const optAnyField = (body: Record<string, unknown>, keys: readonly string[]): string | undefined => {
  for (const key of keys) {
    if (typeof body[key] === 'string' && body[key].trim()) return body[key].trim()
  }
  return undefined
}

export class LocalCallbackServer {
  private readonly requestedPort: number
  private readonly token: string
  private readonly runtimeFilePath: string | null
  private readonly legacyTools?: boolean
  private readonly handlers: CallbackHandlers
  private readonly log: (msg: string) => void
  private readonly onActivity: () => void
  private readonly activeEnabled: () => boolean
  private readonly outboundMessagesEnabled: () => boolean
  private server: Server | null = null
  private callbackUrl: string | null = null

  constructor(options: CallbackServerOptions) {
    this.requestedPort = options.port ?? 0
    this.token = options.token ?? randomBytes(32).toString('hex')
    this.runtimeFilePath = options.runtimeFilePath === undefined ? defaultRuntimeDescriptorPath() : options.runtimeFilePath
    this.legacyTools = options.legacyTools
    this.handlers = options.handlers
    this.log = options.log ?? (() => undefined)
    this.onActivity = options.onActivity ?? (() => undefined)
    this.activeEnabled = options.activeEnabled ?? (() => false)
    this.outboundMessagesEnabled = options.outboundMessagesEnabled ?? (() => false)
  }

  getCallbackUrl = (): string | null => this.callbackUrl
  getToken = (): string => this.token
  getRuntimeFilePath = (): string | null => this.runtimeFilePath

  async start(): Promise<{ callbackUrl: string; token: string; runtimeFilePath: string | null }> {
    if (this.server && this.callbackUrl) {
      return { callbackUrl: this.callbackUrl, token: this.token, runtimeFilePath: this.runtimeFilePath }
    }
    const server = createServer((req, res) => void this.handleHttp(req, res))
    await new Promise<void>((resolve, reject) => {
      server.on('error', reject)
      server.listen(this.requestedPort, '127.0.0.1', () => resolve())
    })
    server.unref()
    this.server = server
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind local callback server to 127.0.0.1')
    this.callbackUrl = `http://127.0.0.1:${addr.port}`
    if (this.runtimeFilePath) {
      await this.writeRuntimeDescriptor(this.runtimeFilePath, {
        callbackUrl: this.callbackUrl, token: this.token, pid: process.pid, updatedAt: Date.now()
      })
    }
    return { callbackUrl: this.callbackUrl, token: this.token, runtimeFilePath: this.runtimeFilePath }
  }

  async stop(): Promise<void> {
    const server = this.server, ownedUrl = this.callbackUrl
    this.server = null; this.callbackUrl = null
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    }
    if (this.runtimeFilePath && ownedUrl) {
      try {
        const parsed = JSON.parse(await readFile(this.runtimeFilePath, 'utf8')) as unknown
        if (isPlainObject(parsed) && parsed.token === this.token && parsed.pid === process.pid && parsed.callbackUrl === ownedUrl) {
          await unlink(this.runtimeFilePath).catch(() => undefined)
        }
      } catch { /* ignore */ }
    }
  }

  private async writeRuntimeDescriptor(filePath: string, descriptor: CallbackRuntimeDescriptor): Promise<void> {
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
    const tmpPath = `${filePath}.${process.pid}-${randomUUID()}.tmp`
    try {
      await writeFile(tmpPath, `${JSON.stringify(descriptor, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      await chmod(tmpPath, 0o600)
      await rename(tmpPath, filePath)
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined)
      throw err
    }
  }

  private async dispatchCallback(kind: CallbackKind, body: Record<string, unknown>, session: string | null): Promise<CallbackOutcome> {
    if (kind === 'active') {
      if (!this.activeEnabled() || !this.handlers.onActive) return { ok: false, code: 'forbidden', message: '主动收发未开启' }
      return this.handlers.onActive(body)
    }
    if (kind === 'message') {
      const invalid: CallbackOutcome = { ok: false, code: 'invalid_params', message: 'msg requires exactly one id or ck, ty=text|md|file, and t or f' }
      if (!this.outboundMessagesEnabled() || !this.handlers.onMessage) return { ok: false, code: 'forbidden', message: 'Outbound messages are disabled' }
      const requestId = optAnyField(body, ['id']), conversationKey = optAnyField(body, ['ck'])
      const type = body.ty ?? 'md'
      if (Boolean(requestId) === Boolean(conversationKey) || (type !== 'text' && type !== 'md' && type !== 'file')) return invalid
      if (('id' in body && !requestId) || ('ck' in body && !conversationKey)) return invalid
      if (type === 'file' ? typeof body.f !== 'string' || !body.f : typeof body.t !== 'string' || !body.t.trim()) return invalid
      return this.handlers.onMessage({ requestId, conversationKey, type, text: typeof body.t === 'string' ? body.t : undefined, file: typeof body.f === 'string' ? body.f : undefined })
    }
    if (kind === 'notify') {
      const ck = reqAnyField(body, ['conversation_key', 'ck']); if (typeof ck !== 'string') return ck
      const text = reqAnyField(body, ['text', 't'], false); return typeof text === 'string' ? this.handlers.onNotify({ conversationKey: ck, text }) : text
    }
    const requestId = reqAnyField(body, ['request_id', 'id']); if (typeof requestId !== 'string') return requestId
    if (kind === 'decision') {
      if (!this.handlers.onDecision || typeof body.st !== 'string' || typeof body.t !== 'string') {
        return { ok: false, code: 'invalid_params' }
      }
      return this.handlers.onDecision(requestId, body.st, body.t)
    }
    if (kind === 'attachments') {
      return this.handlers.onAttachments ? this.handlers.onAttachments({ requestId, session }) : { ok: false, code: 'unavailable', message: 'Attachments are unavailable.' }
    }
    if (kind === 'context') {
      return this.handlers.onContext
        ? this.handlers.onContext({ requestId, session })
        : { ok: false, code: 'not_found', error: 'context_not_found', message: 'Lazy context is unavailable.' }
    }
    if (kind === 'progress') {
      const text = reqAnyField(body, ['text', 't']); if (typeof text !== 'string') return text
      return this.handlers.onProgress({ requestId, text, stage: optAnyField(body, ['stage', 'st']) })
    }
    if (kind === 'complete') {
      if (this.outboundMessagesEnabled() && body.ty !== undefined && body.ty !== 'text' && body.ty !== 'md') return { ok: false, code: 'invalid_params', message: 'done ty must be text or md' }
      const answer = reqAnyField(body, ['answer', 't'], false)
      if (typeof answer !== 'string') return answer
      const rawTo =
        Object.prototype.hasOwnProperty.call(body, 'to') && body.to !== undefined && body.to !== null
          ? body.to
          : Object.prototype.hasOwnProperty.call(body, 'relay_to') && body.relay_to !== undefined && body.relay_to !== null
            ? body.relay_to
            : undefined
      const relayTo = typeof rawTo === 'string' ? (rawTo.trim() ? rawTo : undefined) : rawTo
      const relayPrompt = optAnyField(body, ['msg', 'relay_prompt', 'handoff'])
      return this.handlers.onComplete({
        requestId,
        answer,
        ...(this.outboundMessagesEnabled() && body.ty === 'text' ? { type: 'text' as const } : {}),
        ...(relayTo !== undefined ? { relayTo } : {}),
        ...(relayPrompt !== undefined ? { relayPrompt } : {})
      })
    }
    return this.handlers.onFail({ requestId, error: optAnyField(body, ['error', 't']) ?? 'Unknown error' })
  }

  private async handleMcpJsonRpc(body: Record<string, unknown>, session: string | null): Promise<Record<string, unknown>> {
    const id = body.id ?? null, method = typeof body.method === 'string' ? body.method : ''
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0', id,
        result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'orca-feishu-bots', version: await getPackageVersion() } }
      }
    }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
    if (method === 'tools/list') {
      const useLegacy = this.legacyTools ?? process.env.ORCA_FEISHU_LEGACY_TOOLS === '1'
      return { jsonrpc: '2.0', id, result: { tools: getMcpTools(useLegacy, this.outboundMessagesEnabled(), this.activeEnabled()) } }
    }
    if (method === 'tools/call') {
      const params = isPlainObject(body.params) ? body.params : {}
      const toolName = typeof params.name === 'string' ? params.name : ''
      const args = isPlainObject(params.arguments) ? params.arguments : {}
      let kind: CallbackKind | undefined
      if (toolName === 'feishu') {
        const op = typeof args.op === 'string' ? args.op.trim() : ''
        if (['find', 'read', 'send'].includes(op) && this.activeEnabled()) kind = 'active'
        else kind = op === 'msg' && this.outboundMessagesEnabled() ? 'message' : Object.prototype.hasOwnProperty.call(OP_TO_KIND, op) ? OP_TO_KIND[op] : undefined
        if (!kind) {
          const outcome: CallbackOutcome = {
            ok: false, code: 'invalid_params', error: 'invalid_op',
            message: `Missing or invalid op (expected: done, fail, prog, notify, ctx, att, bind${this.outboundMessagesEnabled() ? ', msg' : ''}${this.activeEnabled() ? ', find, read, send' : ''})`
          }
          return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: JSON.stringify(outcome) }] } }
        }
      } else {
        kind = Object.prototype.hasOwnProperty.call(TOOL_TO_KIND, toolName) ? TOOL_TO_KIND[toolName] : undefined
        if (!kind) return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${toolName}` } }
      }
      const outcome = await this.dispatchCallback(kind, args, session)
      return { jsonrpc: '2.0', id, result: { isError: !outcome.ok, content: [{ type: 'text', text: JSON.stringify(outcome) }] } }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported MCP method: ${method}` } }
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET', urlPath = (req.url ?? '/').split('?')[0]
    if (method === 'GET' && urlPath === '/health') return sendJson(res, 200, { ok: true, pid: process.pid })
    if (!verifyBearer(req.headers.authorization, this.token)) return sendJson(res, 401, { ok: false, error: 'unauthorized' })
    if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' })
    try { this.onActivity() } catch { /* ignore */ }

    let body: Record<string, unknown>
    try {
      body = await readJsonBody(req)
    } catch (err) {
      const code = err instanceof Error ? err.message : 'invalid_json'
      if (code === 'payload_too_large') { res.setHeader('Connection', 'close'); return sendJson(res, 413, { ok: false, error: code }) }
      return sendJson(res, 400, { ok: false, error: code })
    }

    try {
      if (urlPath === '/callback/hello') return sendJson(res, 200, { ok: true })
      const kind = Object.prototype.hasOwnProperty.call(PATH_TO_KIND, urlPath) ? PATH_TO_KIND[urlPath] : undefined
      if (kind) {
        const outcome = await this.dispatchCallback(kind, body, callerSession(req))
        return sendJson(res, outcome.ok ? 200 : STATUS_BY_CODE[outcome.code ?? 'invalid_params'], outcome as unknown as Record<string, unknown>)
      }
      if (urlPath === '/mcp') return sendJson(res, 200, await this.handleMcpJsonRpc(body, callerSession(req)))
      sendJson(res, 404, { ok: false, error: 'not_found' })
    } catch (err) {
      const msg = errText(err)
      this.log(`callback server error on ${urlPath}: ${msg}`)
      sendJson(res, 500, { ok: false, error: msg })
    }
  }
}
