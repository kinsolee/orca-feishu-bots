import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, test } from 'orca/testing'
import { MAX_OUTBOUND_FILE_BYTES, normalizeFileRoots, readAllowedFile } from './outbound-message'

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
