// Read-only local full-chain Token Attribution Engine.
// Traces a Feishu bridge request across primary Bot session logs (Claude Code, Antigravity, Codex),
// same-engine subagents, dispatched Orca Workers, and cross-bot handoff/question chains.
// 100% read-only, cross-platform safe, gracefully degrades when SQLite/files are missing or locked.
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type {
  BridgeRequestRecord,
  ModelUsageEntry,
  RequestUsageAttribution,
  TokenCounts,
  UsageNodeRole,
  UsageNodeSummary
} from '../types'
import { discoverLocalOrcaBots } from './orca-bots'
import {
  addTokenCounts,
  emptyTokenCounts,
  estimateModelCost,
  makeTokenCounts,
  normalizeModelName,
  PRICING_TABLE_VERSION
} from './pricing'
import { errText, isPlainObject } from './utils'

export interface UsageTrackerOptions {
  orcaAppDataDir?: string
  orcaBotsDir?: string
  claudeConfigDir?: string
  codexHomeDir?: string
  agySessionsDir?: string
  maxDepth?: number
  maxNodes?: number
  concurrency?: number
  maxRecentSessionsQuery?: number
  maxCandidateSessions?: number
  maxFallbackFiles?: number
  maxFallbackFileBytes?: number
  sessionCacheTtlMs?: number
  now?: () => number
  log?: (msg: string) => void
}

export interface UsageAttributionTarget {
  requestId: string
  targetBot: string
  createdAt: number
  completedAt?: number
  postedAt?: number
  status?: BridgeRequestRecord['status']
  previousAttributedAt?: number
  skipFallbackScan?: boolean
}

interface ReadOnlyDb {
  all(sql: string, ...params: unknown[]): Record<string, unknown>[]
  get(sql: string, ...params: unknown[]): Record<string, unknown> | undefined
  close(): void
}

interface AgentSessionMeta {
  sessionId: string
  provider: string
  adoptedNativeId: string | null
  accountHomePath: string | null
  model: string | null
  workspaceId: string | null
  executionHostId: string
  createdAt: number
  updatedAt: number
}

interface ParsedTurnResult {
  found: boolean
  turnStartMs: number
  turnEndMs: number
  hasPrevTurn?: boolean
  prevTurnEndMs?: number | null
  nextTurnStartMs?: number | null
  byModel: Map<string, TokenCounts>
  subagentNodes: RawAttributedNode[]
}

interface TurnAttributionWindow {
  windowStartMs: number
  windowEndMs: number
  strictUpperBound: boolean
}

interface RawAttributedNode {
  role: UsageNodeRole
  name: string
  provider?: string
  sessionId?: string
  byModel: Map<string, TokenCounts>
  isRemote?: boolean
  unattributed?: boolean
}

const DEFAULT_MAX_DEPTH = 6
const DEFAULT_MAX_NODES = 12
const DEFAULT_CONCURRENCY = 3
const INDEX_CACHE_TTL_MS = 60_000
const DEFAULT_MAX_RECENT_SESSIONS_QUERY = 250
const DEFAULT_MAX_CANDIDATE_SESSIONS = 40
const DEFAULT_MAX_FALLBACK_FILES = 24
const DEFAULT_MAX_FALLBACK_FILE_BYTES = 16 * 1024 * 1024
const MAX_SESSION_META_CACHE_ENTRIES = 512
const CANDIDATE_WINDOW_MARGIN_MS = 10 * 60_000
const FALLBACK_MTIME_BEFORE_MARGIN_MS = 5 * 60_000
const FALLBACK_MTIME_AFTER_WINDOW_MS = 24 * 3_600_000
const STALE_FAILED_FALLBACK_SKIP_MS = 15 * 60_000
const STALE_UNPERSISTED_FALLBACK_SKIP_MS = 30 * 60_000
const FIRST_TURN_LEFT_TOLERANCE_MS = 2_000
const LAST_TURN_RIGHT_TOLERANCE_MS = 60_000
const SESSION_HANDLE_PREFIX = 'orca_session_id:'
const STRUCTURED_PREFIX = 'structured:'
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const REQ_ID_RE = /\breq_[0-9a-f-]{8,}\b/i

function computeTurnAttributionWindow(params: {
  turnStartMs: number
  turnEndMs: number
  hasPrevTurn?: boolean
  nextTurnStartMs?: number | null
}): TurnAttributionWindow {
  const windowStartMs = params.hasPrevTurn
    ? params.turnStartMs
    : Math.max(0, params.turnStartMs - FIRST_TURN_LEFT_TOLERANCE_MS)
  const hasExplicitNextTurn = typeof params.nextTurnStartMs === 'number' && params.nextTurnStartMs > 0
  if (hasExplicitNextTurn) {
    return {
      windowStartMs,
      windowEndMs: params.nextTurnStartMs!,
      strictUpperBound: true
    }
  }
  return {
    windowStartMs,
    windowEndMs: Math.max(params.turnEndMs, params.turnStartMs) + LAST_TURN_RIGHT_TOLERANCE_MS,
    strictUpperBound: false
  }
}

function isTimestampInWindow(tsMs: number, win: TurnAttributionWindow): boolean {
  if (!tsMs) return true
  if (tsMs < win.windowStartMs) return false
  return win.strictUpperBound ? tsMs < win.windowEndMs : tsMs <= win.windowEndMs
}

export function defaultOrcaAppDataDir(): string {
  const platform = process.platform
  const home = homedir()
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'orca')
  if (platform === 'win32') {
    const appData = process.env.APPDATA?.trim()
    return appData ? join(appData, 'orca') : join(home, 'AppData', 'Roaming', 'orca')
  }
  const xdg = process.env.XDG_CONFIG_HOME?.trim()
  return xdg ? join(xdg, 'orca') : join(home, '.config', 'orca')
}

export function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw)
  }
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (/^\d{10,13}$/.test(trimmed)) {
    const num = Number(trimmed)
    return num < 1e12 ? num * 1000 : num
  }
  // SQLite `datetime('now')` produces UTC strings without timezone (`YYYY-MM-DD HH:MM:SS`).
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)
    ? `${trimmed.replace(' ', 'T')}Z`
    : trimmed
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

function extractSessionIdFromHandle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith(SESSION_HANDLE_PREFIX)) return trimmed.slice(SESSION_HANDLE_PREFIX.length).trim() || null
  if (trimmed.startsWith(STRUCTURED_PREFIX)) return trimmed.slice(STRUCTURED_PREFIX.length).trim() || null
  return null
}

function isRemoteHostScope(raw: unknown): boolean {
  if (typeof raw !== 'string' || !raw.trim()) return false
  const trimmed = raw.trim()
  if (trimmed === 'local') return false
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (isPlainObject(parsed)) {
        const kind = typeof parsed.kind === 'string' ? parsed.kind.toLowerCase() : ''
        const hostId = typeof parsed.hostId === 'string' ? parsed.hostId.toLowerCase() : ''
        if (kind && kind !== 'local') return true
        if (hostId && hostId !== 'local') return true
        return false
      }
    } catch {
      return false
    }
  }
  return trimmed.toLowerCase() !== 'local'
}

async function openReadOnlySqlite(dbPath: string): Promise<ReadOnlyDb | null> {
  try {
    const info = await stat(dbPath)
    if (!info.isFile()) return null
  } catch {
    return null
  }

  const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined'

  if (isBun) {
    try {
      const mod = await import('bun:sqlite')
      const db = new mod.Database(dbPath, { readonly: true, create: false })
      try { db.exec('PRAGMA busy_timeout = 1000') } catch { /* ignore */ }
      return {
        all: (sql, ...params) => db.query(sql).all(...params),
        get: (sql, ...params) => db.query(sql).get(...params),
        close: () => db.close()
      }
    } catch {
      // Fall through to node:sqlite
    }
  }

  try {
    const mod = await import('node:sqlite')
    const db = new mod.DatabaseSync(dbPath, { readOnly: true, timeout: 1000 })
    return {
      all: (sql, ...params) => db.prepare(sql).all(...params),
      get: (sql, ...params) => db.prepare(sql).get(...params),
      close: () => db.close()
    }
  } catch {
    return null
  }
}

function safeQueryAll(db: ReadOnlyDb, sql: string, ...params: unknown[]): Record<string, unknown>[] {
  try {
    return db.all(sql, ...params)
  } catch {
    return []
  }
}

function safeQueryGet(db: ReadOnlyDb, sql: string, ...params: unknown[]): Record<string, unknown> | undefined {
  try {
    return db.get(sql, ...params)
  } catch {
    return undefined
  }
}

function addModelTokens(map: Map<string, TokenCounts>, model: string, tokens: TokenCounts): void {
  if (tokens.total <= 0) return
  const key = normalizeModelName(model) || model.trim() || 'unknown'
  const prev = map.get(key)
  map.set(key, prev ? addTokenCounts(prev, tokens) : tokens)
}

function mergeModelMaps(target: Map<string, TokenCounts>, source: ReadonlyMap<string, TokenCounts>): void {
  for (const [model, tokens] of source.entries()) addModelTokens(target, model, tokens)
}

function sumModelMap(map: ReadonlyMap<string, TokenCounts>): TokenCounts {
  let total = emptyTokenCounts()
  for (const tokens of map.values()) total = addTokenCounts(total, tokens)
  return total
}

