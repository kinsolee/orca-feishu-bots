import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { ATTACHMENT_RETENTION_MS, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, sanitizeAttachmentName, type AttachmentRef, type DownloadedAttachment } from '../feishu/attachments'
import type { FeishuClient } from '../feishu/types'

export const attachmentRoot = (): string => join(homedir(), '.orca-feishu-bots', 'attachments')

async function privateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 })
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== resolve(path)) throw new Error('附件目录必须是本机真实目录')
  await chmod(path, 0o700)
}

export async function cleanupAttachments(root = attachmentRoot(), now = Date.now()): Promise<void> {
  try {
    const info = await lstat(root)
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(root) !== resolve(root)) return
  } catch (error) { if ((error as { code?: string }).code === 'ENOENT') return; throw error }
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !/^req_[A-Za-z0-9_-]+$/.test(entry.name)) continue
    const path = join(root, entry.name), info = await lstat(path)
    if (info.isDirectory() && !info.isSymbolicLink() && info.mtimeMs <= now - ATTACHMENT_RETENTION_MS) await rm(path, { recursive: true, force: true })
  }
}

export async function downloadAttachments(input: {
  requestId: string; refs: AttachmentRef[]; client: FeishuClient; root?: string; authorize?: () => boolean
}): Promise<DownloadedAttachment[]> {
  if (!/^req_[A-Za-z0-9_-]{1,150}$/.test(input.requestId)) throw new Error('无效的附件请求标识')
  if (input.refs.length > MAX_ATTACHMENTS) throw new Error('每个请求最多 20 个附件')
  if (!input.client.downloadAttachment) throw new Error('附件下载不可用')
  if (input.refs.some((ref) => ref.size !== undefined && ref.size > MAX_ATTACHMENT_BYTES)) throw new Error('附件超过 100MB 上限')
  const root = input.root ?? attachmentRoot(), directory = join(root, input.requestId)
  await privateDirectory(root)
  await privateDirectory(directory)
  const paths: string[] = [], result: DownloadedAttachment[] = []
  try {
    for (const ref of input.refs) {
      if (input.authorize && !input.authorize()) throw new Error('附件请求授权已失效')
      const bytes = await input.client.downloadAttachment(ref)
      if (bytes.byteLength > MAX_ATTACHMENT_BYTES) throw new Error('附件超过 100MB 上限')
      if (input.authorize && !input.authorize()) throw new Error('附件请求授权已失效')
      await privateDirectory(root)
      await privateDirectory(directory)
      const name = ref.type === 'audio' ? `${sanitizeAttachmentName(ref.name || 'audio').replace(/\.[^.]*$/, '')}.opus` : sanitizeAttachmentName(ref.name || `${ref.type}.${ref.type === 'image' ? 'jpg' : ref.type === 'media' ? 'mp4' : 'bin'}`)
      const path = join(directory, `${randomUUID()}-${name}`)
      paths.push(path)
      await writeFile(path, bytes, { mode: 0o600, flag: 'wx' })
      result.push({ path, name, size: bytes.byteLength, type: ref.type })
    }
    if (input.authorize && !input.authorize()) throw new Error('附件请求授权已失效')
    return result
  } catch (error) {
    await Promise.all(paths.map((path) => rm(path, { force: true })))
    throw error
  }
}
