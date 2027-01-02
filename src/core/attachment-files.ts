import { createHash, createHmac } from 'node:crypto'
import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { ATTACHMENT_DOWNLOAD_TIMEOUT_MS, ATTACHMENT_RETENTION_MS, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, sanitizeAttachmentName, type AttachmentRef, type DownloadedAttachment, type FailedAttachment } from '../feishu/attachments'
import type { FeishuClient } from '../feishu/types'
import { createKeyedSerialQueue } from './utils'

// Headless checks and tests must never touch the live directory.
export const attachmentRoot = (): string => process.env.ORCA_FEISHU_BOTS_RUNTIME === 'none'
  ? join(tmpdir(), `orca-feishu-bots-headless-${process.pid}`, 'attachments')
  : join(homedir(), '.orca-feishu-bots', 'attachments')

// Write + traverse, no read: the plugin can create entries and full paths open, but `ls` and globs on the root fail.
const ROOT_MODE = 0o300
const OWN_REQUEST_DIRECTORY = /^req_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const BOT_DIRECTORY = /^bot_[0-9a-f]{32}$/
const withRootLock = createKeyedSerialQueue()
const hasCode = (error: unknown, ...codes: string[]): boolean => codes.includes((error as { code?: string }).code ?? '')

/** Opaque per-bot directory name; not derivable from the stable bot id without the locally stored key. */
export const botDirectory = (key: string, botId: string): string =>
  `bot_${createHmac('sha256', key).update(botId).digest('hex').slice(0, 32)}`

