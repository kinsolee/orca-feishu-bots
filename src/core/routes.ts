// Multi-bot route parsing, known webhook lookup, and webhook URL masking. Pure module (no Node built-ins).
import type { BotProfile, BotRouteEntry, BotRouteSummary, KnownWebhookBotInfo } from '../types'

/**
 * Valid Orca Bot name: non-empty, does not start with `#`, does not contain `=` or control/newline chars.
 * Spaces inside names (e.g. "Issue 管家", "Codex 账号池管家") are permitted to match real local Orca Bots.
 */
export const VALID_BOT_NAME_RE = /^(?!#)[^\r\n\x00-\x1f=]+$/

export function isValidBotName(raw: string): boolean {
  const trimmed = raw.trim()
  return trimmed.length > 0 && VALID_BOT_NAME_RE.test(trimmed)
}

/** Masks a webhook URL to protocol + host only so secrets/tokens are never echoed. */
export function maskWebhookUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  try {
    const u = new URL(trimmed)
    return `${u.protocol}//${u.host}/…`
  } catch {
    return 'configured'
  }
}

export function parseExtraBotRoutes(raw: string): Array<{ name: string; webhookUrl: string }> {
  const trimmed = raw.trim()
  if (!trimmed) return []

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const entries: Array<{ name: string; webhookUrl: string }> = []
        for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
          const name = key.trim()
          const url = typeof val === 'string' ? val.trim() : ''
          if (name && VALID_BOT_NAME_RE.test(name) && url) {
            entries.push({ name, webhookUrl: url })
          }
        }
        return entries
      }
    } catch {
      // Fall through to line-based format.
    }
  }

  const entries: Array<{ name: string; webhookUrl: string }> = []
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eqIndex = line.indexOf('=')
    if (eqIndex <= 0) continue
    const name = line.slice(0, eqIndex).trim()
    const webhookUrl = line.slice(eqIndex + 1).trim()
    if (name && VALID_BOT_NAME_RE.test(name) && webhookUrl) {
      entries.push({ name, webhookUrl })
    }
  }
  return entries
}

export function resolveBotRoutes(params: {
  targetBot: string
  webhookUrl: string
  botRoutes: string
}): { defaultRoute: BotRouteEntry; routes: BotRouteEntry[] } {
  const defaultName = params.targetBot.trim() || 'MyBot'
  const defaultUrl = params.webhookUrl.trim()

  const byLower = new Map<string, BotRouteEntry>()
  const defaultRoute: BotRouteEntry = { name: defaultName, webhookUrl: defaultUrl, isDefault: true }
  byLower.set(defaultName.toLowerCase(), defaultRoute)

  for (const extra of parseExtraBotRoutes(params.botRoutes)) {
    const key = extra.name.toLowerCase()
    const existing = byLower.get(key)
    if (existing) {
      existing.webhookUrl = extra.webhookUrl
    } else {
      byLower.set(key, { name: extra.name, webhookUrl: extra.webhookUrl, isDefault: false })
    }
  }

  return { defaultRoute, routes: Array.from(byLower.values()) }
}

export function findBotRouteByName(
  routes: readonly BotRouteEntry[],
  candidateName: string
): BotRouteEntry | undefined {
  const target = candidateName.trim().toLowerCase()
  if (!target) return undefined
  return routes.find((r) => r.name.toLowerCase() === target)
}

export function summarizeBotRoutes(routes: readonly BotRouteEntry[]): BotRouteSummary[] {
  return routes.map((r) => ({
    name: r.name,
    webhookConfigured: r.webhookUrl.trim().length > 0,
    webhookUrlPreview: maskWebhookUrl(r.webhookUrl),
    isDefault: r.isDefault
  }))
}

export function serializeExtraBotRoutes(routes: readonly { name: string; webhookUrl: string }[]): string {
  return routes.map((r) => `${r.name.trim()}=${r.webhookUrl.trim()}`).join('\n')
}

export interface KnownWebhookEntry extends KnownWebhookBotInfo {
  webhookUrl: string
}

/**
 * Collects saved Webhook URLs indexed by lowercase Orca Bot name across all existing Feishu bots
 * (primary targetBot/webhookUrl first, then secondary botRoutes; newer updatedAt wins).
 * Worker-internal: contains raw `webhookUrl` and MUST NOT be sent directly to the panel.
 */
export function collectKnownWebhookEntries(bots: readonly BotProfile[]): Map<string, KnownWebhookEntry> {
  const orderedBots = [...bots].sort(
    (a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id)
  )
  const resolved = orderedBots.map((bot) => ({ bot, ...resolveBotRoutes(bot) }))
  const byLower = new Map<string, KnownWebhookEntry>()

  // Pass 1: primary routes take precedence over secondary routes.
  for (const { bot, defaultRoute } of resolved) {
    const name = defaultRoute.name.trim()
    const url = defaultRoute.webhookUrl.trim()
    if (!name || !url) continue
    const key = name.toLowerCase()
    if (!byLower.has(key)) {
      byLower.set(key, {
        botName: name,
        sourceLabel: bot.name.trim() || bot.appId,
        webhookUrl: url,
        maskedUrl: maskWebhookUrl(url)
      })
    }
  }

  // Pass 2: secondary routes fill in any remaining Orca Bots.
  for (const { bot, routes } of resolved) {
    for (const route of routes) {
      if (route.isDefault) continue
      const name = route.name.trim()
      const url = route.webhookUrl.trim()
      if (!name || !url) continue
      const key = name.toLowerCase()
      if (!byLower.has(key)) {
        byLower.set(key, {
          botName: name,
          sourceLabel: bot.name.trim() || bot.appId,
          webhookUrl: url,
          maskedUrl: maskWebhookUrl(url)
        })
      }
    }
  }

  return byLower
}

/** Redacted projection of known Orca Bot webhooks safe for inclusion in BridgeSnapshot. */
export function buildKnownWebhookBots(bots: readonly BotProfile[]): Record<string, KnownWebhookBotInfo> {
  const entries = collectKnownWebhookEntries(bots)
  const sorted = Array.from(entries.values()).sort((a, b) => a.botName.localeCompare(b.botName))
  const record: Record<string, KnownWebhookBotInfo> = {}
  for (const entry of sorted) {
    record[entry.botName] = {
      botName: entry.botName,
      sourceLabel: entry.sourceLabel,
      maskedUrl: entry.maskedUrl
    }
  }
  return record
}

/** Worker-side lookup of a saved Webhook URL for a given Orca Bot name (case-insensitive). */
export function findSavedWebhookUrlForOrcaBot(
  bots: readonly BotProfile[],
  orcaBotName: string
): string | undefined {
  const key = orcaBotName.trim().toLowerCase()
  if (!key) return undefined
  return collectKnownWebhookEntries(bots).get(key)?.webhookUrl
}

/** Pure panel/worker lookup against redacted `knownWebhookBots` metadata (case-insensitive fallback). */
export function lookupKnownWebhookBot(
  knownWebhookBots: Record<string, KnownWebhookBotInfo> | undefined,
  botName: string
): KnownWebhookBotInfo | undefined {
  if (!knownWebhookBots) return undefined
  const clean = botName.trim()
  if (!clean) return undefined
  if (Object.prototype.hasOwnProperty.call(knownWebhookBots, clean)) {
    return knownWebhookBots[clean]
  }
  const lower = clean.toLowerCase()
  for (const [key, info] of Object.entries(knownWebhookBots)) {
    if (key.toLowerCase() === lower || info.botName.toLowerCase() === lower) {
      return info
    }
  }
  return undefined
}
