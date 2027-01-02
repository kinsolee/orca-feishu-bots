import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, test } from 'orca/testing'
import { orcaCallerIdentity } from './caller-identity'

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'caller-identity-'))), botsDir = join(root, 'bots')
  const addBot = async (dir: string, name: string) => {
    await mkdir(join(botsDir, dir), { recursive: true })
    await writeFile(join(botsDir, dir, 'bot.json'), JSON.stringify({ id: dir, name }))
  }
  await addBot('alpha', 'Alpha Bot')
  await addBot('beta', 'alpha') // A name equal to another bot's folder must not be confused with it.
  const db = new DatabaseSync(join(root, 'agent-session-domain.db'))
  db.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)')
  const addSession = (id: string, launchDirectory: string | null, workspaceId = 'w', executionHostId = 'local') =>
    db.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(id, JSON.stringify({ launchDirectory, location: { workspaceId, executionHostId } }))
  return { botsDir, addBot, addSession, raw: db, identity: orcaCallerIdentity({ appDataDir: root, botsDir }),
    close: async () => { db.close(); await rm(root, { recursive: true, force: true }) } }
}

describe('Orca caller identity', () => {
  test('maps every session started in a bot home, including several sessions and ones added later', async () => {
    const f = await fixture()
    try {
      assert.equal(await f.identity.botOf('later'), null)
      for (const id of ['chat', 'scheduled', 'topic', 'later']) f.addSession(id, join(f.botsDir, 'alpha'))
      f.addSession('other', join(f.botsDir, 'beta') + '/')
      for (const id of ['chat', 'scheduled', 'topic', 'later']) assert.equal(await f.identity.botOf(id), 'Alpha Bot')
      assert.equal(await f.identity.botOf('other'), 'alpha')
    } finally { await f.close() }
  })

  test('refuses missing, unknown, remote, malformed and non-bot sessions', async () => {
    const f = await fixture()
    try {
      const home = join(f.botsDir, 'alpha')
      f.addSession('remote', home, 'w', 'ssh-host')
      f.addSession('nested', join(home, 'project'))
      f.addSession('parent', f.botsDir)
      f.addSession('escape', join(f.botsDir, '..', 'alpha'))
      f.addSession('ghost', join(f.botsDir, 'ghost'))
      f.raw.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run('broken', '{')
      for (const id of [null, '', 'unknown', 'remote', 'nested', 'parent', 'escape', 'ghost', 'broken', "' OR 1=1 --"]) {
        assert.equal(await f.identity.botOf(id), null)
      }
      assert.equal(await orcaCallerIdentity({ appDataDir: join(f.botsDir, 'absent'), botsDir: f.botsDir }).botOf('remote'), null)
    } finally { await f.close() }
  })

  test('falls back to the workspace for old sessions only when it has a single home', async () => {
    const f = await fixture()
    try {
      f.addSession('old', null, 'one')
      assert.equal(await f.identity.botOf('old'), null)
      f.addSession('new', join(f.botsDir, 'alpha'), 'one')
      assert.equal(await f.identity.botOf('old'), 'Alpha Bot')
      f.addSession('conflict', join(f.botsDir, 'beta'), 'one')
      assert.equal(await f.identity.botOf('old'), null)
    } finally { await f.close() }
  })

  test('treats duplicate bot names as unidentified', async () => {
    const f = await fixture()
    try {
      f.addSession('chat', join(f.botsDir, 'alpha'))
      assert.equal(await f.identity.isUnique(' alpha bot '), true)
      await f.addBot('copy', 'ALPHA BOT')
      assert.equal(await f.identity.botOf('chat'), null)
      assert.equal(await f.identity.isUnique('Alpha Bot'), false)
      assert.equal(await f.identity.isUnique('Nobody'), false)
    } finally { await f.close() }
  })
})