function safeParseJsonLine(line: string): Record<string, unknown> | null {
  const trimmed = line.trim()
  if (!trimmed || trimmed[0] !== '{') return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

function extractTextFromClaudeUserMessage(obj: Record<string, unknown>): { isRealUserPrompt: boolean; text: string } {
  if (obj.type !== 'user' || obj.isMeta === true) return { isRealUserPrompt: false, text: '' }
  const msg = isPlainObject(obj.message) ? obj.message : null
  const content = msg ? msg.content : obj.content
  if (typeof content === 'string') {
    const clean = content.trim()
    return { isRealUserPrompt: clean.length > 0, text: clean }
  }
  if (Array.isArray(content)) {
    const texts: string[] = []
    let hasNonToolResult = false
    for (const part of content) {
      if (typeof part === 'string') {
        texts.push(part)
        if (part.trim()) hasNonToolResult = true
      } else if (isPlainObject(part)) {
        if (part.type === 'text' && typeof part.text === 'string') {
          texts.push(part.text)
          if (part.text.trim()) hasNonToolResult = true
        } else if (part.type !== 'tool_result') {
          hasNonToolResult = true
        }
      }
    }
    return { isRealUserPrompt: hasNonToolResult && texts.length > 0, text: texts.join('\n') }
  }
  return { isRealUserPrompt: false, text: '' }
}

function claudeUsageFromMessage(msg: Record<string, unknown>): TokenCounts | null {
  const usage = isPlainObject(msg.usage) ? msg.usage : null
  if (!usage) return null
  const cacheCreation = isPlainObject(usage.cache_creation) ? usage.cache_creation : null
  const cw5m = typeof cacheCreation?.ephemeral_5m_input_tokens === 'number' ? cacheCreation.ephemeral_5m_input_tokens : undefined
  const cw1h = typeof cacheCreation?.ephemeral_1h_input_tokens === 'number' ? cacheCreation.ephemeral_1h_input_tokens : undefined
  const tokens = makeTokenCounts({
    input: typeof usage.input_tokens === 'number' ? usage.input_tokens : 0,
    output: typeof usage.output_tokens === 'number' ? usage.output_tokens : 0,
    cacheRead: typeof usage.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : 0,
    cacheWrite: typeof usage.cache_creation_input_tokens === 'number' ? usage.cache_creation_input_tokens : 0,
    cacheWrite5m: cw5m,
    cacheWrite1h: cw1h
  })
  return tokens.total > 0 ? tokens : null
}

/**
 * Parses a Claude Code JSONL log.
 * Deduplicates streaming assistant lines by `message.id` (keeps highest-token snapshot per message),
 * supports anchored turn slicing, and discovers same-engine `<session>/subagents/agent-*.jsonl`.
 */
export async function parseClaudeSessionLog(
  filePath: string,
  options: {
    anchorMarker?: string
    defaultModel?: string
    fallbackTimeMs?: number
    includeSubagents?: boolean
  } = {}
): Promise<ParsedTurnResult> {
  let raw: string
  try {
    raw = await readFile(filePath, 'utf8')
  } catch {
    return { found: false, turnStartMs: options.fallbackTimeMs ?? 0, turnEndMs: options.fallbackTimeMs ?? 0, byModel: new Map(), subagentNodes: [] }
  }

  const lines = raw.split('\n')
  const marker = options.anchorMarker?.trim()
  let startLine = 0
  let endLine = lines.length
  let turnStartMs = options.fallbackTimeMs ?? 0
  let turnEndMs = options.fallbackTimeMs ?? 0
  let hasPrevTurn = false
  let prevTurnEndMs: number | null = null
  let nextTurnStartMs: number | null = null

  if (marker) {
    let matchedLine = -1
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].includes(marker)) continue
      const obj = safeParseJsonLine(lines[i])
      if (!obj) continue
      const { isRealUserPrompt } = extractTextFromClaudeUserMessage(obj)
      if (isRealUserPrompt || obj.type === 'user') {
        matchedLine = i
        turnStartMs = parseTimestampMs(obj.timestamp) ?? turnStartMs
        break
      }
    }
    if (matchedLine < 0) {
      return { found: false, turnStartMs, turnEndMs, byModel: new Map(), subagentNodes: [] }
    }
    startLine = matchedLine
    if (matchedLine > 0) {
      for (let i = matchedLine - 1; i >= 0; i--) {
        const obj = safeParseJsonLine(lines[i])
        if (!obj) continue
        if (prevTurnEndMs === null) {
          const ts = parseTimestampMs(obj.timestamp)
          if (ts !== null) prevTurnEndMs = ts
        }
        const { isRealUserPrompt } = extractTextFromClaudeUserMessage(obj)
        if (isRealUserPrompt) {
          hasPrevTurn = true
          break
        }
      }
      if (!hasPrevTurn) prevTurnEndMs = null
    }
    for (let i = matchedLine + 1; i < lines.length; i++) {
      const obj = safeParseJsonLine(lines[i])
      if (!obj) continue
      const { isRealUserPrompt, text } = extractTextFromClaudeUserMessage(obj)
      if (isRealUserPrompt && !text.includes(marker)) {
        // Stop at the next user prompt turn.
        endLine = i
        const nextTs = parseTimestampMs(obj.timestamp)
        if (nextTs !== null) {
          nextTurnStartMs = nextTs
          turnEndMs = nextTs
        }
        break
      }
    }
  }

  const dedupedMessages = new Map<string, { model: string; tokens: TokenCounts }>()
  let anonCounter = 0
  let firstTs = 0
  let lastTs = 0

  for (let i = startLine; i < endLine; i++) {
    const obj = safeParseJsonLine(lines[i])
    if (!obj) continue
    const ts = parseTimestampMs(obj.timestamp)
    if (ts) {
      if (!firstTs) firstTs = ts
      lastTs = Math.max(lastTs, ts)
    }
    if (obj.type !== 'assistant') continue
    const msg = isPlainObject(obj.message) ? obj.message : null
    if (!msg) continue
    const tokens = claudeUsageFromMessage(msg)
    if (!tokens) continue
    const model = (typeof msg.model === 'string' && msg.model.trim()) || options.defaultModel || 'unknown'
    const msgId = typeof msg.id === 'string' && msg.id.trim() ? msg.id.trim() : `__anon_${++anonCounter}`
    const prev = dedupedMessages.get(msgId)
    if (!prev || tokens.output >= prev.tokens.output || tokens.total >= prev.tokens.total) {
      dedupedMessages.set(msgId, { model, tokens })
    }
  }

  if (!turnStartMs && firstTs) turnStartMs = firstTs
  if (!turnEndMs || (lastTs && lastTs > turnEndMs && endLine === lines.length)) {
    turnEndMs = lastTs || turnStartMs
  }

  const byModel = new Map<string, TokenCounts>()
  for (const entry of dedupedMessages.values()) {
    addModelTokens(byModel, entry.model, entry.tokens)
  }

  const subagentNodes: RawAttributedNode[] = []
  if (options.includeSubagents !== false && filePath.endsWith('.jsonl')) {
    const subDir = join(filePath.slice(0, -'.jsonl'.length), 'subagents')
    try {
      const entries = await readdir(subDir, { withFileTypes: true })
      const agentFiles = entries
        .filter((e) => e.isFile() && /^agent-.*\.jsonl$/.test(e.name))
        .map((e) => e.name)
        .sort()

      for (const fname of agentFiles) {
        const subPath = join(subDir, fname)
        const parsed = await parseClaudeSessionLog(subPath, {
          defaultModel: options.defaultModel,
          includeSubagents: false
        })
        if (parsed.byModel.size === 0) continue
        // When slicing a single turn, attribute subagents strictly by creation time within the turn window.
        if (marker && turnStartMs > 0) {
          const subStart = parsed.turnStartMs
          const win = computeTurnAttributionWindow({
            turnStartMs,
            turnEndMs,
            hasPrevTurn,
            nextTurnStartMs
          })
          if (subStart > 0 && !isTimestampInWindow(subStart, win)) continue
        }
        subagentNodes.push({
          role: 'subagent',
          name: fname.replace(/\.jsonl$/, ''),
          provider: 'claude',
          byModel: parsed.byModel
        })
      }
    } catch {
      // No subagents dir — normal.
    }
  }

  return { found: true, turnStartMs, turnEndMs, hasPrevTurn, prevTurnEndMs, nextTurnStartMs, byModel, subagentNodes }
}

/**
 * Parses an Antigravity `transcript.jsonl` log.
 * Extracts `PLANNER_RESPONSE` token usage, handles turn boundaries via `USER_INPUT` / `USER_MESSAGE`,
 * and recursively resolves `invoke_subagent` child conversations in the same or sibling `brain/` dirs.
 */
