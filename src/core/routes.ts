// Multi-bot route parsing, known webhook lookup, and webhook URL masking. Pure module (no Node built-ins).
import type { BotProfile, BotRouteEntry, BotRouteSummary, FeishuChatType, KnownWebhookBotInfo } from '../types'
import { isPlainObject } from './utils'

/** Valid Orca Bot name: non-empty, no leading `#`, no `=` or control/newline chars (spaces allowed). */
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
      if (isPlainObject(parsed)) {
        const entries: Array<{ name: string; webhookUrl: string }> = []
        for (const [key, val] of Object.entries(parsed)) {
          const name = key.trim()
          const url = typeof val === 'string' ? val.trim() : ''
          if (name && VALID_BOT_NAME_RE.test(name) && url) entries.push({ name, webhookUrl: url })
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
    if (name && VALID_BOT_NAME_RE.test(name) && webhookUrl) entries.push({ name, webhookUrl })
  }
  return entries
}

export function resolveBotRoutes(params: {
  targetBot: string
  webhookUrl: string
  groupWebhookUrl?: string
  botRoutes: string
}, chatType?: FeishuChatType): { defaultRoute: BotRouteEntry; routes: BotRouteEntry[] } {
  const defaultRoute: BotRouteEntry = {
    name: params.targetBot.trim() || 'MyBot',
    webhookUrl: params.webhookUrl.trim(),
    isDefault: true
  }
  const byLower = new Map<string, BotRouteEntry>([[defaultRoute.name.toLowerCase(), defaultRoute]])
  for (const extra of parseExtraBotRoutes(params.botRoutes)) {
    const key = extra.name.toLowerCase()
    const existing = byLower.get(key)
    if (existing) existing.webhookUrl = extra.webhookUrl
    else byLower.set(key, { name: extra.name, webhookUrl: extra.webhookUrl, isDefault: false })
  }
  // Keep explicit /name routes and saved URL reuse independent of the group default.
  const groupUrl = chatType === 'group' && params.groupWebhookUrl?.trim()
  return { defaultRoute: groupUrl ? { ...defaultRoute, webhookUrl: groupUrl } : defaultRoute, routes: Array.from(byLower.values()) }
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

/** Collects saved Webhook URLs indexed by lowercase Orca Bot name (primary routes first; newer updatedAt wins). */
export function collectKnownWebhookEntries(bots: readonly BotProfile[]): Map<string, KnownWebhookEntry> {
  const ordered = [...bots].sort(
    (a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id)
  )
  const resolved = ordered.map((bot) => ({ bot, ...resolveBotRoutes(bot) }))
  const byLower = new Map<string, KnownWebhookEntry>()

  const add = (bot: BotProfile, route: BotRouteEntry): void => {
    const name = route.name.trim()
    const url = route.webhookUrl.trim()
    if (!name || !url) return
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

  for (const { bot, defaultRoute } of resolved) add(bot, defaultRoute)
  for (const { bot, routes } of resolved) {
    for (const route of routes) if (!route.isDefault) add(bot, route)
  }
  return byLower
}

export function buildKnownWebhookBots(bots: readonly BotProfile[]): Record<string, KnownWebhookBotInfo> {
  const sorted = Array.from(collectKnownWebhookEntries(bots).values()).sort((a, b) =>
    a.botName.localeCompare(b.botName)
  )
  const record: Record<string, KnownWebhookBotInfo> = {}
  for (const { botName, sourceLabel, maskedUrl } of sorted) {
    record[botName] = { botName, sourceLabel, maskedUrl }
  }
  return record
}

export function findSavedWebhookUrlForOrcaBot(bots: readonly BotProfile[], orcaBotName: string): string | undefined {
  const key = orcaBotName.trim().toLowerCase()
  return key ? collectKnownWebhookEntries(bots).get(key)?.webhookUrl : undefined
}

export function lookupKnownWebhookBot(
  knownWebhookBots: Record<string, KnownWebhookBotInfo> | undefined,
  botName: string
): KnownWebhookBotInfo | undefined {
  const clean = botName.trim()
  if (!knownWebhookBots || !clean) return undefined
  if (Object.prototype.hasOwnProperty.call(knownWebhookBots, clean)) return knownWebhookBots[clean]
  const lower = clean.toLowerCase()
  for (const [key, info] of Object.entries(knownWebhookBots)) {
    if (key.toLowerCase() === lower || info.botName.toLowerCase() === lower) return info
  }
  return undefined
}
