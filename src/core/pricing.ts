// Official model pricing catalog (USD per 1M tokens) and pure token/cost utilities.
// Zero Node built-ins so both worker and declarative panel can import safely.
import type { ModelUsageEntry, PricingStatus, RequestUsageAttribution, TokenCounts } from '../types'

export const PRICING_TABLE_VERSION = '2026-12-official-usd'
export const PRICING_CURRENCY = 'USD' as const

export interface ModelPriceEntry {
  canonical: string
  provider: 'anthropic' | 'openai' | 'google'
  /** USD per 1M non-cached input tokens */
  input: number
  /** USD per 1M output tokens */
  output: number
  /** USD per 1M cached input read tokens */
  cacheRead: number
  /** USD per 1M 5-minute ephemeral cache write tokens (defaults to input) */
  cacheWrite5m?: number
  /** USD per 1M 1-hour ephemeral cache write tokens (defaults to cacheWrite5m ?? input) */
  cacheWrite1h?: number
}

export interface CostEstimateResult {
  normalizedModel: string
  canonicalModel: string | null
  pricingStatus: PricingStatus
  costUsd: number | null
}

/**
 * Official public API pricing table (USD / 1M tokens).
 * Unreleased/internal preview codenames intentionally omitted so they degrade to `unpriced` (`costUsd: null`).
 */