export async function parseAntigravitySessionLog(
  filePath: string,
  options: {
    anchorMarker?: string
    defaultModel?: string
    fallbackTimeMs?: number
    agySessionsDir?: string
    visitedConvIds?: Set<string>
    depth?: number
    maxDepth?: number
  } = {}
): Promise<ParsedTurnResult> {
  let raw: string
  try {
    raw = await readFile(filePath, 'utf8')
  } catch {
    return { found: false, turnStartMs: options.fallbackTimeMs ?? 0, turnEndMs: options.fallbackTimeMs ?? 0, byModel: new Map(), subagentNodes: [] }
  }

  // Infer current conversationId from `.../brain/<convId>/.system_generated/logs/transcript.jsonl`
  const convId = basename(dirname(dirname(dirname(filePath))))
  const visited = options.visitedConvIds ?? new Set<string>()
  if (convId) visited.add(convId)

  const lines = raw.split('\n')
  const marker = options.anchorMarker?.trim()
  let startLine = 0
  let endLine = lines.length
  let turnStartMs = options.fallbackTimeMs ?? 0
  let turnEndMs = options.fallbackTimeMs ?? 0
  let hasPrevTurn = false
  let prevTurnEndMs: number | null = null
  let nextTurnStartMs: number | null = null

  const isUserStep = (obj: Record<string, unknown>): boolean =>
    obj.type === 'USER_INPUT' || obj.type === 'USER_MESSAGE'

  if (marker) {
    let matchedLine = -1
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].includes(marker)) continue
      const obj = safeParseJsonLine(lines[i])
      if (!obj) continue
      if (isUserStep(obj)) {
        matchedLine = i
        turnStartMs = parseTimestampMs(obj.created_at ?? obj.timestamp) ?? turnStartMs
        break
      }
    }
    if (matchedLine < 0) {
      return { found: false, turnStartMs, turnEndMs, byModel: new Map(), subagentNodes: [] }
    }
    startLine = matchedLine
    if (matchedLine > 0) {
      for (let i = matchedLine - 1; i >= 0; i--) {
        const obj = safeParseJsonLine(lines[i])
        if (!obj) continue
        if (prevTurnEndMs === null) {
          const ts = parseTimestampMs(obj.created_at ?? obj.timestamp)
          if (ts !== null) prevTurnEndMs = ts
        }
        if (isUserStep(obj)) {
          hasPrevTurn = true
          break
        }
      }
      if (!hasPrevTurn) prevTurnEndMs = null
    }
    for (let i = matchedLine + 1; i < lines.length; i++) {
      const obj = safeParseJsonLine(lines[i])
      if (!obj) continue
      if (isUserStep(obj) && !lines[i].includes(marker)) {
        endLine = i
        const nextTs = parseTimestampMs(obj.created_at ?? obj.timestamp)
        if (nextTs !== null) {
          nextTurnStartMs = nextTs
          turnEndMs = nextTs
        }
        break
      }
    }
  }

  const plannerSteps = new Map<string, { model: string; tokens: TokenCounts }>()
  let stepCounter = 0
  let firstTs = 0
  let lastTs = 0
  const invokedSubagentIds = new Set<string>()
  const pendingInvokeCallIds = new Set<string>()
  let pendingInvokeUnnamedCount = 0
  let pendingResultWindow = 0

  const CONV_ID_RE = /(?:conversationId|conversation_id)[\\"\s:=]+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi
  const collectConvIds = (text: string): number => {
    let added = 0
    for (const m of text.matchAll(CONV_ID_RE)) {
      const id = m[1]
      if (id && id !== convId && !visited.has(id) && !invokedSubagentIds.has(id)) {
        invokedSubagentIds.add(id)
        added++
      }
    }
    return added
  }
  const readCallId = (rec: Record<string, unknown>): string | null => {
    for (const key of ['callId', 'call_id', 'tool_call_id', 'id'] as const) {
      const v = rec[key]
      if (typeof v === 'string' && v.trim()) return v.trim()
    }
    return null
  }
  const readToolName = (rec: Record<string, unknown>): string => {
    if (typeof rec.tool_name === 'string' && rec.tool_name.trim()) return rec.tool_name.trim()
    if (typeof rec.name === 'string' && rec.name.trim()) return rec.name.trim()
    if (isPlainObject(rec.function) && typeof rec.function.name === 'string' && rec.function.name.trim()) {
      return rec.function.name.trim()
    }
    return ''
  }

  for (let i = startLine; i < endLine; i++) {
    const line = lines[i]
    const obj = safeParseJsonLine(line)
    if (!obj) continue
    const ts = parseTimestampMs(obj.created_at ?? obj.timestamp)
    if (ts) {
      if (!firstTs) firstTs = ts
      lastTs = Math.max(lastTs, ts)
    }

    if (obj.type === 'PLANNER_RESPONSE') {
      const tokens = makeTokenCounts({
        input: typeof obj.input_tokens === 'number' ? obj.input_tokens : 0,
        output: typeof obj.output_tokens === 'number' ? obj.output_tokens : 0,
        cacheRead: typeof obj.cache_read_tokens === 'number' ? obj.cache_read_tokens : 0
      })
      if (tokens.total > 0) {
        const model = (typeof obj.model === 'string' && obj.model.trim()) || options.defaultModel || 'unknown'
        const key = obj.step_index !== undefined ? String(obj.step_index) : `step_${++stepCounter}`
        const prev = plannerSteps.get(key)
        if (!prev || tokens.total >= prev.tokens.total) {
          plannerSteps.set(key, { model, tokens })
        }
      }

      // Reset invoke_subagent tracking on every new PLANNER_RESPONSE so unrelated later tool results cannot leak UUIDs.
      pendingInvokeCallIds.clear()
      pendingInvokeUnnamedCount = 0
      pendingResultWindow = 0

      if (Array.isArray(obj.tool_calls)) {
        for (const tc of obj.tool_calls) {
          if (!isPlainObject(tc)) continue
          if (readToolName(tc) !== 'invoke_subagent') continue
          const callId = readCallId(tc)
          if (callId) pendingInvokeCallIds.add(callId)
          else pendingInvokeUnnamedCount++
        }
        if (pendingInvokeUnnamedCount > 0) {
          pendingResultWindow = obj.tool_calls.length
        }
      }
      continue
    }

    // Extract child conversationId ONLY from tool results matched by invoke_subagent callId or immediate invoke_subagent step window.
    if (Array.isArray(obj.tool_results)) {
      for (const tr of obj.tool_results) {
        if (!isPlainObject(tr)) continue
        const trCallId = readCallId(tr)
        const trName = readToolName(tr)
        if ((trCallId && pendingInvokeCallIds.has(trCallId)) || trName === 'invoke_subagent') {
          collectConvIds(JSON.stringify(tr))
          if (trCallId) pendingInvokeCallIds.delete(trCallId)
        }
      }
      continue
    }

    const stepCallId = readCallId(obj)
    const stepToolName = readToolName(obj)
    if (stepCallId) {
      if (pendingInvokeCallIds.has(stepCallId)) {
        collectConvIds(line)
        pendingInvokeCallIds.delete(stepCallId)
      }
    } else if (stepToolName === 'invoke_subagent') {
      collectConvIds(line)
    } else if (stepToolName) {
      if (pendingResultWindow > 0) pendingResultWindow--
    } else if (pendingInvokeUnnamedCount > 0 && pendingResultWindow > 0) {
      pendingResultWindow--
      const added = collectConvIds(line)
      if (added > 0) {
        pendingInvokeUnnamedCount = Math.max(0, pendingInvokeUnnamedCount - added)
      }
    }
  }

  if (!turnStartMs && firstTs) turnStartMs = firstTs
  if (!turnEndMs || (lastTs && lastTs > turnEndMs && endLine === lines.length)) {
    turnEndMs = lastTs || turnStartMs
  }

  const byModel = new Map<string, TokenCounts>()
  for (const entry of plannerSteps.values()) {
    addModelTokens(byModel, entry.model, entry.tokens)
  }

  const subagentNodes: RawAttributedNode[] = []
  const depth = options.depth ?? 0
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH
  if (invokedSubagentIds.size > 0 && depth < maxDepth) {
    const localBrainDir = dirname(dirname(dirname(dirname(filePath))))
    for (const subConvId of invokedSubagentIds) {
      if (visited.has(subConvId)) continue
      visited.add(subConvId)
      const subPath = await resolveAgyTranscriptPath(subConvId, localBrainDir, options.agySessionsDir)
      if (!subPath) continue
      const parsed = await parseAntigravitySessionLog(subPath, {
        defaultModel: options.defaultModel,
        agySessionsDir: options.agySessionsDir,
        visitedConvIds: visited,
        depth: depth + 1,
        maxDepth
      })
      if (parsed.byModel.size > 0) {
        subagentNodes.push({
          role: 'subagent',
          name: `subagent:${subConvId.slice(0, 8)}`,
          provider: 'antigravity',
          sessionId: subConvId,
          byModel: parsed.byModel
        })
      }
      for (const nested of parsed.subagentNodes) subagentNodes.push(nested)
    }
  }

  return { found: true, turnStartMs, turnEndMs, hasPrevTurn, prevTurnEndMs, nextTurnStartMs, byModel, subagentNodes }
}