/** The display name of an attachment and the only two file names its download ever creates. */
function cacheNames(ref: AttachmentRef): { name: string; file: string; temporary: string } {
  const name = ref.type === 'audio' ? `${sanitizeAttachmentName(ref.name || 'audio').replace(/\.[^.]*$/, '')}.opus` : sanitizeAttachmentName(ref.name || `${ref.type}.${ref.type === 'image' ? 'jpg' : ref.type === 'media' ? 'mp4' : 'bin'}`)
  const identity = createHash('sha256').update(JSON.stringify([ref.messageId, ref.key, ref.resourceType, ref.type])).digest('hex')
  return { name, file: `${identity}-${name}`, temporary: `${identity}.part` }
}
/** A cache name holding none of the characters `sanitizeAttachmentName` removes. */
const CACHE_NAME = /^([0-9a-f]{64})-[^\u0000-\u001f\u007f-\u009f/\\<>:"|?*\u202a-\u202e\u2066-\u2069[\]]+$/
const fileNames = (refs: AttachmentRef[]): string[] => refs.map(cacheNames).flatMap(({ file, temporary }) => [file, temporary])
/** Lists the names registered for a request next to its directory, because the request record may be gone before the files expire. */
const registerOf = (directory: string): string => `${directory}.json`
const registerText = (requestId: string, files: unknown[]): string => JSON.stringify({ requestId, files })

const isRealDirectory = async (path: string): Promise<boolean> => {
  try { return (await lstat(path)).isDirectory() } catch (error) { if (hasCode(error, 'ENOENT', 'ENOTDIR')) return false; throw error }
}

// Resolve the parent only: some runtimes cannot realpath a directory that lacks read permission.
const isRealRoot = async (root: string): Promise<boolean> =>
  await isRealDirectory(root) && await realpath(dirname(resolve(root))) === dirname(resolve(root))

/** Closes the root. Without `create`, only an existing one, such as a root left listable by a crash or an older version. */
export async function sealRoot(root = attachmentRoot(), create = false): Promise<void> {
  if (create) await mkdir(root, { recursive: true, mode: 0o700 })
  if (await isRealRoot(root)) await withRootLock(root, () => chmod(root, ROOT_MODE))
  else if (create) throw new Error('附件目录必须是本机真实目录')
}

/** Lists the root inside a brief, serialized permission window. */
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

/** The names registered for this request; none if the register is absent. Throws if it is malformed, belongs to another request or contradicts the record. */
async function registeredNames(path: string, refs?: AttachmentRef[]): Promise<string[]> {
  const register = registerOf(path)
  const info = await lstat(register).catch((error) => { if (hasCode(error, 'ENOENT')) return null; throw error })
  if (!info) return fileNames(refs ?? [])
  const text = info.isFile() ? await readFile(register, 'utf8') : 'null' // Links, even dangling ones, are never followed.
  const { files } = JSON.parse(text) as { files?: unknown }
  // Comparing the whole text also rules out another request and unknown fields.
  if (!Array.isArray(files) || !files.length || files.length > MAX_ATTACHMENTS * 2 || text !== registerText(basename(path), files)) throw new Error('附件登记表无效')
  // Each attachment has exactly one cache name, so a derived name such as `<cache name>.txt` cannot be listed next to it.
  const identities = files.filter((_, i) => i % 2 === 0).map((name) => typeof name === 'string' && CACHE_NAME.exec(name)?.[1])
  if (new Set(identities).size * 2 !== files.length || !identities.every((identity, i) => identity && files[i * 2 + 1] === `${identity}.part`)) throw new Error('附件登记表无效')
  if (refs && JSON.stringify(files) !== JSON.stringify(fileNames(refs))) throw new Error('附件登记表与请求记录不符')
  return files
}

/** Removes one expired request directory. Anything in it that was not registered for this request, or a register that cannot be trusted, keeps the whole directory. */
async function expireDirectory(path: string, now: number, refs?: AttachmentRef[], register = false): Promise<void> {
  if (!await isRealDirectory(path) || (await lstat(path)).mtimeMs > now - ATTACHMENT_RETENTION_MS) return
  const entries = await readdir(path, { withFileTypes: true })
  const registered = register ? await registeredNames(path, refs).catch(() => null) : fileNames(refs ?? [])
  if (!registered || !entries.every((entry) => entry.isFile() && registered.includes(entry.name))) return
  for (const entry of entries) await rm(join(path, entry.name), { force: true })
  await rmdir(path)
  if (register) await rm(registerOf(path), { force: true })
}

/**
 * `guard` must call `expire` only while it holds the request's attachment lock, and only if the request cannot need its files.
 * It passes the attachments of the request record, if there still is one.
 * Returns when each directory left in the old layout (directly below the root, owner unknown) expires.
 */
export async function cleanupAttachments(root = attachmentRoot(), now: number, guard: (requestId: string, expire: (refs?: AttachmentRef[]) => Promise<void>) => Promise<void>): Promise<number[]> {
  const oldLayout: number[] = []
  for (const name of await listRoot(root)) {
    const path = join(root, name)
    if (BOT_DIRECTORY.test(name)) {
      for (const child of await readdir(path)) if (OWN_REQUEST_DIRECTORY.test(child)) await guard(child, (refs) => expireDirectory(join(path, child), now, refs, true))
    } else if (OWN_REQUEST_DIRECTORY.test(name)) {
      await guard(name, (refs) => expireDirectory(path, now, refs))
      if (await isRealDirectory(path)) oldLayout.push((await lstat(path)).mtimeMs + ATTACHMENT_RETENTION_MS)
    }
  }
  return oldLayout
}

const ATTACHMENT_DOWNLOAD_CONCURRENCY = 4

export async function downloadAttachments(input: {
  /** Opaque per-bot directory name from `botDirectory`. */
  directory: string; requestId: string; refs: AttachmentRef[]; client: FeishuClient; root?: string; authorize?: () => boolean; signal?: AbortSignal; log?: (message: string) => void
}): Promise<{ attachments: DownloadedAttachment[]; failed: FailedAttachment[] }> {
  if (!BOT_DIRECTORY.test(input.directory)) throw new Error('无效的附件目录标识')
  if (!/^req_[A-Za-z0-9_-]{1,150}$/.test(input.requestId)) throw new Error('无效的附件请求标识')
  if (input.refs.length > MAX_ATTACHMENTS) throw new Error('每个请求最多 20 个附件')
  if (!input.client.downloadAttachment) throw new Error('附件下载不可用')
  const root = input.root ?? attachmentRoot(), directory = join(root, input.directory, input.requestId)
  const outerSignal = input.signal ?? AbortSignal.timeout(ATTACHMENT_DOWNLOAD_TIMEOUT_MS)
  const batchAbort = new AbortController()
  const signal = AbortSignal.any([outerSignal, batchAbort.signal])
  const ensureAuthorized = () => {
    if (input.authorize && !input.authorize()) throw new Error('附件请求授权已失效')
  }
  ensureAuthorized()
  await sealRoot(root, true)
  await privateDirectory(join(root, input.directory))
  await privateDirectory(directory)
  await writeFile(registerOf(directory), registerText(input.requestId, fileNames(input.refs)), { mode: 0o600 })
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
      const names = cacheNames(ref), { name } = names, path = join(directory, names.file), temporary = join(directory, names.temporary)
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
        await rm(temporary, { force: true }) // Left by a crash.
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
