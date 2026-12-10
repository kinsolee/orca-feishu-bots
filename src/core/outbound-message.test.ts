import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, test } from 'orca/testing'
import type { FeishuClient } from '../feishu/types'
import { MAX_OUTBOUND_FILE_BYTES, normalizeFileRoots, readAllowedFile, sendOutboundContent } from './outbound-message'

describe('Outbound reply fallback', () => {
  test('definite rejections remove thread reply before sending directly with distinct bounded UUIDs', async () => {
    for (const firstCode of [230011, 230019, 230071]) {
      const attempts: Array<{ replyInThread?: boolean; uuid: string; target?: unknown }> = []
      const client = {
        replyMessage: async (params: { replyInThread: boolean; uuid: string }) => {
          attempts.push(params)
          throw Object.assign(new Error('rejected'), { feishuCode: params.replyInThread ? firstCode : 230011, feishuStatus: 400 })
        },
        sendMessage: async (params: { uuid: string; target: unknown }) => { attempts.push(params); return { messageId: 'direct' } }
      } as unknown as FeishuClient
      const result = await sendOutboundContent(client, { chatId: 'chat', messageId: 'source', threadId: 'thread' }, { msgType: 'text', content: '{}' }, 'a'.repeat(50))
      assert.equal(result.messageId, 'direct')
      assert.deepEqual(attempts.map((attempt) => attempt.replyInThread), [true, false, undefined])
      assert.equal(new Set(attempts.map((attempt) => attempt.uuid)).size, 3)
      assert.ok(attempts.every((attempt) => attempt.uuid.length <= 50))
      assert.deepEqual(attempts[2].target, { receiveIdType: 'chat_id', receiveId: 'chat' })
    }
  })

  test('unthreaded reply succeeds without direct send and direct failures propagate', async () => {
    let attempts = 0
    const rejection = Object.assign(new Error('revoked'), { feishuCode: 230011, feishuStatus: 200 })
    const client = {
      replyMessage: async (params: { replyInThread: boolean }) => {
        attempts++
        if (params.replyInThread) throw rejection
        return { messageId: 'plain', repliedInThread: false }
      },
      sendMessage: async () => { attempts++; throw new Error('direct failure') }
    } as unknown as FeishuClient
    assert.equal((await sendOutboundContent(client, { chatId: 'chat', messageId: 'source', threadId: 'thread' }, { msgType: 'interactive', content: '{}' }, 'uuid')).messageId, 'plain')
    assert.equal(attempts, 2)
    client.replyMessage = async () => { attempts++; throw rejection }
    attempts = 0
    await assert.rejects(() => sendOutboundContent(client, { chatId: 'chat', messageId: 'source' }, { msgType: 'text', content: '{}' }, 'uuid'), /direct failure/)
    assert.equal(attempts, 2)
  })

  test('uncertain and unrelated failures never trigger fallback at either reply step', async () => {
    const errors = [new Error('connection reset'), Object.assign(new Error('server'), { feishuCode: 230011, feishuStatus: 503 }), Object.assign(new Error('rate'), { feishuCode: 230020, feishuStatus: 400 }), Object.assign(new Error('unknown'), { feishuCode: 12345, feishuStatus: 400 }), new Error('Feishu returned no message_id')]
    for (const error of errors) {
      for (const failOn of [1, 2]) {
        let attempts = 0
        const client = {
          replyMessage: async () => {
            attempts++
            if (attempts === failOn) throw error
            throw Object.assign(new Error('thread rejected'), { feishuCode: 230071, feishuStatus: 200 })
          },
          sendMessage: async () => { attempts++; return { messageId: 'unexpected' } }
        } as unknown as FeishuClient
        await assert.rejects(() => sendOutboundContent(client, { chatId: 'chat', messageId: 'source', threadId: 'thread' }, { msgType: 'file', content: '{}' }, 'uuid'))
        assert.equal(attempts, failOn)
      }
    }
  })
})

describe('Outbound file boundary', () => {
  test('canonical roots reject traversal, sibling prefixes and symlink escapes', async () => {
    const base = await mkdtemp(join(tmpdir(), 'outbound-path-'))
    const root = join(base, 'allowed')
    const sibling = join(base, 'allowed-other')
    try {
      await mkdir(root)
      await mkdir(sibling)
      await writeFile(join(root, 'ok.pdf'), 'document', 'utf8')
      await writeFile(join(sibling, 'secret.pdf'), 'private', 'utf8')
      await symlink(join(sibling, 'secret.pdf'), join(root, 'escaped.pdf'))
      await symlink(sibling, join(root, 'escaped-dir'))
      await symlink(join(root, 'ok.pdf'), join(root, 'internal.pdf'))
      const accepted = await readAllowedFile(join(root, 'internal.pdf'), [sibling, root])
      assert.equal(accepted.name, 'ok.pdf')
      assert.equal(new TextDecoder().decode(accepted.bytes), 'document')
      for (const path of [join(root, '..', 'allowed-other', 'secret.pdf'), join(sibling, 'secret.pdf'), join(root, 'escaped.pdf'), join(root, 'escaped-dir', 'secret.pdf'), root]) {
        await assert.rejects(() => readAllowedFile(path, [root]))
      }
      await assert.rejects(() => readAllowedFile('relative.pdf', [root]), /absolute/)
      await assert.rejects(() => readAllowedFile(join(root, 'ok.pdf'), []), /No allowed/)
      assert.throws(() => normalizeFileRoots(['relative']), /绝对路径/)
      assert.deepEqual(normalizeFileRoots([root, root]), [root])
    } finally { await rm(base, { recursive: true, force: true }) }
  })

  test('allows exactly 30 MiB, rejects oversize, empty and nonregular inputs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'outbound-size-'))
    try {
      await writeFile(join(root, 'max.pdf'), 'x'.repeat(MAX_OUTBOUND_FILE_BYTES), 'utf8')
      await writeFile(join(root, 'too-big.pdf'), 'x'.repeat(MAX_OUTBOUND_FILE_BYTES + 1), 'utf8')
      await writeFile(join(root, 'empty.pdf'), '', 'utf8')
      await mkdir(join(root, 'folder'))
      assert.equal((await readAllowedFile(join(root, 'max.pdf'), [root])).bytes.length, MAX_OUTBOUND_FILE_BYTES)
      for (const name of ['too-big.pdf', 'empty.pdf', 'folder']) {
        await assert.rejects(() => readAllowedFile(join(root, name), [root]), /regular file/)
      }
      await writeFile(join(root, 'photo.JPG'), 'image fixture', 'utf8')
      assert.equal((await readAllowedFile(join(root, 'photo.JPG'), [root])).image, true)
    } finally { await rm(root, { recursive: true, force: true }) }
  })
})