export const OFFICIAL_MODEL_PRICING: Readonly<Record<string, ModelPriceEntry>> = {
  // --- Anthropic Claude ---
  'claude-opus-5-5': {
    canonical: 'claude-opus-5-5',
    provider: 'anthropic',
    input: 4.0,
    output: 20.0,
    cacheRead: 0.4,
    cacheWrite5m: 5.0,
    cacheWrite1h: 8.0
  },
  'claude-opus-5': {
    canonical: 'claude-opus-5',
    provider: 'anthropic',
    input: 5.0,
    output: 25.0,
    cacheRead: 0.5,
    cacheWrite5m: 6.25,
    cacheWrite1h: 10.0
  },
  'claude-opus-4-8': {
    canonical: 'claude-opus-4-8',
    provider: 'anthropic',
    input: 5.0,
    output: 25.0,
    cacheRead: 0.5,
    cacheWrite5m: 6.25,
    cacheWrite1h: 10.0
  },
  'claude-opus-4-7': {
    canonical: 'claude-opus-4-7',
    provider: 'anthropic',
    input: 5.0,
    output: 25.0,
    cacheRead: 0.5,
    cacheWrite5m: 6.25,
    cacheWrite1h: 10.0
  },
  'claude-opus-4-6': {
    canonical: 'claude-opus-4-6',
    provider: 'anthropic',
    input: 5.0,
    output: 25.0,
    cacheRead: 0.5,
    cacheWrite5m: 6.25,
    cacheWrite1h: 10.0
  },
  'claude-opus-4-5': {
    canonical: 'claude-opus-4-5',
    provider: 'anthropic',
    input: 5.0,
    output: 25.0,
    cacheRead: 0.5,
    cacheWrite5m: 6.25,
    cacheWrite1h: 10.0
  },
  'claude-opus-4-1': {
    canonical: 'claude-opus-4-1',
    provider: 'anthropic',
    input: 15.0,
    output: 75.0,
    cacheRead: 1.5,
    cacheWrite5m: 18.75,
    cacheWrite1h: 30.0
  },
  'claude-opus-4': {
    canonical: 'claude-opus-4',
    provider: 'anthropic',
    input: 15.0,
    output: 75.0,
    cacheRead: 1.5,
    cacheWrite5m: 18.75,
    cacheWrite1h: 30.0
  },
  'claude-sonnet-5-5': {
    canonical: 'claude-sonnet-5-5',
    provider: 'anthropic',
    input: 2.0,
    output: 10.0,
    cacheRead: 0.2,
    cacheWrite5m: 2.5,
    cacheWrite1h: 4.0
  },
  'claude-sonnet-5': {
    canonical: 'claude-sonnet-5',
    provider: 'anthropic',
    input: 2.0,
    output: 10.0,
    cacheRead: 0.2,
    cacheWrite5m: 2.5,
    cacheWrite1h: 4.0
  },
  'claude-sonnet-4-6': {
    canonical: 'claude-sonnet-4-6',
    provider: 'anthropic',
    input: 3.0,
    output: 15.0,
    cacheRead: 0.3,
    cacheWrite5m: 3.75,
    cacheWrite1h: 6.0
  },
  'claude-sonnet-4-5': {
    canonical: 'claude-sonnet-4-5',
    provider: 'anthropic',
    input: 3.0,
    output: 15.0,
    cacheRead: 0.3,
    cacheWrite5m: 3.75,
    cacheWrite1h: 6.0
  },
  'claude-sonnet-4': {
    canonical: 'claude-sonnet-4',
    provider: 'anthropic',
    input: 3.0,
    output: 15.0,
    cacheRead: 0.3,
    cacheWrite5m: 3.75,
    cacheWrite1h: 6.0
  },
  'claude-sonnet-3-7': {
    canonical: 'claude-sonnet-3-7',
    provider: 'anthropic',
    input: 3.0,
    output: 15.0,
    cacheRead: 0.3,
    cacheWrite5m: 3.75,
    cacheWrite1h: 6.0
  },
  'claude-sonnet-3-5': {
    canonical: 'claude-sonnet-3-5',
    provider: 'anthropic',
    input: 3.0,
    output: 15.0,
    cacheRead: 0.3,
    cacheWrite5m: 3.75,
    cacheWrite1h: 6.0
  },
  'claude-haiku-5-5': {
    canonical: 'claude-haiku-5-5',
    provider: 'anthropic',
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite5m: 0.125,
    cacheWrite1h: 0.2
  },
  'claude-haiku-4-5': {
    canonical: 'claude-haiku-4-5',
    provider: 'anthropic',
    input: 1.0,
    output: 5.0,
    cacheRead: 0.1,
    cacheWrite5m: 1.25,
    cacheWrite1h: 2.0
  },
  'claude-haiku-3-5': {
    canonical: 'claude-haiku-3-5',
    provider: 'anthropic',
    input: 0.8,
    output: 4.0,
    cacheRead: 0.08,
    cacheWrite5m: 1.0,
    cacheWrite1h: 1.6
  },

  // --- OpenAI ---
  'gpt-4.1': {
    canonical: 'gpt-4.1',
    provider: 'openai',
    input: 2.0,
    output: 8.0,
    cacheRead: 0.5
  },
  'gpt-4.1-mini': {
    canonical: 'gpt-4.1-mini',
    provider: 'openai',
    input: 0.4,
    output: 1.6,
    cacheRead: 0.1
  },
  'gpt-4.1-nano': {
    canonical: 'gpt-4.1-nano',
    provider: 'openai',
    input: 0.1,
    output: 0.4,
    cacheRead: 0.025
  },
  'gpt-5': {
    canonical: 'gpt-5',
    provider: 'openai',
    input: 1.25,
    output: 10.0,
    cacheRead: 0.125
  },
  'gpt-5-mini': {
    canonical: 'gpt-5-mini',
    provider: 'openai',
    input: 0.25,
    output: 2.0,
    cacheRead: 0.025
  },
  'gpt-5-nano': {
    canonical: 'gpt-5-nano',
    provider: 'openai',
    input: 0.05,
    output: 0.4,
    cacheRead: 0.005
  },
  'gpt-5.1': {
    canonical: 'gpt-5.1',
    provider: 'openai',
    input: 1.25,
    output: 10.0,
    cacheRead: 0.125
  },
  'gpt-5.2': {
    canonical: 'gpt-5.2',
    provider: 'openai',
    input: 1.75,
    output: 14.0,
    cacheRead: 0.175
  },
  'gpt-5.3': {
    canonical: 'gpt-5.3',
    provider: 'openai',
    input: 1.75,
    output: 14.0,
    cacheRead: 0.175
  },
  'gpt-5.4': {
    canonical: 'gpt-5.4',
    provider: 'openai',
    input: 2.5,
    output: 15.0,
    cacheRead: 0.25
  },
  'gpt-5.4-mini': {
    canonical: 'gpt-5.4-mini',
    provider: 'openai',
    input: 0.75,
    output: 4.5,
    cacheRead: 0.075
  },
  'gpt-5.4-nano': {
    canonical: 'gpt-5.4-nano',
    provider: 'openai',
    input: 0.2,
    output: 1.25,
    cacheRead: 0.02
  },
  'gpt-5.5-pro': {
    canonical: 'gpt-5.5-pro',
    provider: 'openai',
    input: 30.0,
    output: 180.0,
    cacheRead: 3.0
  },
  o3: {
    canonical: 'o3',
    provider: 'openai',
    input: 2.0,
    output: 8.0,
    cacheRead: 0.5
  },
  'o3-mini': {
    canonical: 'o3-mini',
    provider: 'openai',
    input: 1.1,
    output: 4.4,
    cacheRead: 0.275
  },
  'o4-mini': {
    canonical: 'o4-mini',
    provider: 'openai',
    input: 1.1,
    output: 4.4,
    cacheRead: 0.275
  },

  // --- Google Gemini ---
  'gemini-4-neon': {
    canonical: 'gemini-4-neon',
    provider: 'google',
    input: 3.0,
    output: 15.0,
    cacheRead: 0.15
  },
  'gemini-4-carbon': {
    canonical: 'gemini-4-carbon',
    provider: 'google',
    input: 4.0,
    output: 20.0,
    cacheRead: 0.2
  },
  'gemini-4-argon': {
    canonical: 'gemini-4-argon',
    provider: 'google',
    input: 4.0,
    output: 20.0,
    cacheRead: 0.2
  },
  'gemini-4-hydrogen': {
    canonical: 'gemini-4-hydrogen',
    provider: 'google',
    input: 1.5,
    output: 7.5,
    cacheRead: 0.075
  },
  'gemini-3.8-flash': {
    canonical: 'gemini-3.8-flash',
    provider: 'google',
    input: 0.75,
    output: 3.75,
    cacheRead: 0.075
  },
  'gemini-3.7-flash': {
    canonical: 'gemini-3.7-flash',
    provider: 'google',
    input: 0.75,
    output: 3.75,
    cacheRead: 0.075
  },
  'gemini-3.5-flash-lite': {
    canonical: 'gemini-3.5-flash-lite',
    provider: 'google',
    input: 0.3,
    output: 2.5,
    cacheRead: 0.03
  },
  'gemini-3.1-pro': {
    canonical: 'gemini-3.1-pro',
    provider: 'google',
    input: 2.0,
    output: 12.0,
    cacheRead: 0.2
  },
  'gemini-3.1-flash-lite': {
    canonical: 'gemini-3.1-flash-lite',
    provider: 'google',
    input: 0.25,
    output: 1.5,
    cacheRead: 0.025
  },
  'gemini-2.5-pro': {
    canonical: 'gemini-2.5-pro',
    provider: 'google',
    input: 1.25,
    output: 10.0,
    cacheRead: 0.125
  },
  'gemini-2.5-flash': {
    canonical: 'gemini-2.5-flash',
    provider: 'google',
    input: 0.3,
    output: 2.5,
    cacheRead: 0.03
  },
  'gemini-2.5-flash-lite': {
    canonical: 'gemini-2.5-flash-lite',
    provider: 'google',
    input: 0.1,
    output: 0.4,
    cacheRead: 0.01
  },
  'gemini-3-pro': {
    canonical: 'gemini-3-pro',
    provider: 'google',
    input: 2.0,
    output: 12.0,
    cacheRead: 0.2
  },
  'gemini-3-flash': {
    canonical: 'gemini-3-flash',
    provider: 'google',
    input: 0.5,
    output: 3.0,
    cacheRead: 0.05
  }
}

