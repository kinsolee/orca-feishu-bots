import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { orcaCallerIdentity } from '../src/core/caller-identity'

/** A fake Orca home: bot folders and a session database. No key on session_id, so duplicates can be reproduced. */
export async function orcaFixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'orca-fixture-'))), botsDir = join(root, 'bots')
  const addBot = async (dir: string, name: string, id = `id-${dir}`) => {
    await mkdir(join(botsDir, dir), { recursive: true })
    await writeFile(join(botsDir, dir, 'bot.json'), JSON.stringify({ id, name }))
  }
  await addBot('alpha', 'Alpha Bot')
  await addBot('beta', 'alpha') // A name equal to another bot's folder must not be confused with it.
  const db = new DatabaseSync(join(root, 'agent-session-domain.db'))
  db.exec('CREATE TABLE agent_session_records (session_id TEXT, record_json TEXT NOT NULL)')
  const addSession = (id: string, launchDirectory: string | null, location: Record<string, unknown> = { workspaceId: 'w', executionHostId: 'local' }) =>
    db.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(id, JSON.stringify({ launchDirectory, location }))
  const logs: string[] = []
  return { root, logs, botsDir, addBot, addSession, db, identity: orcaCallerIdentity({ appDataDir: root, botsDir, log: (line: string) => logs.push(line) }),
    close: async () => { db.close(); await rm(root, { recursive: true, force: true }) } }
}