async function resolveAgyTranscriptPath(
  convId: string,
  preferredBrainDir?: string,
  agySessionsDir?: string
): Promise<string | null> {
  if (preferredBrainDir) {
    const direct = join(preferredBrainDir, convId, '.system_generated', 'logs', 'transcript.jsonl')
    try {
      if ((await stat(direct)).isFile()) return direct
    } catch { /* fall through */ }
  }
  if (!agySessionsDir) return null
  try {
    const entries = await readdir(agySessionsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const candidate = join(agySessionsDir, entry.name, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl')
      try {
        if ((await stat(candidate)).isFile()) return candidate
      } catch { /* continue */ }
    }
  } catch { /* ignore */ }
  return null
}

function isCodexUserLine(obj: Record<string, unknown>): boolean {
  if (obj.type === 'user_message') return true
  const payload = isPlainObject(obj.payload) ? obj.payload : null
  if (!payload) return false
  if (obj.type === 'event_msg' && payload.type === 'user_message') return true
  if (obj.type === 'response_item' && payload.type === 'message' && payload.role === 'user') return true
  return false
}

function extractCodexUsageObject(raw: Record<string, unknown>): {
  input: number
  cachedInput: number
  cacheWrite: number
  output: number
  reasoning: number
} {
  return {
    input: typeof raw.input_tokens === 'number' && Number.isFinite(raw.input_tokens) ? raw.input_tokens : 0,
    cachedInput: typeof raw.cached_input_tokens === 'number' && Number.isFinite(raw.cached_input_tokens) ? raw.cached_input_tokens : 0,
    cacheWrite: typeof raw.cache_write_input_tokens === 'number' && Number.isFinite(raw.cache_write_input_tokens) ? raw.cache_write_input_tokens : 0,
    output: typeof raw.output_tokens === 'number' && Number.isFinite(raw.output_tokens) ? raw.output_tokens : 0,
    reasoning: typeof raw.reasoning_output_tokens === 'number' && Number.isFinite(raw.reasoning_output_tokens) ? raw.reasoning_output_tokens : 0
  }
}

/**
 * Parses a Codex JSONL rollout log.
 * Uses monotonic `total_token_usage` diffs (falling back to `last_token_usage`) so duplicate heartbeats
 * never double-count, and properly separates OpenAI's `cached_input_tokens` from `input_tokens`.
 */
export async function parseCodexSessionLog(
  filePath: string,
  options: {
    anchorMarker?: string
    defaultModel?: string
    fallbackTimeMs?: number
  } = {}
): Promise<ParsedTurnResult> {
  let raw: string
  try {
    raw = await readFile(filePath, 'utf8')
  } catch {
    return { found: false, turnStartMs: options.fallbackTimeMs ?? 0, turnEndMs: options.fallbackTimeMs ?? 0, byModel: new Map(), subagentNodes: [] }
  }

  const lines = raw.split('\n')
  const marker = options.anchorMarker?.trim()
  let startLine = 0
  let endLine = lines.length
  let turnStartMs = options.fallbackTimeMs ?? 0
  let turnEndMs = options.fallbackTimeMs ?? 0
  let hasPrevTurn = false
  let prevTurnEndMs: number | null = null
  let nextTurnStartMs: number | null = null

  if (marker) {
    let matchedLine = -1
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].includes(marker)) continue
      const obj = safeParseJsonLine(lines[i])
      if (!obj) continue
      if (isCodexUserLine(obj)) {
        matchedLine = i
        turnStartMs = parseTimestampMs(obj.timestamp) ?? turnStartMs
        break
      }
    }
    if (matchedLine < 0) {
      return { found: false, turnStartMs, turnEndMs, byModel: new Map(), subagentNodes: [] }
    }
    startLine = matchedLine
    if (matchedLine > 0) {
      for (let i = matchedLine - 1; i >= 0; i--) {
        const obj = safeParseJsonLine(lines[i])
        if (!obj) continue
        if (prevTurnEndMs === null) {
          const ts = parseTimestampMs(obj.timestamp)
          if (ts !== null) prevTurnEndMs = ts
        }
        if (isCodexUserLine(obj)) {
          hasPrevTurn = true
          break
        }
      }
      if (!hasPrevTurn) prevTurnEndMs = null
    }
    for (let i = matchedLine + 1; i < lines.length; i++) {
      const obj = safeParseJsonLine(lines[i])
      if (!obj) continue
      if (isCodexUserLine(obj) && !lines[i].includes(marker)) {
        endLine = i
        const nextTs = parseTimestampMs(obj.timestamp)
        if (nextTs !== null) {
          nextTurnStartMs = nextTs
          turnEndMs = nextTs
        }
        break
      }
    }
  }

  let currentModel = options.defaultModel || 'unknown'
  let prevTotal: { input: number; cachedInput: number; cacheWrite: number; output: number; reasoning: number } | null = null
  const byModel = new Map<string, TokenCounts>()
  let firstTs = 0
  let lastTs = 0

  // Scan from line 0 so we inherit currentModel & baseline total_token_usage prior to startLine.
  for (let i = 0; i < endLine; i++) {
    const obj = safeParseJsonLine(lines[i])
    if (!obj) continue
    const payload = isPlainObject(obj.payload) ? obj.payload : null

    if (obj.type === 'session_meta' && payload && typeof payload.model === 'string' && payload.model.trim()) {
      currentModel = payload.model.trim()
    } else if (obj.type === 'turn_context' && payload && typeof payload.model === 'string' && payload.model.trim()) {
      currentModel = payload.model.trim()
    }

    const isTokenCount = (obj.type === 'event_msg' && payload?.type === 'token_count') || obj.type === 'token_count'
    if (i >= startLine) {
      const ts = parseTimestampMs(obj.timestamp)
      if (ts) {
        if (!firstTs) firstTs = ts
        lastTs = Math.max(lastTs, ts)
      }
    }

    if (!isTokenCount) continue
    const info = isPlainObject(payload?.info) ? payload.info : isPlainObject(obj.info) ? obj.info : null
    if (!info) continue

    const totalRaw = isPlainObject(info.total_token_usage) ? extractCodexUsageObject(info.total_token_usage) : null
    const lastRaw = isPlainObject(info.last_token_usage) ? extractCodexUsageObject(info.last_token_usage) : null

    let delta: { input: number; cachedInput: number; cacheWrite: number; output: number; reasoning: number } | null = null
    if (totalRaw) {
      if (prevTotal) {
        delta = {
          input: Math.max(0, totalRaw.input - prevTotal.input),
          cachedInput: Math.max(0, totalRaw.cachedInput - prevTotal.cachedInput),
          cacheWrite: Math.max(0, totalRaw.cacheWrite - prevTotal.cacheWrite),
          output: Math.max(0, totalRaw.output - prevTotal.output),
          reasoning: Math.max(0, totalRaw.reasoning - prevTotal.reasoning)
        }
      } else {
        delta = totalRaw
      }
      prevTotal = totalRaw
    } else if (lastRaw) {
      delta = lastRaw
    }

    if (i >= startLine && delta) {
      const nonCachedInput = Math.max(0, delta.input - delta.cachedInput - delta.cacheWrite)
      const tokens = makeTokenCounts({
        input: nonCachedInput,
        output: delta.output,
        cacheRead: delta.cachedInput,
        cacheWrite: delta.cacheWrite,
        reasoning: delta.reasoning
      })
      if (tokens.total > 0) addModelTokens(byModel, currentModel, tokens)
    }
  }

  if (!turnStartMs && firstTs) turnStartMs = firstTs
  if (!turnEndMs || (lastTs && lastTs > turnEndMs && endLine === lines.length)) {
    turnEndMs = lastTs || turnStartMs
  }

  return { found: true, turnStartMs, turnEndMs, hasPrevTurn, prevTurnEndMs, nextTurnStartMs, byModel, subagentNodes: [] }
}

async function listFilesRecursive(dir: string, predicate: (fileName: string) => boolean, maxDepth = 4): Promise<string[]> {
  const results: string[] = []
  async function walk(current: string, depth: number): Promise<void> {
    if (depth > maxDepth) return
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'subagents' || entry.name === 'node_modules') continue
        await walk(full, depth + 1)
      } else if (entry.isFile() && predicate(entry.name)) {
        results.push(full)
      }
    }
  }
  await walk(dir, 0)
  return results
}

function createSemaphore(limit: number) {
  let active = 0
  const queue: Array<() => void> = []
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      await new Promise<void>((resolve) => queue.push(resolve))
    }
    active++
    try {
      return await fn()
    } finally {
      active--
      const next = queue.shift()
      if (next) next()
    }
  }
}

const AGENT_SESSION_META_SELECT = `
  r.session_id AS session_id,
  COALESCE(
    NULLIF(TRIM(r.adopted_native_id), ''),
    CASE WHEN json_valid(r.record_json) THEN COALESCE(
      json_extract(r.record_json, '$.providerHandleChain[#-1].handle.nativeId'),
      json_extract(r.record_json, '$.providerHandleChain[#-1].handle.sessionId'),
      json_extract(r.record_json, '$.providerHandleChain[#-1].handle.threadId')
    ) END
  ) AS adopted_native_id,
  CASE WHEN json_valid(r.record_json) THEN json_extract(r.record_json, '$.provider') END AS provider,
  CASE WHEN json_valid(r.record_json) THEN json_extract(r.record_json, '$.accountHome.path') END AS account_home_path,
  CASE WHEN json_valid(r.record_json) THEN json_extract(r.record_json, '$.options.model') END AS model,
  CASE WHEN json_valid(r.record_json) THEN json_extract(r.record_json, '$.location.workspaceId') END AS workspace_id,
  CASE WHEN json_valid(r.record_json) THEN json_extract(r.record_json, '$.location.executionHostId') END AS execution_host_id,
  CASE WHEN json_valid(r.record_json) THEN json_extract(r.record_json, '$.createdAt') END AS created_at,
  CASE WHEN json_valid(r.record_json) THEN json_extract(r.record_json, '$.updatedAt') END AS updated_at
`

function rowToAgentSessionMeta(row: Record<string, unknown> | undefined): AgentSessionMeta | null {
  if (!row) return null
  const sessionId = typeof row.session_id === 'string' ? row.session_id.trim() : ''
  if (!sessionId) return null
  const adoptedNativeId = typeof row.adopted_native_id === 'string' && row.adopted_native_id.trim()
    ? row.adopted_native_id.trim()
    : null
  return {
    sessionId,
    provider: typeof row.provider === 'string' ? row.provider.trim().toLowerCase() : '',
    adoptedNativeId,
    accountHomePath: typeof row.account_home_path === 'string' && row.account_home_path.trim() ? row.account_home_path.trim() : null,
    model: typeof row.model === 'string' && row.model.trim() ? row.model.trim() : null,
    workspaceId: typeof row.workspace_id === 'string' && row.workspace_id.trim() ? row.workspace_id.trim() : null,
    executionHostId: typeof row.execution_host_id === 'string' && row.execution_host_id.trim() ? row.execution_host_id.trim() : 'local',
    createdAt: parseTimestampMs(row.created_at) ?? 0,
    updatedAt: parseTimestampMs(row.updated_at) ?? 0
  }
}

async function collectBoundedFallbackFiles(params: {
  dir: string
  provider: string
  predicate: (fileName: string) => boolean
  maxDepth: number
  checkedPaths: ReadonlySet<string>
  minMtimeMs: number
  maxMtimeMs: number
  maxFileBytes: number
}): Promise<Array<{ provider: string; path: string; mtimeMs: number; size: number }>> {
  const results: Array<{ provider: string; path: string; mtimeMs: number; size: number }> = []
  async function walk(current: string, depth: number): Promise<void> {
    if (depth > params.maxDepth) return
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'subagents' || entry.name === 'node_modules') continue
        await walk(full, depth + 1)
      } else if (entry.isFile() && params.predicate(entry.name)) {
        if (params.checkedPaths.has(full)) continue
        try {
          const st = await stat(full)
          if (!st.isFile() || st.size <= 0 || st.size > params.maxFileBytes) continue
          if (st.mtimeMs < params.minMtimeMs || st.mtimeMs > params.maxMtimeMs) continue
          results.push({ provider: params.provider, path: full, mtimeMs: st.mtimeMs, size: st.size })
        } catch {
          // ignore vanished/unreadable files
        }
      }
    }
  }
  await walk(params.dir, 0)
  return results
}

export class UsageTracker {
  private readonly orcaAppDataDir: string
  private readonly orcaBotsDir: string
  private readonly claudeConfigDir: string
  private readonly codexHomeDir: string
  private readonly agySessionsDir: string
  private readonly maxDepth: number
  private readonly maxNodes: number
  private readonly maxRecentSessionsQuery: number
  private readonly maxCandidateSessions: number
  private readonly maxFallbackFiles: number
  private readonly maxFallbackFileBytes: number
  private readonly sessionCacheTtlMs: number
  private readonly now: () => number
  private readonly log: (msg: string) => void
  private readonly runLimited: <T>(fn: () => Promise<T>) => Promise<T>