const KNOWN_PREFIXES = [
  'linkyrouter-ccmax/',
  'linkyrouter-codex/',
  'linkyrouter/',
  'anthropic/',
  'openai/',
  'google/',
  'vertex/',
  'vertex_ai/',
  'bedrock/',
  'azure/',
  'openrouter/',
  'models/',
  'publishers/anthropic/models/',
  'publishers/google/models/'
] as const

const MODEL_ALIASES: Readonly<Record<string, string>> = {
  // OpenAI codex / chat aliases
  'gpt-5-codex': 'gpt-5',
  'gpt-5-chat': 'gpt-5',
  'gpt-5.1-codex': 'gpt-5.1',
  'gpt-5.1-codex-max': 'gpt-5.1',
  'gpt-5.1-codex-mini': 'gpt-5-mini',
  'gpt-5.2-codex': 'gpt-5.2',
  'gpt-5.3-codex': 'gpt-5.3',
  'gpt-5.4-codex': 'gpt-5.4',

  // Google Gemini version aliases
  'gemini-2.5-pro-exp': 'gemini-2.5-pro',
  'gemini-3.0-pro': 'gemini-3-pro',
  'gemini-3.0-flash': 'gemini-3-flash'
}

export function normalizeModelName(raw: string): string {
  let s = raw.trim().toLowerCase()
  if (!s) return ''

  // Strip known provider/router prefixes (supports nested prefixes like `openrouter/anthropic/...`).
  let changed = true
  while (changed) {
    changed = false
    for (const prefix of KNOWN_PREFIXES) {
      if (s.startsWith(prefix)) {
        s = s.slice(prefix.length)
        changed = true
      }
    }
    // Also strip arbitrary proxy prefix before a recognized family name (including bare o1/o3/o4).
    const slashIdx = s.indexOf('/')
    if (slashIdx > 0) {
      const rest = s.slice(slashIdx + 1)
      if (/^(?:(?:claude|gpt|gemini)[-.]|o[134](?:$|[-.:@]))/.test(rest)) {
        s = rest
        changed = true
      }
    }
  }

  // Strip Bedrock regional prefix (e.g. `us.anthropic.claude-sonnet-4-5-...`).
  s = s.replace(/^(?:us|eu|ap|global)\.(?:anthropic|amazon)\./, '')
  s = s.replace(/^anthropic\./, '')

  // Strip tag / version / thinking suffixes (`:thinking`, `:0`, `@20250514`, `@latest`).
  s = s.replace(/:[a-z0-9._-]+$/, '')
  s = s.replace(/@[a-z0-9._-]+$/, '')

  // Strip effort suffixes (`-high`, `-medium`, `-low`, `-minimal`, `-xhigh`) first so `-preview-high` / `-20250514-high` still normalize.
  s = s.replace(/-(?:minimal|low|medium|high|xhigh)$/, '')

  // Strip trailing Bedrock/API version & date stamps (`-v1`, `-20250514`, `-2025-08-07`, `-preview-03-25`, `-exp-03-25`).
  s = s.replace(/-v\d+$/, '')
  s = s.replace(/-(?:preview|exp)-\d{2}-\d{2}$/, '')
  s = s.replace(/-\d{4}-\d{2}-\d{2}$/, '')
  s = s.replace(/-\d{8}$/, '')
  s = s.replace(/-(?:latest|preview)$/, '')

  // Claude: `claude-3-5-sonnet` / `claude-4.5-haiku` -> `claude-sonnet-3-5`; `claude-opus-4.6` -> `claude-opus-4-6`; `-4-0` -> `-4`.
  s = s.replace(/^claude-(\d+)(?:[.-](\d+))?-(opus|sonnet|haiku)/, (_m, major: string, minor: string | undefined, fam: string) =>
    `claude-${fam}-${major}${minor ? `-${minor}` : ''}`
  )
  s = s.replace(/^claude-(opus|sonnet|haiku)-(\d+)\.(\d+)/, 'claude-$1-$2-$3')
  s = s.replace(/^(claude-(?:opus|sonnet|haiku)-\d+)-0$/, '$1')

  // Gemini / GPT hyphenated versions: `gemini-3-8-flash` -> `gemini-3.8-flash`, `gpt-5-5-pro` -> `gpt-5.5-pro`.
  s = s.replace(/^(gemini|gpt)-(\d+)-(\d+)(?=-|$)/, '$1-$2.$3')

  return MODEL_ALIASES[s] ?? s
}

