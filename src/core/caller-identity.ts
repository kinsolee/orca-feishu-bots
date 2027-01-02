// Resolves which Orca Bot is calling `att` / `ctx` from the session id Orca puts in the tool process environment.
// This prevents accidental cross-bot reads. It is NOT a security boundary: every bot runs as the same OS user, so a
// program that reads runtime.json can forge the header. A bot name supplied as a tool argument is never consulted.
import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { defaultOrcaBotsDir } from './orca-bots'
import { defaultOrcaAppDataDir, openReadOnlySqlite } from './usage-tracker'

export const CALLER_SESSION_HEADER = 'x-orca-agent-session-id'
// The query blocks the event loop, so a locked database must fail fast.
const SESSION_DB_BUSY_MS = 50

/** Both return the stable Orca Bot id, or null whenever it cannot be established completely and unambiguously. */
export interface CallerIdentity {
  botOf(session: string | null): Promise<string | null>
  idOf(botName: string): Promise<string | null>
}

/** Fail-closed default: nobody is identified. */
export const UNKNOWN_CALLERS: CallerIdentity = { botOf: async () => null, idOf: async () => null }

interface BotHome { id: string; name: string; home: string }

const nameKey = (name: string): string => name.trim().toLowerCase()
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''

/** Every bot, or an error: an unreadable entry could hide a duplicate. Unlike `discoverLocalOrcaBots`, nothing is skipped or guessed. */
async function readAllBots(botsDir: string): Promise<BotHome[]> {
  const bots = await Promise.all((await readdir(botsDir)).map(async (entry): Promise<BotHome | null> => {
    const home = await realpath(join(botsDir, entry)), file = join(home, 'bot.json')
    try { await lstat(file) } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as { code?: string }).code ?? '')) return null
      throw error
    }
    const bot = JSON.parse(await readFile(file, 'utf8')) as { id?: unknown; name?: unknown } | null
    if (!isText(bot?.id) || !isText(bot.name)) throw new Error('Incomplete Orca Bot definition')
    return { id: bot.id.trim(), name: nameKey(bot.name), home }
  }))
  return bots.filter((bot) => bot !== null)
}

export function orcaCallerIdentity(options: { appDataDir?: string; botsDir?: string } = {}): CallerIdentity {
  const appDataDir = options.appDataDir ?? defaultOrcaAppDataDir(), botsDir = options.botsDir ?? defaultOrcaBotsDir()

  const homeOf = async (session: string | null): Promise<string | null> => {
    const db = session && await openReadOnlySqlite(join(appDataDir, 'agent-session-domain.db'), SESSION_DB_BUSY_MS)
    if (!db) return null
    try {
      const rows = db.all('SELECT record_json AS record FROM agent_session_records WHERE session_id = ? LIMIT 2', session)
      if (rows.length !== 1) return null
      const record = JSON.parse(String(rows[0].record)) as { launchDirectory?: unknown; location?: { executionHostId?: unknown } } | null
      return record?.location?.executionHostId === 'local' && isText(record.launchDirectory) ? await realpath(record.launchDirectory) : null
    } finally { db.close() }
  }
  const only = async (match: (bot: BotHome) => boolean): Promise<string | null> => {
    const all = await readAllBots(botsDir), bot = all.find(match)
    return bot && all.filter((b) => b.id === bot.id || b.name === bot.name).length === 1 ? bot.id : null
  }

  return {
    idOf: (botName) => only((bot) => bot.name === nameKey(botName)).catch(() => null),
    botOf: (session) => homeOf(session).then((home) => home && only((bot) => bot.home === home)).catch(() => null)
  }
}