  private sessionMetaCache = new Map<string, { meta: AgentSessionMeta | null; loadedAt: number }>()
  private recentSessionsCache: { loadedAt: number; minUpdatedAt: number; sessions: AgentSessionMeta[] } | null = null
  private botDirByNameCache: { loadedAt: number; map: Map<string, { dirName: string; agent?: string }> } | null = null
  private nativePathCache = new Map<string, string | null>()

  constructor(opts: UsageTrackerOptions = {}) {
    this.orcaAppDataDir = opts.orcaAppDataDir ?? defaultOrcaAppDataDir()
    this.orcaBotsDir = opts.orcaBotsDir ?? join(homedir(), '.orca', 'bots')
    this.claudeConfigDir = opts.claudeConfigDir ?? join(homedir(), '.claude')
    this.codexHomeDir = opts.codexHomeDir ?? join(homedir(), '.codex')
    this.agySessionsDir = opts.agySessionsDir ?? join(this.orcaAppDataDir, 'agy-sessions')
    this.maxDepth = Math.max(1, opts.maxDepth ?? DEFAULT_MAX_DEPTH)
    this.maxNodes = Math.max(1, opts.maxNodes ?? DEFAULT_MAX_NODES)
    this.maxRecentSessionsQuery = Math.max(1, opts.maxRecentSessionsQuery ?? DEFAULT_MAX_RECENT_SESSIONS_QUERY)
    this.maxCandidateSessions = Math.max(1, opts.maxCandidateSessions ?? DEFAULT_MAX_CANDIDATE_SESSIONS)
    this.maxFallbackFiles = Math.max(0, opts.maxFallbackFiles ?? DEFAULT_MAX_FALLBACK_FILES)
    this.maxFallbackFileBytes = Math.max(1, opts.maxFallbackFileBytes ?? DEFAULT_MAX_FALLBACK_FILE_BYTES)
    this.sessionCacheTtlMs = Math.max(1_000, opts.sessionCacheTtlMs ?? INDEX_CACHE_TTL_MS)
    this.now = opts.now ?? Date.now
    this.log = opts.log ?? (() => undefined)
    this.runLimited = createSemaphore(Math.max(1, opts.concurrency ?? DEFAULT_CONCURRENCY))
  }

  clearCache(): void {
    this.sessionMetaCache.clear()
    this.recentSessionsCache = null
    this.botDirByNameCache = null
    this.nativePathCache.clear()
  }

  async attributeRequest(target: UsageAttributionTarget): Promise<RequestUsageAttribution> {
    return this.runLimited(() => this.attributeRequestInternal(target))
  }

  private async loadBotDirectoryMap(): Promise<Map<string, { dirName: string; agent?: string }>> {
    const now = this.now()
    if (this.botDirByNameCache && now - this.botDirByNameCache.loadedAt < this.sessionCacheTtlMs) {
      return this.botDirByNameCache.map
    }
    const map = new Map<string, { dirName: string; agent?: string }>()
    try {
      const bots = await discoverLocalOrcaBots({ baseDir: this.orcaBotsDir })
      for (const b of bots) {
        map.set(b.name.toLowerCase(), { dirName: b.dirName, agent: b.agent })
        map.set(b.dirName.toLowerCase(), { dirName: b.dirName, agent: b.agent })
      }
    } catch { /* ignore */ }
    this.botDirByNameCache = { loadedAt: now, map }
    return map
  }

  private cacheSessionMeta(sessionId: string, meta: AgentSessionMeta | null, loadedAt: number): void {
    if (this.sessionMetaCache.has(sessionId)) {
      this.sessionMetaCache.delete(sessionId)
    } else if (this.sessionMetaCache.size >= MAX_SESSION_META_CACHE_ENTRIES) {
      const oldest = this.sessionMetaCache.keys().next().value
      if (oldest !== undefined) this.sessionMetaCache.delete(oldest)
    }
    this.sessionMetaCache.set(sessionId, { meta, loadedAt })
  }

  private async getAgentSessionById(sessionId: string, sharedDb?: ReadOnlyDb | null): Promise<AgentSessionMeta | null> {
    const now = this.now()
    const cached = this.sessionMetaCache.get(sessionId)
    if (cached && now - cached.loadedAt < this.sessionCacheTtlMs) {
      return cached.meta
    }
    let db = sharedDb ?? null
    let openedLocally = false
    if (!db) {
      db = await openReadOnlySqlite(join(this.orcaAppDataDir, 'agent-session-domain.db'))
      openedLocally = Boolean(db)
    }
    if (!db) {
      this.cacheSessionMeta(sessionId, null, now)
      return null
    }
    try {
      const row = safeQueryGet(
        db,
        `SELECT ${AGENT_SESSION_META_SELECT} FROM agent_session_records r WHERE r.session_id = ? LIMIT 1`,
        sessionId
      )
      const meta = rowToAgentSessionMeta(row)
      this.cacheSessionMeta(sessionId, meta, now)
      return meta
    } finally {
      if (openedLocally) {
        try { db.close() } catch { /* ignore */ }
      }
    }
  }

  private async loadCandidateSessionsForTarget(target: UsageAttributionTarget): Promise<AgentSessionMeta[]> {
    const now = this.now()
    const neededMinUpdatedAt = Math.max(0, target.createdAt - CANDIDATE_WINDOW_MARGIN_MS)
    if (
      this.recentSessionsCache &&
      now - this.recentSessionsCache.loadedAt < this.sessionCacheTtlMs &&
      this.recentSessionsCache.minUpdatedAt <= neededMinUpdatedAt
    ) {
      return this.recentSessionsCache.sessions
    }

    const db = await openReadOnlySqlite(join(this.orcaAppDataDir, 'agent-session-domain.db'))
    if (!db) {
      if (!this.recentSessionsCache || now - this.recentSessionsCache.loadedAt >= this.sessionCacheTtlMs) {
        this.recentSessionsCache = { loadedAt: now, minUpdatedAt: 0, sessions: [] }
      }
      return []
    }

    const defaultRecentCutoff = Math.max(0, now - 25 * 3_600_000)
    const queryMinUpdatedAt = neededMinUpdatedAt >= defaultRecentCutoff ? defaultRecentCutoff : neededMinUpdatedAt
    const sessions: AgentSessionMeta[] = []
    try {
      const hasJournalState = Boolean(
        safeQueryGet(db, `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'journal_chat_state' LIMIT 1`)
      )
      let rows: Record<string, unknown>[]
      if (hasJournalState) {
        rows = safeQueryAll(
          db,
          `SELECT ${AGENT_SESSION_META_SELECT}
           FROM journal_chat_state j
           JOIN agent_session_records r ON r.session_id = j.session_id
           WHERE j.last_activity_at >= ?
              OR (j.last_activity_at = 0 AND (
                NOT json_valid(r.record_json)
                OR json_extract(r.record_json, '$.updatedAt') IS NULL
                OR typeof(json_extract(r.record_json, '$.updatedAt')) NOT IN ('integer', 'real')
                OR CAST(json_extract(r.record_json, '$.updatedAt') AS INTEGER) >= ?
              ))
           ORDER BY j.last_activity_at DESC
           LIMIT ?`,
          queryMinUpdatedAt,
          queryMinUpdatedAt,
          this.maxRecentSessionsQuery
        )
      } else {
        rows = safeQueryAll(
          db,
          `SELECT ${AGENT_SESSION_META_SELECT}
           FROM agent_session_records r
           WHERE json_valid(r.record_json)
             AND (
               json_extract(r.record_json, '$.updatedAt') IS NULL
               OR typeof(json_extract(r.record_json, '$.updatedAt')) NOT IN ('integer', 'real')
               OR CAST(json_extract(r.record_json, '$.updatedAt') AS INTEGER) >= ?
             )
           ORDER BY COALESCE(CAST(json_extract(r.record_json, '$.updatedAt') AS INTEGER), 0) DESC
           LIMIT ?`,
          queryMinUpdatedAt,
          this.maxRecentSessionsQuery
        )
      }

      for (const row of rows) {
        const meta = rowToAgentSessionMeta(row)
        if (!meta) continue
        sessions.push(meta)
        this.cacheSessionMeta(meta.sessionId, meta, now)
      }
    } finally {
      try { db.close() } catch { /* ignore */ }
    }

    if (
      !this.recentSessionsCache ||
      now - this.recentSessionsCache.loadedAt >= this.sessionCacheTtlMs ||
      queryMinUpdatedAt <= this.recentSessionsCache.minUpdatedAt
    ) {
      this.recentSessionsCache = { loadedAt: now, minUpdatedAt: queryMinUpdatedAt, sessions }
    }
    return sessions
  }

  private async findNativeLogForSession(meta: AgentSessionMeta, preferredDirHint?: string): Promise<string | null> {
    if (!meta.adoptedNativeId) return null
    const cacheKey = `${meta.provider}:${meta.adoptedNativeId}:${meta.accountHomePath ?? ''}`
    if (this.nativePathCache.has(cacheKey)) return this.nativePathCache.get(cacheKey) ?? null

    let found: string | null = null
    if (meta.provider === 'claude') {
      const base = join(meta.accountHomePath || this.claudeConfigDir, 'projects')
      found = await this.findClaudeFileByNativeId(base, meta.adoptedNativeId, preferredDirHint)
      if (!found && meta.accountHomePath && meta.accountHomePath !== this.claudeConfigDir) {
        found = await this.findClaudeFileByNativeId(join(this.claudeConfigDir, 'projects'), meta.adoptedNativeId, preferredDirHint)
      }
    } else if (meta.provider === 'antigravity') {
      found = await resolveAgyTranscriptPath(meta.adoptedNativeId, undefined, this.agySessionsDir)
    } else if (meta.provider === 'codex') {
      const base = join(meta.accountHomePath || this.codexHomeDir, 'sessions')
      found = await this.findCodexFileByNativeId(base, meta.adoptedNativeId)
      if (!found && meta.accountHomePath && meta.accountHomePath !== this.codexHomeDir) {
        found = await this.findCodexFileByNativeId(join(this.codexHomeDir, 'sessions'), meta.adoptedNativeId)
      }
    }

    this.nativePathCache.set(cacheKey, found)
    return found
  }

