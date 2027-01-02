// Resolves which Orca Bot is calling `att` / `ctx` from the session id Orca puts in the tool process environment.
// This prevents accidental cross-bot reads. It is NOT a security boundary: every bot runs as the same OS user, so a
// program that reads runtime.json can forge the header. A bot name supplied as a tool argument is never consulted.
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { discoverLocalOrcaBots } from './orca-bots'
import { defaultOrcaAppDataDir, isRemoteHostScope, openReadOnlySqlite } from './usage-tracker'

export const CALLER_SESSION_HEADER = 'x-orca-agent-session-id'

export const sameBot = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()

export interface CallerIdentity {
  /** Orca Bot name owning the session, or null whenever that cannot be established unambiguously. */
  botOf(session: string | null): Promise<string | null>
  /** Whether exactly one local Orca Bot carries this name. */
  isUnique(botName: string): Promise<boolean>
}

/** Fail-closed default: nobody is identified. */
export const UNKNOWN_CALLERS: CallerIdentity = { botOf: async () => null, isUnique: async () => false }

export function orcaCallerIdentity(options: { appDataDir?: string; botsDir?: string } = {}): CallerIdentity {
  const appDataDir = options.appDataDir ?? defaultOrcaAppDataDir()
  const botsDir = resolve(options.botsDir ?? join(homedir(), '.orca', 'bots'))

  const homeOf = async (session: string): Promise<string | null> => {
    const db = await openReadOnlySqlite(join(appDataDir, 'agent-session-domain.db'))
    if (!db) return null
    const field = (path: string) => `CASE WHEN json_valid(record_json) THEN json_extract(record_json, '$.${path}') END`
    try {
      const row = db.get(`SELECT ${field('launchDirectory')} AS dir, ${field('location.workspaceId')} AS workspace,
        ${field('location.executionHostId')} AS host FROM agent_session_records WHERE session_id = ?`, session)
      if (!row || isRemoteHostScope(row.host)) return null
      if (typeof row.dir === 'string' && row.dir) return row.dir
      // Older sessions lack launchDirectory. Accept the workspace only if all its other sessions agree on one home.
      if (typeof row.workspace !== 'string' || !row.workspace) return null
      const homes = db.all(`SELECT DISTINCT ${field('launchDirectory')} AS dir FROM agent_session_records
        WHERE ${field('location.workspaceId')} = ? AND ${field('launchDirectory')} IS NOT NULL LIMIT 2`, row.workspace)
      return homes.length === 1 && typeof homes[0].dir === 'string' ? homes[0].dir : null
    } catch { return null } finally { db.close() }
  }
  const bots = () => discoverLocalOrcaBots({ baseDir: botsDir, keepDuplicates: true })
  const isUnique = async (name: string) => (await bots()).filter((b) => sameBot(b.name, name)).length === 1

  return {
    isUnique,
    async botOf(session) {
      const home = session && await homeOf(session)
      if (!home || dirname(resolve(home)) !== botsDir) return null
      const all = await bots(), bot = all.find((b) => b.dirName === basename(resolve(home)))
      return bot && all.filter((b) => sameBot(b.name, bot.name)).length === 1 ? bot.name : null
    }
  }
}
