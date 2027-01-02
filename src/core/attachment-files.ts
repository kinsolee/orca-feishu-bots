import { createHash, createHmac, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { ATTACHMENT_DOWNLOAD_TIMEOUT_MS, ATTACHMENT_RETENTION_MS, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, sanitizeAttachmentName, type AttachmentRef, type DownloadedAttachment, type FailedAttachment } from '../feishu/attachments'
import type { FeishuClient } from '../feishu/types'
import { createKeyedSerialQueue } from './utils'

// Headless checks and tests must never touch the live directory.
export const attachmentRoot = (): string => process.env.ORCA_FEISHU_BOTS_RUNTIME === 'none'
  ? join(tmpdir(), `orca-feishu-bots-headless-${process.pid}`, 'attachments')
  : join(homedir(), '.orca-feishu-bots', 'attachments')

// Write + traverse, no read: the plugin can create entries and full paths open, but `ls` and globs on the root fail.
const ROOT_MODE = 0o300
const REQUEST_DIRECTORY = /^req_[A-Za-z0-9_-]{1,150}$/
const BOT_DIRECTORY = /^bot_[0-9a-f]{32}$/
const withRootLock = createKeyedSerialQueue()
const hasCode = (error: unknown, ...codes: string[]): boolean => codes.includes((error as { code?: string }).code ?? '')

/** Opaque per-bot directory name; not derivable from the bot name without the locally stored key. */
export const botDirectory = (key: string, botName: string): string =>
  `bot_${createHmac('sha256', key).update(botName.trim().toLowerCase()).digest('hex').slice(0, 32)}`

const isRealDirectory = async (path: string): Promise<boolean> => {
  try { return (await lstat(path)).isDirectory() } catch (error) { if (hasCode(error, 'ENOENT', 'ENOTDIR')) return false; throw error }
}

// Resolve the parent only: some runtimes cannot realpath a directory that lacks read permission.
const isRealRoot = async (root: string): Promise<boolean> =>
  await isRealDirectory(root) && await realpath(dirname(resolve(root))) === dirname(resolve(root))

async function sealRoot(root: string): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 })
  if (!await isRealRoot(root)) throw new Error('附件目录必须是本机真实目录')
  await withRootLock(root, () => chmod(root, ROOT_MODE))
}

/** Lists the root inside a brief, serialized permission window; also repairs a root left open by a crash. */
async function listRoot(root: string): Promise<string[]> {
  if (!await isRealRoot(root)) return []
  return withRootLock(root, async () => {
    try {
      await chmod(root, 0o700)
      return (await readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
    } finally { await chmod(root, ROOT_MODE) }
  })
}

async function privateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 })
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== resolve(path)) throw new Error('附件目录必须是本机真实目录')
  await chmod(path, 0o700)
}

export async function cleanupAttachments(root = attachmentRoot(), now = Date.now()): Promise<void> {
  const expire = async (path: string): Promise<void> => {
    if (await isRealDirectory(path) && (await lstat(path)).mtimeMs <= now - ATTACHMENT_RETENTION_MS) await rm(path, { recursive: true, force: true })
  }
  for (const name of await listRoot(root)) {
    if (REQUEST_DIRECTORY.test(name)) await expire(join(root, name))
    else if (BOT_DIRECTORY.test(name)) {
      for (const child of await readdir(join(root, name))) if (REQUEST_DIRECTORY.test(child)) await expire(join(root, name, child))
    }
  }
}

/** Request directories still in the pre-isolation layout (directly below the root). */
export const legacyRequestDirectories = async (root = attachmentRoot()): Promise<string[]> =>
  (await listRoot(root)).filter((name) => REQUEST_DIRECTORY.test(name))

/** Atomically moves one legacy directory without opening files. rename keeps its mtime, so retention is unchanged. */
export async function moveLegacyDirectory(input: { root?: string; directory: string; requestId: string; apply: boolean }): Promise<'movable' | 'moved' | 'conflict' | 'gone'> {
  const root = input.root ?? attachmentRoot(), source = join(root, input.requestId), target = join(root, input.directory, input.requestId)
  if (!await isRealDirectory(source)) return 'gone'
  try { if ((await readdir(target)).length) return 'conflict' } catch (error) { if (!hasCode(error, 'ENOENT')) return 'conflict' }
  if (!input.apply) return 'movable'
  await privateDirectory(join(root, input.directory))
  try { await rename(source, target) } catch (error) { if (hasCode(error, 'ENOTEMPTY', 'EEXIST', 'ENOTDIR')) return 'conflict'; throw error }
  return 'moved'
}

const ATTACHMENT_DOWNLOAD_CONCURRENCY = 4

export async function downloadAttachments(input: {
  /** Opaque per-bot directory name from `botDirectory`. */
  directory: string; requestId: string; refs: AttachmentRef[]; client: FeishuClient; root?: string; authorize?: () => boolean; signal?: AbortSignal; log?: (message: string) => void
}): Promise<{ attachments: DownloadedAttachment[]; failed: FailedAttachment[] }> {
  if (!BOT_DIRECTORY.test(input.directory)) throw new Error('无效的附件目录标识')
  if (!REQUEST_DIRECTORY.test(input.requestId)) throw new Error('无效的附件请求标识')
  if (input.refs.length > MAX_ATTACHMENTS) throw new Error('每个请求最多 20 个附件')
  if (!input.client.downloadAttachment) throw new Error('附件下载不可用')
  const root = input.root ?? attachmentRoot(), directory = join(root, input.directory, input.requestId), legacy = join(root, input.requestId)
  const outerSignal = input.signal ?? AbortSignal.timeout(ATTACHMENT_DOWNLOAD_TIMEOUT_MS)
  const batchAbort = new AbortController()
  const signal = AbortSignal.any([outerSignal, batchAbort.signal])
  const ensureAuthorized = () => {
    if (input.authorize && !input.authorize()) throw new Error('附件请求授权已失效')
  }
  ensureAuthorized()
  await sealRoot(root)
  await privateDirectory(join(root, input.directory))
  await privateDirectory(directory)
  // Files fetched before the per-bot layout stay usable in place; anything new goes to the bot's own directory.
  const reusable = await isRealDirectory(legacy) ? [directory, legacy] : [directory]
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
        let reused: DownloadedAttachment | undefined
        for (const parent of reusable) {
          const candidate = join(parent, `${identity}-${name}`)
          try {
            const cached = await lstat(candidate)
            if (!cached.isFile() || cached.isSymbolicLink()) throw new Error('附件缓存必须是本机真实文件')
            if (cached.size > 0 && cached.size <= MAX_ATTACHMENT_BYTES && (ref.size === undefined || ref.size === cached.size)) {
              await chmod(candidate, 0o600)
              reused = { path: candidate, name, size: cached.size, type: ref.type }
              break
            }
          } catch (error) { if (!hasCode(error, 'ENOENT')) throw error }
        }
        if (reused) { slots[index] = { attachment: reused }; continue }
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