  private async findClaudeFileByNativeId(projectsDir: string, nativeId: string, dirHint?: string): Promise<string | null> {
    let dirs
    try {
      dirs = await readdir(projectsDir, { withFileTypes: true })
    } catch {
      return null
    }
    const targetName = `${nativeId}.jsonl`
    const ordered = dirs.filter((d) => d.isDirectory()).sort((a, b) => {
      if (dirHint) {
        const am = a.name.includes(dirHint) ? 0 : 1
        const bm = b.name.includes(dirHint) ? 0 : 1
        if (am !== bm) return am - bm
      }
      return a.name.localeCompare(b.name)
    })
    for (const d of ordered) {
      const p = join(projectsDir, d.name, targetName)
      try {
        if ((await stat(p)).isFile()) return p
      } catch { /* continue */ }
    }
    return null
  }

  private async findCodexFileByNativeId(sessionsDir: string, nativeId: string): Promise<string | null> {
    const files = await listFilesRecursive(
      sessionsDir,
      (name) => name.endsWith('.jsonl') && name.includes(nativeId),
      5
    )
    return files[0] ?? null
  }

  private async parseProviderLog(
    provider: string,
    filePath: string,
    opts: { anchorMarker?: string; defaultModel?: string; fallbackTimeMs?: number; visitedAgyConvs?: Set<string> }
  ): Promise<ParsedTurnResult> {
    if (provider === 'claude') {
      return parseClaudeSessionLog(filePath, {
        anchorMarker: opts.anchorMarker,
        defaultModel: opts.defaultModel,
        fallbackTimeMs: opts.fallbackTimeMs,
        includeSubagents: true
      })
    }
    if (provider === 'antigravity') {
      return parseAntigravitySessionLog(filePath, {
        anchorMarker: opts.anchorMarker,
        defaultModel: opts.defaultModel,
        fallbackTimeMs: opts.fallbackTimeMs,
        agySessionsDir: this.agySessionsDir,
        visitedConvIds: opts.visitedAgyConvs,
        maxDepth: this.maxDepth
      })
    }
    if (provider === 'codex') {
      return parseCodexSessionLog(filePath, {
        anchorMarker: opts.anchorMarker,
        defaultModel: opts.defaultModel,
        fallbackTimeMs: opts.fallbackTimeMs
      })
    }
    return { found: false, turnStartMs: opts.fallbackTimeMs ?? 0, turnEndMs: opts.fallbackTimeMs ?? 0, byModel: new Map(), subagentNodes: [] }
  }

  private shouldSkipFallbackScan(target: UsageAttributionTarget, reqEnd: number): boolean {
    if (target.skipFallbackScan) return true
    if (this.maxFallbackFiles <= 0) return true
    const ageMs = this.now() - reqEnd
    if ((target.status === 'failed' || target.status === 'timeout') && ageMs >= STALE_FAILED_FALLBACK_SKIP_MS) {
      return true
    }
    if (
      typeof target.previousAttributedAt === 'number' &&
      target.previousAttributedAt >= reqEnd &&
      ageMs >= STALE_UNPERSISTED_FALLBACK_SKIP_MS
    ) {
      return true
    }
    return false
  }

