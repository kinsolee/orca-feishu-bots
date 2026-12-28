import { createHash, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { ATTACHMENT_DOWNLOAD_TIMEOUT_MS, ATTACHMENT_RETENTION_MS, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, sanitizeAttachmentName, type AttachmentRef, type DownloadedAttachment, type FailedAttachment } from '../feishu/attachments'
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

const ATTACHMENT_DOWNLOAD_CONCURRENCY = 4

export async function downloadAttachments(input: {
  requestId: string; refs: AttachmentRef[]; client: FeishuClient; root?: string; authorize?: () => boolean; signal?: AbortSignal; log?: (message: string) => void
}): Promise<{ attachments: DownloadedAttachment[]; failed: FailedAttachment[] }> {
  if (!/^req_[A-Za-z0-9_-]{1,150}$/.test(input.requestId)) throw new Error('无效的附件请求标识')
  if (input.refs.length > MAX_ATTACHMENTS) throw new Error('每个请求最多 20 个附件')
  if (!input.client.downloadAttachment) throw new Error('附件下载不可用')
  const root = input.root ?? attachmentRoot(), directory = join(root, input.requestId)
  const outerSignal = input.signal ?? AbortSignal.timeout(ATTACHMENT_DOWNLOAD_TIMEOUT_MS)
  const batchAbort = new AbortController()
  const signal = AbortSignal.any([outerSignal, batchAbort.signal])
  const ensureAuthorized = () => {
    if (input.authorize && !input.authorize()) throw new Error('附件请求授权已失效')
  }
  ensureAuthorized()
  await privateDirectory(root)
  await privateDirectory(directory)
  const paths: string[] = []
  type SlotResult = { attachment?: DownloadedAttachment; failed?: FailedAttachment }
  const slots = new Array<SlotResult | undefined>(input.refs.length)
  let nextIndex = 0
  let fatalError: unknown
  let hasFatal = false

  const worker = async (): Promise<void> => {
    while (true) {
      if (hasFatal) return
      const index = nextIndex++
      if (index >= input.refs.length) return
      const ref = input.refs[index]
      try {
        ensureAuthorized()
      } catch (err) {
        if (!hasFatal) {
          hasFatal = true
          fatalError = err
          batchAbort.abort(err)
        }
        return
      }
      const name = ref.type === 'audio' ? `${sanitizeAttachmentName(ref.name || 'audio').replace(/\.[^.]*$/, '')}.opus` : sanitizeAttachmentName(ref.name || `${ref.type}.${ref.type === 'image' ? 'jpg' : ref.type === 'media' ? 'mp4' : 'bin'}`)
      const identity = createHash('sha256').update(JSON.stringify([ref.messageId, ref.key, ref.resourceType, ref.type])).digest('hex')
      const path = join(directory, `${identity}-${name}`)
      const temporary = join(directory, `${randomUUID()}.part`)
      try {
        if (ref.size !== undefined && ref.size > MAX_ATTACHMENT_BYTES) throw new Error('附件超过 100MB 上限')
        try {
          const cached = await lstat(path)
          if (!cached.isFile() || cached.isSymbolicLink()) throw new Error('附件缓存必须是本机真实文件')
          if (cached.size > 0 && cached.size <= MAX_ATTACHMENT_BYTES && (ref.size === undefined || ref.size === cached.size)) {
            await chmod(path, 0o600)
            slots[index] = { attachment: { path, name, size: cached.size, type: ref.type } }
            continue
          }
        } catch (error) { if ((error as { code?: string }).code !== 'ENOENT') throw error }
        signal.throwIfAborted()
        const bytes = await abortableDownload(() => input.client.downloadAttachment!(ref, signal), signal)
        if (bytes.byteLength > MAX_ATTACHMENT_BYTES) throw new Error('附件超过 100MB 上限')
        if (!bytes.byteLength) throw new Error('附件下载无内容')
        ensureAuthorized()
        signal.throwIfAborted()
        await writeFile(temporary, bytes, { mode: 0o600, flag: 'wx' })
        ensureAuthorized()
        signal.throwIfAborted()
        await rename(temporary, path)
        paths.push(path)
        slots[index] = { attachment: { path, name, size: bytes.byteLength, type: ref.type } }
      } catch (error) {
        try {
          ensureAuthorized()
        } catch (authError) {
          if (!hasFatal) {
            hasFatal = true
            fatalError = authError
            batchAbort.abort(authError)
          }
          return
        }
        if (hasFatal) return
        const details = error as { message?: string; name?: string; code?: string; feishuCode?: number; feishuStatus?: number }
        const code = details.message?.includes('100MB') ? 'too_large' : outerSignal.aborted || details.name === 'TimeoutError' || details.name === 'AbortError' ? 'timeout' : details.message === '附件下载无内容' ? 'empty' : details.feishuStatus === 403 || details.feishuCode === 230027 || details.feishuCode === 99991672 ? 'forbidden' : 'unavailable'
        const reasons = { too_large: '附件超过 100MB 上限', timeout: '本次附件下载总时限已到，请重试；已完成的文件会复用', empty: '附件响应为空', forbidden: '没有读取该附件的权限', unavailable: '附件下载失败，请检查网络、资源和本机目录' }
        const status = typeof details.feishuStatus === 'number' ? ` HTTP=${details.feishuStatus}` : ''
        const apiCode = typeof details.feishuCode === 'number' ? ` feishuCode=${details.feishuCode}` : ''
        slots[index] = { failed: { name, type: ref.type, code, reason: reasons[code] + status + apiCode } }
        input.log?.(`attachment download failed for ${input.requestId} item=${index + 1} code=${code}${status}${apiCode}`)
      } finally { await rm(temporary, { force: true }) }
    }
  }

  try {
    const workerCount = Math.min(ATTACHMENT_DOWNLOAD_CONCURRENCY, input.refs.length)
    await Promise.all(Array.from({ length: workerCount }, () => worker()))
    ensureAuthorized()
    if (hasFatal) throw fatalError
    const attachments: DownloadedAttachment[] = []
    const failed: FailedAttachment[] = []
    for (const slot of slots) {
      if (slot?.attachment) attachments.push(slot.attachment)
      else if (slot?.failed) failed.push(slot.failed)
    }
    return { attachments, failed }
  } catch (error) {
    await Promise.all(paths.map((path) => rm(path, { force: true })))
    throw error
  }
}

async function abortableDownload(download: () => Promise<Uint8Array>, signal: AbortSignal): Promise<Uint8Array> {
  signal.throwIfAborted()
  return new Promise<Uint8Array>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('附件下载超时'))
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve().then(download).then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}
