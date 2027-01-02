import { chmod, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { assert, describe, test } from 'orca/testing'
import { orcaFixture } from '../../tests/orca-fixture'
import { orcaCallerIdentity } from './caller-identity'

describe('Orca caller identity', () => {
  test('maps every session started in a bot home to the stable bot id, including ones added later', async () => {
    const f = await orcaFixture()
    try {
      assert.equal(await f.identity.botOf('later'), null)
      for (const id of ['chat', 'scheduled', 'topic', 'later']) f.addSession(id, join(f.botsDir, 'alpha'))
      f.addSession('other', join(f.botsDir, 'beta') + '/')
      for (const id of ['chat', 'scheduled', 'topic', 'later']) assert.equal(await f.identity.botOf(id), 'id-alpha')
      assert.equal(await f.identity.botOf('other'), 'id-beta')
      assert.equal(await f.identity.idOf(' alpha bot '), 'id-alpha')
      assert.equal(await f.identity.idOf('alpha'), 'id-beta')
      assert.equal(await f.identity.idOf('Nobody'), null)
      await f.addBot('alpha', 'Renamed')
      assert.equal(await f.identity.botOf('chat'), 'id-alpha')
    } finally { await f.close() }
  })

  test('refuses missing, unknown, remote, malformed and non-bot sessions', async () => {
    const f = await orcaFixture()
    try {
      const home = join(f.botsDir, 'alpha')
      await mkdir(join(home, 'project'))
      f.addSession('remote', home, { executionHostId: 'ssh-host' })
      f.addSession('nested', join(home, 'project'))
      f.addSession('parent', f.botsDir)
      f.addSession('escape', join(f.botsDir, '..', 'alpha'))
      f.addSession('ghost', join(f.botsDir, 'ghost'))
      f.db.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run('broken', '{')
      for (const id of [null, '', 'unknown', 'remote', 'nested', 'parent', 'escape', 'ghost', 'broken', "' OR 1=1 --"]) {
        assert.equal(await f.identity.botOf(id), null)
      }
      assert.equal(await orcaCallerIdentity({ appDataDir: join(f.botsDir, 'absent'), botsDir: f.botsDir }).botOf('remote'), null)
    } finally { await f.close() }
  })

  test('refuses a session without a launch directory instead of borrowing one from its workspace', async () => {
    const f = await orcaFixture()
    try {
      f.addSession('old', null)
      f.addSession('remote', join(f.botsDir, 'alpha'), { workspaceId: 'w', executionHostId: 'ssh-host' })
      assert.equal(await f.identity.botOf('old'), null)
      f.addSession('local', join(f.botsDir, 'alpha'))
      assert.equal(await f.identity.botOf('old'), null)
    } finally { await f.close() }
  })

  test('accepts only an explicitly local host', async () => {
    const f = await orcaFixture()
    try {
      for (const [i, host] of [undefined, null, '', ' local', 'LOCAL', '{"kind":"local"}', 1].entries()) {
        f.addSession(`host-${i}`, join(f.botsDir, 'alpha'), { workspaceId: 'w', executionHostId: host })
        assert.equal(await f.identity.botOf(`host-${i}`), null)
      }
    } finally { await f.close() }
  })

  test('refuses a session id that occurs twice, even for the same bot', async () => {
    const f = await orcaFixture()
    try {
      for (const second of ['beta', 'alpha']) {
        f.addSession(second, join(f.botsDir, 'alpha'))
        f.addSession(second, join(f.botsDir, second))
        assert.equal(await f.identity.botOf(second), null)
      }
    } finally { await f.close() }
  })

  test('refuses duplicate names and duplicate ids without affecting other bots', async () => {
    const f = await orcaFixture()
    try {
      for (const dir of ['alpha', 'beta']) f.addSession(dir, join(f.botsDir, dir))
      for (const [name, id] of [['ALPHA BOT', 'id-copy'], ['Copy', 'id-alpha']]) {
        await f.addBot('copy', name, id)
        assert.equal(await f.identity.botOf('alpha'), null)
        assert.equal(await f.identity.idOf('Alpha Bot'), null)
        assert.equal(await f.identity.botOf('beta'), 'id-beta')
      }
    } finally { await f.close() }
  })

  test('refuses everyone while any bot folder cannot be read completely', async () => {
    const f = await orcaFixture()
    try {
      f.addSession('chat', join(f.botsDir, 'alpha'))
      await writeFile(join(f.botsDir, '.DS_Store'), '')
      await mkdir(join(f.botsDir, 'not-a-bot'))
      assert.equal(await f.identity.botOf('chat'), 'id-alpha')
      const copy = join(f.botsDir, 'copy', 'bot.json')
      await f.addBot('copy', 'Alpha Bot')
      await chmod(copy, 0)
      assert.equal(await f.identity.botOf('chat'), null)
      assert.equal(typeof await f.identity.idOf('Alpha Bot'), 'object')
      await chmod(copy, 0o600)
      for (const text of ['{', '[]', '{"name":"Copy"}', '{"id":" ","name":"Copy"}', '{"id":"id-copy"}']) {
        await writeFile(copy, text)
        assert.equal(await f.identity.botOf('chat'), null)
      }
      await rm(join(f.botsDir, 'copy'), { recursive: true })
      assert.equal(await orcaCallerIdentity({ appDataDir: f.root, botsDir: join(f.root, 'absent') }).idOf('Alpha Bot'), null)
    } finally { await f.close() }
  })

  test('rides out a brief failure, and settles nothing when the config version was never seen', async () => {
    const f = await orcaFixture()
    try {
      await chmod(f.botsDir, 0)
      const brief = f.identity.idOf('Alpha Bot')
      await new Promise((done) => setTimeout(done, 20))
      await chmod(f.botsDir, 0o700)
      assert.equal(await brief, 'id-alpha')
      const folder = join(f.botsDir, 'beta')
      await chmod(folder, 0)
      const pending = await f.identity.idOf('Alpha Bot')
      await chmod(folder, 0o700)
      assert.ok(pending && typeof pending === 'object')
      assert.equal(await f.identity.settle(pending), null)
    } finally { await f.close() }
  })

  test('skips dangling links in the bots folder and logs them once', async () => {
    const f = await orcaFixture()
    try {
      f.addSession('chat', join(f.botsDir, 'alpha'))
      await symlink(join(f.root, 'absent'), join(f.botsDir, 'copy'))
      await mkdir(join(f.botsDir, 'other'))
      await symlink(join(f.root, 'absent'), join(f.botsDir, 'other', 'bot.json'))
      for (let i = 0; i < 2; i++) assert.equal(await f.identity.botOf('chat'), 'id-alpha')
      assert.equal(f.logs.length, 2)
    } finally { await f.close() }
  })

  test('resolves links in the home path before comparing', async () => {
    const f = await orcaFixture()
    try {
      const link = join(f.root, 'link')
      await symlink(f.botsDir, link)
      f.addSession('real', join(f.botsDir, 'alpha'))
      f.addSession('linked', join(link, 'alpha'))
      for (const id of ['real', 'linked']) {
        assert.equal(await f.identity.botOf(id), 'id-alpha')
        assert.equal(await orcaCallerIdentity({ appDataDir: f.root, botsDir: link }).botOf(id), 'id-alpha')
      }
    } finally { await f.close() }
  })

  test('gives up quickly when the session database is locked', async () => {
    const f = await orcaFixture()
    try {
      f.addSession('chat', join(f.botsDir, 'alpha'))
      f.db.exec('BEGIN EXCLUSIVE')
      const started = Date.now()
      assert.equal(await f.identity.botOf('chat'), null)
      assert.ok(Date.now() - started < 700)
      f.db.exec('ROLLBACK')
      assert.equal(await f.identity.botOf('chat'), 'id-alpha')
    } finally { await f.close() }
  })
})
