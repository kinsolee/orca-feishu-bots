import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, test } from 'orca/testing'
import { ATTACHMENT_RETENTION_MS, MAX_ATTACHMENT_BYTES, type AttachmentRef } from '../feishu/attachments'
import type { FeishuClient } from '../feishu/types'
import { attachmentRoot, botDirectory, cleanupAttachments, downloadAttachments, legacyRequestDirectories, moveLegacyDirectory } from './attachment-files'

const ref: AttachmentRef = { messageId: 'fixture', key: 'key', resourceType: 'file', type: 'file', name: '../../secret.pdf' }
const directory = botDirectory('fixture-key', 'FixtureBot')
const client = (downloadAttachment: () => Promise<Uint8Array>) => ({ downloadAttachment }) as unknown as FeishuClient
// Deleting the root lists it first, which its normal mode forbids.
const remove = async (root: string) => { await chmod(root, 0o700); await rm(root, { recursive: true, force: true }) }
const sandbox = async () => realpath(await mkdtemp(join(tmpdir(), 'feishu-attachment-test-')))

describe('Private attachment files', () => {
  test('writes private files below request directory, preserves original voice bytes and cleans names', async () => {
    const root = await sandbox()
    try {
      await chmod(root, 0o755)
      const bytes = new Uint8Array([79, 103, 103, 83])
      const result = await downloadAttachments({ root, directory, requestId: 'req_fixture', refs: [ref, { ...ref, type: 'audio', name: 'voice.wav' }], client: client(async () => bytes) })
      assert.equal(result.attachments.length, 2)
      assert.deepEqual(result.failed, [])
      assert.ok(result.attachments[0].path.startsWith(join(root, directory, 'req_fixture') + '/'))
      assert.equal(result.attachments[0].name, '_.._secret.pdf')
      assert.equal(result.attachments[1].name, 'voice.opus')
      assert.equal(result.attachments[1].size, 4)
      assert.deepEqual(Array.from(await readFile(result.attachments[1].path)), Array.from(bytes))
      assert.equal((await lstat(root)).mode & 0o777, 0o300)
      assert.equal((await lstat(join(root, directory))).mode & 0o777, 0o700)
      assert.equal((await lstat(join(root, directory, 'req_fixture'))).mode & 0o777, 0o700)
      assert.equal((await lstat(result.attachments[0].path)).mode & 0o777, 0o600)
    } finally { await remove(root) }
  })

  test('rejects request traversal, symlink directories and attachment count before download', async () => {
    const root = await sandbox()
    let calls = 0
    const downloader = client(async () => { calls++; return new Uint8Array(1) })
    try {
      for (const requestId of ['../escape', 'req_../escape', '/tmp/escape']) {
        await assert.rejects(() => downloadAttachments({ root, directory, requestId, refs: [ref], client: downloader }))
      }
      await assert.rejects(() => downloadAttachments({ root, directory, requestId: 'req_many', refs: Array(21).fill(ref), client: downloader }))
      await mkdir(join(root, 'outside'))
      await mkdir(join(root, directory))
      await symlink(join(root, 'outside'), join(root, directory, 'req_link'))
      await assert.rejects(() => downloadAttachments({ root, directory, requestId: 'req_link', refs: [ref], client: downloader }))
      assert.equal(calls, 0)
    } finally { await remove(root) }
  })

  test('returns per-file failures, keeps successes and only retries unfinished files', async () => {
    const root = await sandbox()
    try {
      const calls: string[] = [], logs: string[] = []
      let retry = false
      const refs = [ref, { ...ref, key: 'large', size: MAX_ATTACHMENT_BYTES + 1 }, { ...ref, key: 'offline' }, { ...ref, key: 'last' }]
      const downloader = { downloadAttachment: async (entry: AttachmentRef) => {
        calls.push(entry.key)
        if (entry.key === 'offline' && !retry) throw new Error('offline secret-token')
        return new Uint8Array(2)
      } } as unknown as FeishuClient
      const input = { root, directory, requestId: 'req_failed', refs, client: downloader, log: (message: string) => logs.push(message) }
      const first = await downloadAttachments(input)
      assert.equal(first.attachments.length, 2)
      assert.deepEqual(first.failed.map((entry) => entry.code), ['too_large', 'unavailable'])
      assert.deepEqual([...calls].sort(), ['key', 'last', 'offline'])
      assert.equal(logs.length, 2)
      assert.ok(!logs.join('').includes('secret-token'))
      assert.equal((await readdir(join(root, directory, 'req_failed'))).length, 2)
      retry = true
      const second = await downloadAttachments(input)
      assert.equal(second.attachments.length, 3)
      assert.equal(second.attachments[0].path, first.attachments[0].path)
      assert.equal(second.attachments[2].path, first.attachments[1].path)
      assert.deepEqual(calls.slice(3), ['offline'])
      assert.deepEqual(second.failed.map((entry) => entry.code), ['too_large'])
      assert.equal((await readdir(join(root, directory, 'req_failed'))).length, 3)
      const oversized = await downloadAttachments({ root, directory, requestId: 'req_large', refs: [ref], client: client(async () => new Uint8Array(MAX_ATTACHMENT_BYTES + 1)) })
      assert.equal(oversized.failed[0].code, 'too_large')
      assert.deepEqual(await readdir(join(root, directory, 'req_large')), [])
      const empty = await downloadAttachments({ root, directory, requestId: 'req_empty', refs: [ref], client: client(async () => new Uint8Array()) })
      assert.equal(empty.failed[0].code, 'empty')
    } finally { await remove(root) }
  })

  test('bounds the whole batch deadline and never saves a late download', async () => {
    const root = await sandbox()
    let finish!: (value: Uint8Array) => void
    let calls = 0
    const controller = new AbortController()
    try {
      const pending = downloadAttachments({ root, directory, requestId: 'req_timeout', refs: [ref, { ...ref, key: 'second' }, { ...ref, key: 'third' }, { ...ref, key: 'fourth' }, { ...ref, key: 'fifth' }, { ...ref, key: 'sixth' }], signal: controller.signal,
        client: client(() => { calls++; queueMicrotask(() => controller.abort()); return new Promise((resolve) => { finish = resolve }) }) })
      const result = await pending
      assert.ok(calls >= 1 && calls <= 4, `expected bounded initial wave (1..4), got ${calls}`)
      assert.deepEqual(result.failed.map((entry) => entry.code), Array(6).fill('timeout'))
      finish(new Uint8Array(2))
      await new Promise((resolve) => setTimeout(resolve, 10))
      assert.deepEqual(await readdir(join(root, directory, 'req_timeout')), [])
    } finally { await remove(root) }
  })

  test('revoked authorization aborts the request and removes newly written files', async () => {
    const root = await sandbox()
    try {
      let authorized = true
      let calls = 0
      await assert.rejects(() => downloadAttachments({ root, directory, requestId: 'req_revoked', refs: [ref, { ...ref, key: 'second' }], authorize: () => authorized,
        client: client(async () => { if (++calls === 2) authorized = false; return new Uint8Array(1) }) }))
      assert.deepEqual(await readdir(join(root, directory, 'req_revoked')), [])
    } finally { await remove(root) }
  })

  test('deletes only seven-day-old request directories and leaves recent or linked paths', async () => {
    const root = await sandbox(), now = Date.now()
    try {
      for (const name of ['req_old', 'req_recent', 'unrelated']) await mkdir(join(root, name))
      await symlink(join(root, 'unrelated'), join(root, 'req_link'))
      const old = new Date(now - ATTACHMENT_RETENTION_MS - 1)
      await utimes(join(root, 'req_old'), old, old)
      await utimes(join(root, 'unrelated'), old, old)
      await cleanupAttachments(root, now)
      await chmod(root, 0o700)
      assert.deepEqual((await readdir(root)).sort(), ['req_link', 'req_recent', 'unrelated'])
      await cleanupAttachments(join(root, 'absent'), now)
    } finally { await remove(root) }
  })

  test('expires both layouts while the root stays unlistable, and repairs an open root', async () => {
    const root = await sandbox(), now = Date.now(), old = new Date(now - ATTACHMENT_RETENTION_MS - 1)
    try {
      for (const name of ['req_old', 'req_recent']) {
        for (const parent of [root, join(root, directory)]) {
          await mkdir(join(parent, name), { recursive: true })
          if (name === 'req_old') await utimes(join(parent, name), old, old)
        }
      }
      for (const mode of [0o700, 0o300]) {
        await chmod(root, mode)
        await cleanupAttachments(root, now)
        assert.equal((await lstat(root)).mode & 0o777, 0o300)
        await assert.rejects(() => readdir(root))
      }
      assert.deepEqual(await readdir(join(root, directory)), ['req_recent'])
      assert.deepEqual(await legacyRequestDirectories(root), ['req_recent'])
      // Downloads and cleanup may overlap; the permission window must not leak into either.
      await Promise.all(Array.from({ length: 20 }, (_, i) => i % 2 ? cleanupAttachments(root, now)
        : downloadAttachments({ root, directory, requestId: `req_overlap_${i}`, refs: [ref], client: client(async () => new Uint8Array(1)) })))
      assert.equal((await lstat(root)).mode & 0o777, 0o300)
    } finally { await remove(root) }
  })

  test('moves a legacy directory without touching its age and never overwrites or follows links', async () => {
    const root = await sandbox(), old = new Date(1_700_000_000_000)
    const move = (requestId: string, apply = true) => moveLegacyDirectory({ root, directory, requestId, apply })
    try {
      for (const name of ['req_a', 'req_b', 'outside']) { await mkdir(join(root, name)); await writeFile(join(root, name, 'f'), name) }
      await symlink(join(root, 'outside'), join(root, 'req_link'))
      await utimes(join(root, 'req_a'), old, old)
      assert.equal(await move('req_a', false), 'movable')
      assert.equal(await move('req_a'), 'moved')
      assert.equal((await lstat(join(root, directory, 'req_a'))).mtimeMs, old.getTime())
      assert.equal(await move('req_a'), 'gone')
      assert.equal(await move('req_link'), 'gone')
      await mkdir(join(root, directory, 'req_b'))
      await writeFile(join(root, directory, 'req_b', 'f'), 'newer')
      assert.equal(await move('req_b'), 'conflict')
      assert.equal(await readFile(join(root, 'req_b', 'f'), 'utf8'), 'req_b')
      assert.equal(await readFile(join(root, directory, 'req_b', 'f'), 'utf8'), 'newer')
    } finally { await remove(root) }
  })

  test('directory names are stable, keyed and opaque, and headless runs avoid the live root', () => {
    assert.match(directory, /^bot_[0-9a-f]{32}$/)
    assert.equal(botDirectory('fixture-key', ' fixturebot '), directory)
    assert.ok(botDirectory('another-key', 'FixtureBot') !== directory && botDirectory('fixture-key', 'Other') !== directory)
    const saved = process.env.ORCA_FEISHU_BOTS_RUNTIME
    try {
      process.env.ORCA_FEISHU_BOTS_RUNTIME = 'none'
      assert.ok(attachmentRoot().startsWith(join(tmpdir(), 'orca-feishu-bots-headless-')))
    } finally {
      if (saved === undefined) delete process.env.ORCA_FEISHU_BOTS_RUNTIME
      else process.env.ORCA_FEISHU_BOTS_RUNTIME = saved
    }
  })

  test('bounds concurrency to 4 and preserves deterministic attachment and failure order under out-of-order completion', async () => {
    const root = await sandbox()
    try {
      let active = 0
      let maxActive = 0
      const refs: AttachmentRef[] = Array.from({ length: 12 }, (_, i) => ({
        messageId: 'om_concurrent',
        key: `k_${i}`,
        resourceType: 'file',
        type: 'file',
        name: `doc_${String(i).padStart(2, '0')}.txt`
      }))
      const clientMock = {
        downloadAttachment: async (entry: AttachmentRef) => {
          active++
          if (active > maxActive) maxActive = active
          const idx = Number(entry.key.slice(2))
          // Earlier items finish slower than later items to stress deterministic ordering.
          await new Promise((r) => setTimeout(r, (12 - idx) * 3))
          active--
          if (idx === 2 || idx === 9) throw new Error('transient error')
          return new Uint8Array([idx + 1])
        }
      } as unknown as FeishuClient

      const result = await downloadAttachments({ root, directory, requestId: 'req_concurrent_order', refs, client: clientMock })
      assert.equal(maxActive, 4)
      assert.deepEqual(
        result.attachments.map((a) => a.name),
        ['doc_00.txt', 'doc_01.txt', 'doc_03.txt', 'doc_04.txt', 'doc_05.txt', 'doc_06.txt', 'doc_07.txt', 'doc_08.txt', 'doc_10.txt', 'doc_11.txt']
      )
      assert.deepEqual(result.failed.map((f) => f.name), ['doc_02.txt', 'doc_09.txt'])
    } finally { await remove(root) }
  })
})