export function lookupModelPrice(model: string): ModelPriceEntry | null {
  const normalized = normalizeModelName(model)
  if (!normalized) return null
  if (Object.prototype.hasOwnProperty.call(OFFICIAL_MODEL_PRICING, normalized)) {
    return OFFICIAL_MODEL_PRICING[normalized]
  }
  return null
}

const cleanCount = (n: number | undefined): number =>
  typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : 0

export function emptyTokenCounts(): TokenCounts {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
}

export function makeTokenCounts(parts: {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  cacheWrite5m?: number
  cacheWrite1h?: number
  reasoning?: number
}): TokenCounts {
  const input = cleanCount(parts.input)
  const output = cleanCount(parts.output)
  const cacheRead = cleanCount(parts.cacheRead)
  const cw5m = cleanCount(parts.cacheWrite5m)
  const cw1h = cleanCount(parts.cacheWrite1h)
  const cacheWrite = Math.max(cleanCount(parts.cacheWrite), cw5m + cw1h)
  const reasoning = cleanCount(parts.reasoning)
  const total = input + output + cacheRead + cacheWrite
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(cw5m > 0 ? { cacheWrite5m: cw5m } : {}),
    ...(cw1h > 0 ? { cacheWrite1h: cw1h } : {}),
    ...(reasoning > 0 ? { reasoning } : {}),
    total
  }
}

export function addTokenCounts(a: TokenCounts, b: TokenCounts): TokenCounts {
  return makeTokenCounts({
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    cacheWrite5m: (a.cacheWrite5m ?? 0) + (b.cacheWrite5m ?? 0),
    cacheWrite1h: (a.cacheWrite1h ?? 0) + (b.cacheWrite1h ?? 0),
    reasoning: (a.reasoning ?? 0) + (b.reasoning ?? 0)
  })
}