  private async locatePrimaryTurn(
    target: UsageAttributionTarget,
    sessions: readonly AgentSessionMeta[],
    botDirInfo?: { dirName: string; agent?: string }
  ): Promise<{
    session: AgentSessionMeta | null
    provider: string
    filePath: string
    parsed: ParsedTurnResult
  } | null> {
    const reqEnd = Math.max(target.postedAt ?? 0, target.completedAt ?? 0, target.createdAt)
    const dirHint = botDirInfo?.dirName
    const preferredProvider = botDirInfo?.agent?.toLowerCase()
    const maxCandidateFileBytes = Math.max(this.maxFallbackFileBytes * 4, 64 * 1024 * 1024)

    // Strictly filter candidate sessions to those overlapping the request time window, then rank and cap.
    const candidates = sessions
      .filter((s) => {
        if (!s.adoptedNativeId || s.executionHostId !== 'local') return false
        const overlaps =
          (s.createdAt === 0 || s.createdAt <= reqEnd + CANDIDATE_WINDOW_MARGIN_MS) &&
          (s.updatedAt === 0 || s.updatedAt >= target.createdAt - CANDIDATE_WINDOW_MARGIN_MS)
        return overlaps
      })
      .map((s) => {
        let score = 0
        if (preferredProvider && s.provider === preferredProvider) score += 4
        if (dirHint && s.workspaceId?.includes(dirHint)) score += 6
        return { s, score }
      })
      .sort((a, b) => b.score - a.score || b.s.updatedAt - a.s.updatedAt)
      .slice(0, this.maxCandidateSessions)

    const checkedPaths = new Set<string>()
    for (const { s } of candidates) {
      const filePath = await this.findNativeLogForSession(s, dirHint)
      if (!filePath || checkedPaths.has(filePath)) continue
      checkedPaths.add(filePath)
      try {
        const st = await stat(filePath)
        if (!st.isFile() || st.size <= 0 || st.size > maxCandidateFileBytes) continue
        const text = await readFile(filePath, 'utf8')
        if (!text.includes(target.requestId)) continue
      } catch {
        continue
      }
      const parsed = await this.parseProviderLog(s.provider, filePath, {
        anchorMarker: target.requestId,
        defaultModel: s.model ?? undefined,
        fallbackTimeMs: target.createdAt
      })
      if (parsed.found) {
        return { session: s, provider: s.provider, filePath, parsed }
      }
    }

    if (this.shouldSkipFallbackScan(target, reqEnd)) {
      return null
    }

    // Bounded fallback when SQLite is absent or session isn't registered:
    // filter by stat().mtimeMs & file size first, sort newest-first, and cap scanned file count.
    const minMtimeMs = target.createdAt - FALLBACK_MTIME_BEFORE_MARGIN_MS
    const maxMtimeMs = reqEnd + FALLBACK_MTIME_AFTER_WINDOW_MS
    const [claudeFiles, agyFiles, codexFiles] = await Promise.all([
      collectBoundedFallbackFiles({
        dir: join(this.claudeConfigDir, 'projects'),
        provider: 'claude',
        predicate: (n) => n.endsWith('.jsonl'),
        maxDepth: 2,
        checkedPaths,
        minMtimeMs,
        maxMtimeMs,
        maxFileBytes: this.maxFallbackFileBytes
      }),
      collectBoundedFallbackFiles({
        dir: this.agySessionsDir,
        provider: 'antigravity',
        predicate: (n) => n === 'transcript.jsonl',
        maxDepth: 5,
        checkedPaths,
        minMtimeMs,
        maxMtimeMs,
        maxFileBytes: this.maxFallbackFileBytes
      }),
      collectBoundedFallbackFiles({
        dir: join(this.codexHomeDir, 'sessions'),
        provider: 'codex',
        predicate: (n) => n.endsWith('.jsonl'),
        maxDepth: 5,
        checkedPaths,
        minMtimeMs,
        maxMtimeMs,
        maxFileBytes: this.maxFallbackFileBytes
      })
    ])

    const fallbackFiles = [...claudeFiles, ...agyFiles, ...codexFiles]
      .sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path))
      .slice(0, this.maxFallbackFiles)

    for (const item of fallbackFiles) {
      try {
        const text = await readFile(item.path, 'utf8')
        if (!text.includes(target.requestId)) continue
      } catch {
        continue
      }
      const parsed = await this.parseProviderLog(item.provider, item.path, {
        anchorMarker: target.requestId,
        fallbackTimeMs: target.createdAt
      })
      if (parsed.found) {
        return { session: null, provider: item.provider, filePath: item.path, parsed }
      }
    }

    return null
  }

  private async traceOrchestrationDownstream(params: {
    rootSessionId: string
    rootTurnStartMs: number
    rootTurnEndMs: number
    rootHasPrevTurn: boolean
    rootNextTurnStartMs: number | null
    visitedAgyConvs: Set<string>
  }): Promise<{
    nodes: RawAttributedNode[]
    unattributedCount: number
    remoteNodes: number
    hasActiveDownstream: boolean
  }> {
    const nodes: RawAttributedNode[] = []
    let unattributedCount = 0
    let remoteNodes = 0
    let hasActiveDownstream = false

    const odb = await openReadOnlySqlite(join(this.orcaAppDataDir, 'orchestration.db'))
    if (!odb) return { nodes, unattributedCount, remoteNodes, hasActiveDownstream }

    let sessionDb: ReadOnlyDb | null = null
    let sessionDbAttempted = false
    const resolveSessionMeta = async (sid: string): Promise<AgentSessionMeta | null> => {
      const now = this.now()
      const cached = this.sessionMetaCache.get(sid)
      if (cached && now - cached.loadedAt < this.sessionCacheTtlMs) {
        return cached.meta
      }
      if (!sessionDbAttempted) {
        sessionDbAttempted = true
        sessionDb = await openReadOnlySqlite(join(this.orcaAppDataDir, 'agent-session-domain.db'))
      }
      return this.getAgentSessionById(sid, sessionDb)
    }

    try {
      const visitedSessions = new Set<string>([params.rootSessionId])
      const visitedDispatches = new Set<string>()
      const visitedMessages = new Set<string>()

      interface QueueItem extends TurnAttributionWindow {
        sessionId: string
        depth: number
      }

      const rootWin = computeTurnAttributionWindow({
        turnStartMs: params.rootTurnStartMs,
        turnEndMs: params.rootTurnEndMs,
        hasPrevTurn: params.rootHasPrevTurn,
        nextTurnStartMs: params.rootNextTurnStartMs
      })

      const queue: QueueItem[] = [
        {
          sessionId: params.rootSessionId,
          ...rootWin,
          depth: 0
        }
      ]

      while (queue.length > 0) {
        const cur = queue.shift()!
        if (cur.depth >= this.maxDepth) continue
        const handle = `${SESSION_HANDLE_PREFIX}${cur.sessionId}`

        // --- 1. Dispatched Orca Workers ---
        const dispatchCandidates = new Map<
          string,
          {
            dispatchId: string
            taskId?: string
            workerSessionId?: string
            hostScope?: string
            state?: string
            createdAtMs: number
          }
        >()

        // Path A: modern `dispatch_contexts`
        const ctxRows = safeQueryAll(
          odb,
          `SELECT id, task_id, assignee_orca_session_id, process_incarnation, host_scope, status, created_at
           FROM dispatch_contexts
           WHERE creator_orca_session_id = ? OR creator_handle = ?`,
          cur.sessionId,
          handle
        )
        for (const r of ctxRows) {
          const dispatchId = typeof r.id === 'string' ? r.id : ''
          if (!dispatchId) continue
          const createdMs = parseTimestampMs(r.created_at) ?? 0
          if (createdMs && !isTimestampInWindow(createdMs, cur)) continue
          const workerSid =
            (typeof r.assignee_orca_session_id === 'string' && r.assignee_orca_session_id.trim()) ||
            extractSessionIdFromHandle(r.process_incarnation) ||
            undefined
          dispatchCandidates.set(dispatchId, {
            dispatchId,
            taskId: typeof r.task_id === 'string' ? r.task_id : undefined,
            workerSessionId: workerSid,
            hostScope: typeof r.host_scope === 'string' ? r.host_scope : undefined,
            state: typeof r.status === 'string' ? r.status : undefined,
            createdAtMs: createdMs
          })
        }

        // Path B: `tasks` -> `message_dispatch_provenance` / `attempt_observation_facts` / `worker_dispatches`
        const taskRows = safeQueryAll(
          odb,
          `SELECT id, created_at, status FROM tasks WHERE created_by_terminal_handle = ?`,
          handle
        )
        for (const t of taskRows) {
          const taskId = typeof t.id === 'string' ? t.id : ''
          if (!taskId) continue
          const createdMs = parseTimestampMs(t.created_at) ?? 0
          if (createdMs && !isTimestampInWindow(createdMs, cur)) continue

          const linkedDispatchIds = new Set<string>()
          for (const r of safeQueryAll(odb, 'SELECT dispatch_id FROM message_dispatch_provenance WHERE task_id = ?', taskId)) {
            if (typeof r.dispatch_id === 'string' && r.dispatch_id) linkedDispatchIds.add(r.dispatch_id)
          }
          for (const r of safeQueryAll(odb, 'SELECT DISTINCT dispatch_id FROM attempt_observation_facts WHERE task_id = ?', taskId)) {
            if (typeof r.dispatch_id === 'string' && r.dispatch_id) linkedDispatchIds.add(r.dispatch_id)
          }
          for (const r of safeQueryAll(odb, 'SELECT id FROM dispatch_contexts WHERE task_id = ?', taskId)) {
            if (typeof r.id === 'string' && r.id) linkedDispatchIds.add(r.id)
          }
          for (const dispatchId of linkedDispatchIds) {
            if (!dispatchCandidates.has(dispatchId)) {
              dispatchCandidates.set(dispatchId, { dispatchId, taskId, createdAtMs: createdMs })
            }
          }
        }

        for (const cand of dispatchCandidates.values()) {
          if (visitedDispatches.has(cand.dispatchId)) continue
          visitedDispatches.add(cand.dispatchId)

          let workerSid = cand.workerSessionId
          let hostScope = cand.hostScope
          let dispatchState = cand.state

          // Enrich from worker_dispatches / worker_terminal_resources / worker_terminal_archives
          const wd = safeQueryAll(odb, 'SELECT state, agent_terminal_handle FROM worker_dispatches WHERE dispatch_id = ? LIMIT 1', cand.dispatchId)[0]
          if (wd) {
            if (typeof wd.state === 'string') dispatchState = wd.state
            if (!workerSid) workerSid = extractSessionIdFromHandle(wd.agent_terminal_handle) ?? undefined
          }
          if (dispatchState === 'starting' || dispatchState === 'ready' || dispatchState === 'dispatched' || dispatchState === 'pending') {
            hasActiveDownstream = true
          }

          const wtrRows = safeQueryAll(
            odb,
            `SELECT process_incarnation, host_scope, terminal_handle
             FROM worker_terminal_resources
             WHERE origin_dispatch_id = ? OR owner_dispatch_id = ?`,
            cand.dispatchId,
            cand.dispatchId
          )
          for (const wtr of wtrRows) {
            if (!workerSid) workerSid = extractSessionIdFromHandle(wtr.process_incarnation) ?? extractSessionIdFromHandle(wtr.terminal_handle) ?? undefined
            if (!hostScope && typeof wtr.host_scope === 'string') hostScope = wtr.host_scope
          }

          if (!workerSid) {
            const wtaRows = safeQueryAll(odb, 'SELECT content FROM worker_terminal_archives WHERE dispatch_id = ?', cand.dispatchId)
            for (const wta of wtaRows) {
              if (typeof wta.content === 'string') {
                const m = wta.content.match(/structured:([0-9a-f-]{8,})/i)
                if (m?.[1]) { workerSid = m[1]; break }
              }
            }
          }

          const workerMeta = workerSid ? await resolveSessionMeta(workerSid) : null
          const isRemote = isRemoteHostScope(hostScope) || Boolean(workerMeta && workerMeta.executionHostId !== 'local')

          if (isRemote) {
            remoteNodes++
            unattributedCount++
            nodes.push({
              role: 'worker',
              name: `remote-worker:${cand.dispatchId.slice(0, 10)}`,
              sessionId: workerSid,
              byModel: new Map(),
              isRemote: true,
              unattributed: true
            })
            continue
          }

          if (!workerSid || visitedSessions.has(workerSid)) {
            if (!workerSid) {
              unattributedCount++
              nodes.push({
                role: 'worker',
                name: `worker:${cand.dispatchId.slice(0, 10)}`,
                byModel: new Map(),
                unattributed: true
              })
            }
            continue
          }

          visitedSessions.add(workerSid)
          const logPath = workerMeta ? await this.findNativeLogForSession(workerMeta) : null
          if (!workerMeta || !logPath) {
            unattributedCount++
            nodes.push({
              role: 'worker',
              name: `worker:${workerSid.slice(0, 8)}`,
              provider: workerMeta?.provider,
              sessionId: workerSid,
              byModel: new Map(),
              unattributed: true
            })
            // Still recurse in case worker dispatched further local workers
            queue.push({
              sessionId: workerSid,
              windowStartMs: Math.max(0, (cand.createdAtMs || cur.windowStartMs) - FIRST_TURN_LEFT_TOLERANCE_MS),
              windowEndMs: this.now() + LAST_TURN_RIGHT_TOLERANCE_MS,
              strictUpperBound: false,
              depth: cur.depth + 1
            })
            continue
          }

          const parsed = await this.parseProviderLog(workerMeta.provider, logPath, {
            defaultModel: workerMeta.model ?? undefined,
            fallbackTimeMs: cand.createdAtMs || workerMeta.createdAt,
            visitedAgyConvs: params.visitedAgyConvs
          })
          nodes.push({
            role: 'worker',
            name: `worker:${workerSid.slice(0, 8)}`,
            provider: workerMeta.provider,
            sessionId: workerSid,
            byModel: parsed.byModel
          })
          for (const sub of parsed.subagentNodes) nodes.push(sub)

          queue.push({
            sessionId: workerSid,
            windowStartMs: Math.max(0, (parsed.turnStartMs || cand.createdAtMs || cur.windowStartMs) - FIRST_TURN_LEFT_TOLERANCE_MS),
            windowEndMs: Math.max(parsed.turnEndMs || 0, this.now()) + LAST_TURN_RIGHT_TOLERANCE_MS,
            strictUpperBound: false,
            depth: cur.depth + 1
          })
        }

        // Path C: explicit `remote_dispatches` table
        const remoteRows = safeQueryAll(
          odb,
          `SELECT dispatch_id, environment_id, created_at FROM remote_dispatches
           WHERE creator_orca_session_id = ? OR creator_handle = ?`,
          cur.sessionId,
          handle
        )
        for (const rr of remoteRows) {
          const dispatchId = typeof rr.dispatch_id === 'string' ? rr.dispatch_id : ''
          if (!dispatchId || visitedDispatches.has(dispatchId)) continue
          const createdMs = parseTimestampMs(rr.created_at) ?? 0
          if (createdMs && !isTimestampInWindow(createdMs, cur)) continue
          visitedDispatches.add(dispatchId)
          remoteNodes++
          unattributedCount++
          nodes.push({
            role: 'worker',
            name: `remote:${dispatchId.slice(0, 10)}`,
            byModel: new Map(),
            isRemote: true,
            unattributed: true
          })
        }

        // --- 2. Handoff / Question to Other Bots ---
        const msgRows = safeQueryAll(
          odb,
          `SELECT id, type, to_handle, created_at
           FROM messages
           WHERE from_handle = ? AND type IN ('handoff', 'question')`,
          handle
        )
        for (const msg of msgRows) {
          const msgId = typeof msg.id === 'string' ? msg.id : ''
          if (!msgId || visitedMessages.has(msgId)) continue
          const createdMs = parseTimestampMs(msg.created_at) ?? 0
          if (createdMs && !isTimestampInWindow(createdMs, cur)) continue
          visitedMessages.add(msgId)

          const targetSid = extractSessionIdFromHandle(msg.to_handle)
          const role: UsageNodeRole = msg.type === 'question' ? 'question' : 'handoff'
          if (!targetSid) continue

          const targetMeta = await resolveSessionMeta(targetSid)
          if (targetMeta && targetMeta.executionHostId !== 'local') {
            remoteNodes++
            unattributedCount++
            nodes.push({
              role,
              name: `remote-${role}:${targetSid.slice(0, 8)}`,
              sessionId: targetSid,
              byModel: new Map(),
              isRemote: true,
              unattributed: true
            })
            continue
          }

          if (visitedSessions.has(targetSid)) continue
          visitedSessions.add(targetSid)

          const logPath = targetMeta ? await this.findNativeLogForSession(targetMeta) : null
          if (!targetMeta || !logPath) {
            unattributedCount++
            nodes.push({
              role,
              name: `${role}:${targetSid.slice(0, 8)}`,
              provider: targetMeta?.provider,
              sessionId: targetSid,
              byModel: new Map(),
              unattributed: true
            })
            queue.push({
              sessionId: targetSid,
              windowStartMs: Math.max(0, (createdMs || cur.windowStartMs) - FIRST_TURN_LEFT_TOLERANCE_MS),
              windowEndMs: this.now() + LAST_TURN_RIGHT_TOLERANCE_MS,
              strictUpperBound: false,
              depth: cur.depth + 1
            })
            continue
          }

          // If target session was reused from earlier chat, slice by msgId; if freshly created for this message, count full session.
          const isFreshSession = targetMeta.createdAt > 0 && createdMs > 0 && Math.abs(targetMeta.createdAt - createdMs) <= 120_000
          let parsed: ParsedTurnResult
          if (isFreshSession) {
            parsed = await this.parseProviderLog(targetMeta.provider, logPath, {
              defaultModel: targetMeta.model ?? undefined,
              fallbackTimeMs: createdMs,
              visitedAgyConvs: params.visitedAgyConvs
            })
          } else {
            parsed = await this.parseProviderLog(targetMeta.provider, logPath, {
              anchorMarker: msgId,
              defaultModel: targetMeta.model ?? undefined,
              fallbackTimeMs: createdMs,
              visitedAgyConvs: params.visitedAgyConvs
            })
            if (!parsed.found) {
              // Do not overcount a multi-turn reused session when msgId wasn't found.
              unattributedCount++
              nodes.push({
                role,
                name: `${role}:${targetSid.slice(0, 8)}`,
                provider: targetMeta.provider,
                sessionId: targetSid,
                byModel: new Map(),
                unattributed: true
              })
              continue
            }
          }

          nodes.push({
            role,
            name: `${role}:${targetSid.slice(0, 8)}`,
            provider: targetMeta.provider,
            sessionId: targetSid,
            byModel: parsed.byModel
          })
          for (const sub of parsed.subagentNodes) nodes.push(sub)

          const downstreamWin = computeTurnAttributionWindow({
            turnStartMs: parsed.turnStartMs || createdMs || cur.windowStartMs,
            turnEndMs: Math.max(parsed.turnEndMs || createdMs || 0, createdMs),
            hasPrevTurn: !isFreshSession && Boolean(parsed.hasPrevTurn),
            nextTurnStartMs: !isFreshSession ? (parsed.nextTurnStartMs ?? null) : null
          })
          queue.push({
            sessionId: targetSid,
            ...downstreamWin,
            depth: cur.depth + 1
          })
        }
      }
    } catch (err) {
      this.log(`orchestration trace skipped: ${errText(err)}`)
    } finally {
      try { odb.close() } catch { /* ignore */ }
      if (sessionDb) {
        try { (sessionDb as ReadOnlyDb).close() } catch { /* ignore */ }
      }
    }

    return { nodes, unattributedCount, remoteNodes, hasActiveDownstream }
  }

  private async attributeRequestInternal(target: UsageAttributionTarget): Promise<RequestUsageAttribution> {
    const attributedAt = this.now()
    const [botDirMap, candidateSessions] = await Promise.all([
      this.loadBotDirectoryMap(),
      this.loadCandidateSessionsForTarget(target)
    ])
    const botDirInfo = botDirMap.get(target.targetBot.trim().toLowerCase())

    const primaryMatch = await this.locatePrimaryTurn(target, candidateSessions, botDirInfo)
    if (!primaryMatch) {
      return {
        primary: emptyTokenCounts(),
        downstream: emptyTokenCounts(),
        total: emptyTokenCounts(),
        byModel: [],
        nodes: [],
        costUsd: 0,
        pricingVersion: PRICING_TABLE_VERSION,
        attributedAt,
        status: 'pending'
      }
    }

    const visitedAgyConvs = new Set<string>()
    if (primaryMatch.provider === 'antigravity' && primaryMatch.session?.adoptedNativeId) {
      visitedAgyConvs.add(primaryMatch.session.adoptedNativeId)
    }

    const rawNodes: RawAttributedNode[] = [
      {
        role: 'primary',
        name: target.targetBot,
        provider: primaryMatch.provider,
        sessionId: primaryMatch.session?.sessionId,
        byModel: primaryMatch.parsed.byModel
      },
      ...primaryMatch.parsed.subagentNodes
    ]

    let unattributedCount = 0
    let remoteNodes = 0
    let hasActiveDownstream = false

    if (primaryMatch.session?.sessionId) {
      const orch = await this.traceOrchestrationDownstream({
        rootSessionId: primaryMatch.session.sessionId,
        rootTurnStartMs: primaryMatch.parsed.turnStartMs || target.createdAt,
        rootTurnEndMs: primaryMatch.parsed.turnEndMs || target.completedAt || target.postedAt || attributedAt,
        rootHasPrevTurn: Boolean(primaryMatch.parsed.hasPrevTurn),
        rootNextTurnStartMs: primaryMatch.parsed.nextTurnStartMs ?? null,
        visitedAgyConvs
      })
      rawNodes.push(...orch.nodes)
      unattributedCount += orch.unattributedCount
      remoteNodes += orch.remoteNodes
      hasActiveDownstream = orch.hasActiveDownstream
    }

    const primaryTokens = sumModelMap(primaryMatch.parsed.byModel)
    const downstreamByModel = new Map<string, TokenCounts>()
    const totalByModel = new Map<string, TokenCounts>()
    mergeModelMaps(totalByModel, primaryMatch.parsed.byModel)

    for (let i = 1; i < rawNodes.length; i++) {
      mergeModelMaps(downstreamByModel, rawNodes[i].byModel)
      mergeModelMaps(totalByModel, rawNodes[i].byModel)
    }

    const downstreamTokens = sumModelMap(downstreamByModel)
    const totalTokens = addTokenCounts(primaryTokens, downstreamTokens)

    let pricedCostSum = 0
    let pricedCount = 0
    let unpricedTokens = 0
    let hasUnpricedModels = false

    const byModel: ModelUsageEntry[] = Array.from(totalByModel.entries())
      .map(([model, tokens]) => {
        const est = estimateModelCost(model, tokens)
        if (est.pricingStatus === 'priced' && est.costUsd !== null) {
          pricedCostSum += est.costUsd
          pricedCount++
        } else {
          hasUnpricedModels = true
          unpricedTokens += tokens.total
        }
        return {
          model: est.canonicalModel ?? est.normalizedModel,
          tokens,
          costUsd: est.costUsd,
          pricingStatus: est.pricingStatus
        }
      })
      .sort((a, b) => b.tokens.total - a.tokens.total || a.model.localeCompare(b.model))

    const summarizedNodes: UsageNodeSummary[] = rawNodes.slice(0, this.maxNodes).map((node) => {
      const tokens = sumModelMap(node.byModel)
      let nodeCost = 0
      let nodeHasPriced = false
      let nodeHasUnpriced = false
      let dominantModel: string | undefined
      let dominantTokens = -1

      for (const [m, t] of node.byModel.entries()) {
        if (t.total > dominantTokens) {
          dominantTokens = t.total
          dominantModel = m
        }
        const est = estimateModelCost(m, t)
        if (est.pricingStatus === 'priced' && est.costUsd !== null) {
          nodeCost += est.costUsd
          nodeHasPriced = true
        } else {
          nodeHasUnpriced = true
        }
      }

      const pricingStatus = nodeHasUnpriced && !nodeHasPriced ? 'unpriced' : nodeHasPriced ? 'priced' : 'priced'
      return {
        role: node.role,
        name: node.name,
        ...(node.provider ? { provider: node.provider } : {}),
        ...(dominantModel ? { model: dominantModel } : {}),
        ...(node.sessionId ? { sessionId: node.sessionId } : {}),
        tokens,
        costUsd: nodeHasPriced ? Math.round(nodeCost * 1_000_000) / 1_000_000 : nodeHasUnpriced ? null : 0,
        pricingStatus,
        ...(node.isRemote ? { isRemote: true } : {}),
        ...(node.unattributed ? { unattributed: true } : {})
      }
    })

    const costUsd =
      totalTokens.total === 0
        ? 0
        : pricedCount > 0
          ? Math.round(pricedCostSum * 1_000_000) / 1_000_000
          : null

    const isTerminal = target.status === 'posted' || target.status === 'completed' || target.status === 'failed' || target.status === 'timeout'
    const settledAgeMs = isTerminal ? attributedAt - (target.postedAt ?? target.completedAt ?? target.createdAt) : 0
    const status: RequestUsageAttribution['status'] =
      !isTerminal || hasActiveDownstream || unattributedCount > 0 || (rawNodes.length > 1 && settledAgeMs < 10 * 60_000)
        ? 'partial'
        : 'final'

    return {
      primary: primaryTokens,
      downstream: downstreamTokens,
      total: totalTokens,
      byModel,
      nodes: summarizedNodes,
      costUsd,
      ...(hasUnpricedModels ? { hasUnpricedModels: true, unpricedTokens } : {}),
      pricingVersion: PRICING_TABLE_VERSION,
      ...(unattributedCount > 0 ? { unattributedCount } : {}),
      ...(remoteNodes > 0 ? { remoteNodes } : {}),
      attributedAt,
      status
    }
  }
}

export { REQ_ID_RE, UUID_RE }
