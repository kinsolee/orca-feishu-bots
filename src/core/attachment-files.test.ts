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
      assert.equal(result.length, 2)
      assert.ok(result[0].path.startsWith(join(root, 'req_fixture') + '/'))
      assert.equal(result[0].name, '_.._secret.pdf')
      assert.equal(result[1].name, 'voice.opus')
      assert.equal(result[1].size, 4)
      assert.deepEqual(Array.from(await readFile(result[1].path)), Array.from(bytes))
      assert.equal((await lstat(root)).mode & 0o777, 0o700)
      assert.equal((await lstat(join(root, 'req_fixture'))).mode & 0o777, 0o700)
      assert.equal((await lstat(result[0].path)).mode & 0o777, 0o600)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  test('rejects request traversal, symlink directories and attachment count/size limits before download', async () => {
    const root = await sandbox()
    let calls = 0
    const downloader = client(async () => { calls++; return new Uint8Array(1) })
    try {
      for (const requestId of ['../escape', 'req_../escape', '/tmp/escape']) {
        await assert.rejects(() => downloadAttachments({ root, requestId, refs: [ref], client: downloader }))
      }
      await assert.rejects(() => downloadAttachments({ root, requestId: 'req_many', refs: Array(21).fill(ref), client: downloader }))
      await assert.rejects(() => downloadAttachments({ root, requestId: 'req_large', refs: [{ ...ref, size: MAX_ATTACHMENT_BYTES + 1 }], client: downloader }))
      await mkdir(join(root, 'outside'))
      await symlink(join(root, 'outside'), join(root, 'req_link'))
      await assert.rejects(() => downloadAttachments({ root, requestId: 'req_link', refs: [ref], client: downloader }))
      assert.equal(calls, 0)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  test('removes partial files on download failure, oversized response and revoked authorization', async () => {
    const root = await sandbox()
    try {
      let calls = 0
      await assert.rejects(() => downloadAttachments({ root, requestId: 'req_failed', refs: [ref, ref], client: client(async () => {
        if (++calls === 2) throw new Error('offline')
        return new Uint8Array(2)
      }) }))
      assert.deepEqual(await readdir(join(root, 'req_failed')), [])
      await assert.rejects(() => downloadAttachments({ root, requestId: 'req_large', refs: [ref], client: client(async () => new Uint8Array(MAX_ATTACHMENT_BYTES + 1)) }))
      let authorized = true
      await assert.rejects(() => downloadAttachments({ root, requestId: 'req_revoked', refs: [ref], authorize: () => authorized,
        client: client(async () => { authorized = false; return new Uint8Array(1) }) }))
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
