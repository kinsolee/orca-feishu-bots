import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, test } from 'orca/testing'
import { ATTACHMENT_RETENTION_MS, MAX_ATTACHMENT_BYTES, type AttachmentRef } from '../feishu/attachments'
import type { FeishuClient } from '../feishu/types'
import { cleanupAttachments, downloadAttachments } from './attachment-files'

const ref: AttachmentRef = { messageId: 'fixture', key: 'key', resourceType: 'file', type: 'file', name: '../../secret.pdf' }
const client = (downloadAttachment: () => Promise<Uint8Array>) => ({ downloadAttachment }) as unknown as FeishuClient
const sandbox = async () => realpath(await mkdtemp(join(tmpdir(), 'feishu-attachment-test-')))

describe('Private attachment files', () => {
  test('writes private files below request directory, preserves original voice bytes and cleans names', async () => {
    const root = await sandbox()
    try {
      await chmod(root, 0o755)
      const bytes = new Uint8Array([79, 103, 103, 83])
      const result = await downloadAttachments({ root, requestId: 'req_fixture', refs: [ref, { ...ref, type: 'audio', name: 'voice.wav' }], client: client(async () => bytes) })
      assert.equal(result.attachments.length, 2)
      assert.deepEqual(result.failed, [])
      assert.ok(result.attachments[0].path.startsWith(join(root, 'req_fixture') + '/'))
      assert.equal(result.attachments[0].name, '_.._secret.pdf')
      assert.equal(result.attachments[1].name, 'voice.opus')
      assert.equal(result.attachments[1].size, 4)
      assert.deepEqual(Array.from(await readFile(result.attachments[1].path)), Array.from(bytes))
      assert.equal((await lstat(root)).mode & 0o777, 0o700)
      assert.equal((await lstat(join(root, 'req_fixture'))).mode & 0o777, 0o700)
      assert.equal((await lstat(result.attachments[0].path)).mode & 0o777, 0o600)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  test('rejects request traversal, symlink directories and attachment count before download', async () => {
    const root = await sandbox()
    let calls = 0
    const downloader = client(async () => { calls++; return new Uint8Array(1) })
    try {
      for (const requestId of ['../escape', 'req_../escape', '/tmp/escape']) {
        await assert.rejects(() => downloadAttachments({ root, requestId, refs: [ref], client: downloader }))
      }
      await assert.rejects(() => downloadAttachments({ root, requestId: 'req_many', refs: Array(21).fill(ref), client: downloader }))
      await mkdir(join(root, 'outside'))
      await symlink(join(root, 'outside'), join(root, 'req_link'))
      await assert.rejects(() => downloadAttachments({ root, requestId: 'req_link', refs: [ref], client: downloader }))
      assert.equal(calls, 0)
    } finally { await rm(root, { recursive: true, force: true }) }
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
      const input = { root, requestId: 'req_failed', refs, client: downloader, log: (message: string) => logs.push(message) }
      const first = await downloadAttachments(input)
      assert.equal(first.attachments.length, 2)
      assert.deepEqual(first.failed.map((entry) => entry.code), ['too_large', 'unavailable'])
      assert.deepEqual(calls, ['key', 'offline', 'last'])
      assert.equal(logs.length, 2)
      assert.ok(!logs.join('').includes('secret-token'))
      assert.equal((await readdir(join(root, 'req_failed'))).length, 2)
      retry = true
      const second = await downloadAttachments(input)
      assert.equal(second.attachments.length, 3)
      assert.equal(second.attachments[0].path, first.attachments[0].path)
      assert.equal(second.attachments[2].path, first.attachments[1].path)
      assert.deepEqual(calls, ['key', 'offline', 'last', 'offline'])
      assert.deepEqual(second.failed.map((entry) => entry.code), ['too_large'])
      assert.equal((await readdir(join(root, 'req_failed'))).length, 3)
      const oversized = await downloadAttachments({ root, requestId: 'req_large', refs: [ref], client: client(async () => new Uint8Array(MAX_ATTACHMENT_BYTES + 1)) })
      assert.equal(oversized.failed[0].code, 'too_large')
      assert.deepEqual(await readdir(join(root, 'req_large')), [])
      const empty = await downloadAttachments({ root, requestId: 'req_empty', refs: [ref], client: client(async () => new Uint8Array()) })
      assert.equal(empty.failed[0].code, 'empty')
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  test('bounds the whole batch deadline and never saves a late download', async () => {
    const root = await sandbox()
    let finish!: (value: Uint8Array) => void
    let calls = 0
    const controller = new AbortController()
    try {
      const pending = downloadAttachments({ root, requestId: 'req_timeout', refs: [ref, { ...ref, key: 'second' }], signal: controller.signal,
        client: client(() => { calls++; queueMicrotask(() => controller.abort()); return new Promise((resolve) => { finish = resolve }) }) })
      const result = await pending
      assert.equal(calls, 1)
      assert.deepEqual(result.failed.map((entry) => entry.code), ['timeout', 'timeout'])
      finish(new Uint8Array(2))
      await new Promise((resolve) => setTimeout(resolve, 10))
      assert.deepEqual(await readdir(join(root, 'req_timeout')), [])
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  test('revoked authorization aborts the request and removes newly written files', async () => {
    const root = await sandbox()
    try {
      let authorized = true
      let calls = 0
      await assert.rejects(() => downloadAttachments({ root, requestId: 'req_revoked', refs: [ref, { ...ref, key: 'second' }], authorize: () => authorized,
        client: client(async () => { if (++calls === 2) authorized = false; return new Uint8Array(1) }) }))
      assert.deepEqual(await readdir(join(root, 'req_revoked')), [])
    } finally { await rm(root, { recursive: true, force: true }) }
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
      assert.deepEqual((await readdir(root)).sort(), ['req_link', 'req_recent', 'unrelated'])
      await cleanupAttachments(join(root, 'absent'), now)
    } finally { await rm(root, { recursive: true, force: true }) }
  })
})