export function estimateModelCost(model: string, tokens: TokenCounts): CostEstimateResult {
  const normalizedModel = normalizeModelName(model)
  const price = lookupModelPrice(normalizedModel)
  if (!price) {
    return {
      normalizedModel: normalizedModel || model.trim() || 'unknown',
      canonicalModel: null,
      pricingStatus: 'unpriced',
      costUsd: null
    }
  }

  const cw1h = cleanCount(tokens.cacheWrite1h)
  const cw5m =
    tokens.cacheWrite5m !== undefined
      ? cleanCount(tokens.cacheWrite5m)
      : Math.max(0, cleanCount(tokens.cacheWrite) - cw1h)
  const cwRemainder = Math.max(0, cleanCount(tokens.cacheWrite) - cw5m - cw1h)

  const rate5m = price.cacheWrite5m ?? price.input
  const rate1h = price.cacheWrite1h ?? rate5m

  const rawUsd =
    (cleanCount(tokens.input) * price.input +
      cleanCount(tokens.output) * price.output +
      cleanCount(tokens.cacheRead) * price.cacheRead +
      (cw5m + cwRemainder) * rate5m +
      cw1h * rate1h) /
    1_000_000

  return {
    normalizedModel,
    canonicalModel: price.canonical,
    pricingStatus: 'priced',
    costUsd: Math.round(rawUsd * 1_000_000) / 1_000_000
  }
}

const roundUsd = (usd: number): number => Math.round(usd * 1_000_000) / 1_000_000

/**
 * Re-prices a stored attribution against the current table (no log re-scan), so models that were
 * `unpriced` under an older table pick up their official price. Returns null when no cost changes.
 */
export function repriceUsage(usage: RequestUsageAttribution): RequestUsageAttribution | null {
  if (usage.pricingVersion === PRICING_TABLE_VERSION) return null
  let changed = false
  let pricedSum = 0
  let pricedCount = 0
  let unpricedTokens = 0
  // Rows that now normalize to the same canonical model are merged into one.
  const merged = new Map<string, { tokens: TokenCounts; prev: ModelUsageEntry[] }>()
  for (const m of usage.byModel) {
    const key = estimateModelCost(m.model, m.tokens).canonicalModel ?? m.model
    const cur = merged.get(key)
    if (cur) {
      cur.tokens = addTokenCounts(cur.tokens, m.tokens)
      cur.prev.push(m)
    } else {
      merged.set(key, { tokens: m.tokens, prev: [m] })
    }
  }
  if (merged.size !== usage.byModel.length) changed = true
  const byModel: ModelUsageEntry[] = Array.from(merged, ([model, { tokens, prev }]) => {
    const est = estimateModelCost(model, tokens)
    if (prev.length === 1 && (prev[0].costUsd !== est.costUsd || prev[0].pricingStatus !== est.pricingStatus)) changed = true
    if (est.costUsd !== null) {
      pricedSum += est.costUsd
      pricedCount++
    } else {
      unpricedTokens += tokens.total
    }
    return { model, tokens, costUsd: est.costUsd, pricingStatus: est.pricingStatus }
  }).sort((a, b) => b.tokens.total - a.tokens.total || a.model.localeCompare(b.model))
  if (!changed) return null
  // ponytail: a node keeps only its dominant model, so an all-unpriced node is re-priced as that model.
  const nodes = usage.nodes?.map((n) => {
    if (n.pricingStatus !== 'unpriced' || !n.model) return n
    const est = estimateModelCost(n.model, n.tokens)
    return est.costUsd === null ? n : { ...n, costUsd: est.costUsd, pricingStatus: est.pricingStatus }
  })
  const { hasUnpricedModels: _h, unpricedTokens: _u, ...rest } = usage
  return {
    ...rest,
    byModel,
    ...(nodes ? { nodes } : {}),
    costUsd: usage.total.total === 0 ? 0 : pricedCount > 0 ? roundUsd(pricedSum) : null,
    ...(unpricedTokens > 0 ? { hasUnpricedModels: true, unpricedTokens } : {}),
    pricingVersion: PRICING_TABLE_VERSION
  }
}

export function formatTokenCount(n: number): string {
  const v = Math.max(0, Math.round(Number.isFinite(n) ? n : 0))
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 1 : 2)}M`
  if (v >= 1_000) return `${(v / 1_000).toFixed(v >= 100_000 ? 0 : 1)}K`
  return String(v)
}

export function formatCostUsd(costUsd: number | null | undefined, hasUnpriced = false): string {
  if (costUsd === null || costUsd === undefined || !Number.isFinite(costUsd)) return '—'
  if (costUsd === 0 && hasUnpriced) return '—'
  const suffix = hasUnpriced ? '+' : ''
  if (costUsd === 0) return `$0.00${suffix}`
  if (costUsd < 0.005) return `<$0.01${suffix}`
  return `$${costUsd.toFixed(2)}${suffix}`
}
