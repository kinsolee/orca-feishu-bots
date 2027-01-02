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

/** Each returns the stable Orca Bot id, or null whenever it cannot be established completely and unambiguously. */
export interface CallerIdentity {
  botOf(session: string | null): Promise<string | null>
  idOf(botName: string): Promise<string | null>
}

/** Fail-closed default: nobody is identified. */
export const UNKNOWN_CALLERS: CallerIdentity = { botOf: async () => null, idOf: async () => null }

// Orca saves a config by overwriting it, so it can be empty for a moment.
const READ_ATTEMPTS = 3, READ_RETRY_MS = 50

interface BotHome { id: string; name: string; home: string }

const nameKey = (name: string): string => name.trim().toLowerCase()
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''

const isMissing = (error: unknown): boolean => ['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as { code?: string }).code ?? '')

/** Rides out a brief failure; the last error is thrown. */
async function retrying<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try { return await read() } catch (error) { if (attempt === READ_ATTEMPTS) throw error }
    await new Promise<void>((done) => { setTimeout(done, READ_RETRY_MS) })
  }
}

/** One bot; null if the entry is not a bot. Unlike `discoverLocalOrcaBots`, an unreadable or incomplete config is an error, never a guess. */
async function readBot(entry: string, onDangling?: () => void): Promise<BotHome | null> {
  const file = join(entry, 'bot.json')
  let home: string, text: string
  try { home = await realpath(entry); text = await readFile(file, 'utf8') } catch (error) {
    if (!isMissing(error)) throw error
    for (const path of [entry, file]) if (await lstat(path).then((info) => info.isSymbolicLink() && realpath(path).then(() => false, isMissing), () => false)) onDangling?.()
    return null
  }
  const bot = JSON.parse(text) as { id?: unknown; name?: unknown } | null
  if (!isText(bot?.id) || !isText(bot.name)) throw new Error('Incomplete Orca Bot definition')
  return { id: bot.id.trim(), name: nameKey(bot.name), home }
}

/** The id of the one match, unless another bot shares its id or name. */
function only(all: BotHome[], match: (bot: BotHome) => boolean): string | null {
  const bot = all.find(match)
  return bot && all.filter((b) => b.id === bot.id || b.name === bot.name).length === 1 ? bot.id : null
}

export function orcaCallerIdentity(options: { appDataDir?: string; botsDir?: string; log?: (message: string) => void } = {}): CallerIdentity {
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
  const reported = new Set<string>()
  /** Every bot. Fails if any entry stays unreadable: it could hide a duplicate. */
  const scan = async (): Promise<BotHome[]> => {
    const bots = await Promise.all((await retrying(() => readdir(botsDir))).map((name) => retrying(() => readBot(join(botsDir, name), () => {
      if (!reported.has(name)) options.log?.('机器人目录里有悬空软链，已跳过')
      reported.add(name)
    }))))
    return bots.filter((bot) => bot !== null)
  }

  return {
    idOf: async (botName) => {
      try { return only(await scan(), (bot) => bot.name === nameKey(botName)) } catch { return null }
    },
    botOf: async (session) => {
      try {
        const home = await homeOf(session)
        return home && only(await scan(), (bot) => bot.home === home)
      } catch { return null }
    }
  }
}
