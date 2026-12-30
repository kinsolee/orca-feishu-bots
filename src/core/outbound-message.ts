import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { basename, extname, isAbsolute, relative, sep } from 'node:path'
import type { CallbackOutcome } from '../bridge/callback-server'
import { buildNotifyCard } from '../feishu/cards'
import { topicReply } from '../types'
import { canFallbackReply, threadUnsupported } from '../feishu/outbound-policy'
import { MessageNotStarted, type FeishuClient, type FeishuReplyResult } from '../feishu/types'
import type { BridgeRequestRecord } from '../types'
import { alreadySettledOutcome, authorizeDeliveryTarget, authorizeRecordDelivery, resolveEffectiveOwnerDm, type DeliveryEnv } from './request-flow'
import { errText } from './utils'

export interface OutboundMessageInput {
  requestId?: string
  conversationKey?: string
  type: 'text' | 'md' | 'file'
  text?: string
  file?: string
}

export const MAX_OUTBOUND_MESSAGES = 20
export const MAX_OUTBOUND_FILE_BYTES = 30 * 1024 * 1024

export type OutboundFile = Awaited<ReturnType<typeof readAllowedFile>>

export function applyImageLimit(file: OutboundFile): OutboundFile {
  return file.image && file.bytes.length > 10 * 1024 * 1024 ? { ...file, image: false } : file
}

export function fileContent(file: OutboundFile, key: string) {
  const extension = extname(file.name).toLowerCase()
  return { msgType: file.image ? 'image' : extension === '.mp4' ? 'media' : extension === '.opus' ? 'audio' : 'file',
    content: JSON.stringify(file.image ? { image_key: key } : { file_key: key }) }
}

export function normalizeFileRoots(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((root) => typeof root !== 'string' || !isAbsolute(root) || root.includes('\0'))) {
    throw new Error('允许发送文件的根目录必须是绝对路径数组')
  }
  return [...new Set(value as string[])]
}

export async function readAllowedFile(file: string, roots: string[]): Promise<{ name: string; bytes: Uint8Array; image: boolean }> {
  if (!isAbsolute(file) || file.includes('\0')) throw new Error('f must be an absolute file path')
  if (!roots.length) throw new Error('No allowed file roots configured')
  const canonical = await realpath(file)
  let allowed = false
  for (const root of normalizeFileRoots(roots)) {
    const resolvedRoot = await realpath(root)
    const child = relative(resolvedRoot, canonical)
    if (child && child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child)) allowed = true
  }
  if (!allowed) throw new Error('File is outside allowed roots')
  const handle = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_OUTBOUND_FILE_BYTES) throw new Error('File must be a nonempty regular file of at most 30 MB')
    const buffer = new Uint8Array(stat.size + 1)
    let length = 0
    while (length < buffer.length) {
      const result = await handle.read(buffer, length, buffer.length - length, length)
      if (!result.bytesRead) break
      length += result.bytesRead
    }
    if (length !== stat.size || (await realpath(file)) !== canonical) throw new Error('File changed while reading')
    return { name: basename(canonical), bytes: buffer.slice(0, length), image: /\.(png|jpe?g|gif|bmp|webp|ico|tiff?)$/i.test(extname(canonical)) }
  } finally { await handle.close() }
}

export async function sendOutboundContent(
  client: Pick<FeishuClient, 'sendMessage' | 'replyMessage'>,
  target: { chatId: string; messageId?: string; threadId?: string; strictThread?: boolean; ownerDm?: BridgeRequestRecord['ownerDm'] },
  content: { msgType: string; content: string },
  uuid: string
): Promise<FeishuReplyResult> {
  let reply: FeishuReplyResult
  if (target.ownerDm) {
    if (!client.sendMessage) throw new Error('Outbound transport unavailable')
    reply = await client.sendMessage({
      target: target.ownerDm.chatId ? { receiveIdType: 'chat_id', receiveId: target.ownerDm.chatId } : { receiveIdType: 'open_id', receiveId: target.ownerDm.openId },
      ...content, uuid
    })
  } else if (target.messageId) {
    if (!client.replyMessage) throw new Error('Outbound transport unavailable')
    try {
      reply = await client.replyMessage({ messageId: target.messageId, replyInThread: Boolean(target.threadId), ...content, uuid })
    } catch (error) {
      if (target.strictThread && !threadUnsupported(error)) throw error
      if (!canFallbackReply(error)) throw error
      try {
        if (!target.threadId) throw error
        reply = await client.replyMessage({ messageId: target.messageId, replyInThread: false, ...content, uuid: `${uuid.slice(0, 43)}-plain` })
      } catch (fallbackError) {
        if (target.strictThread || !canFallbackReply(fallbackError)) throw fallbackError
        if (!client.sendMessage) throw new Error('Outbound transport unavailable')
        reply = await client.sendMessage({ target: { receiveIdType: 'chat_id', receiveId: target.chatId }, ...content, uuid: `${uuid.slice(0, 43)}-direct` })
      }
    }
  } else {
    if (!client.sendMessage) throw new Error('Outbound transport unavailable')
    reply = await client.sendMessage({ target: { receiveIdType: 'chat_id', receiveId: target.chatId }, ...content, uuid })
  }
  if (!reply.messageId) throw new Error('Feishu returned no message_id')
  return reply
}

export async function deliverOutboundMessage(env: DeliveryEnv, input: OutboundMessageInput): Promise<CallbackOutcome> {
  if (Boolean(input.requestId) === Boolean(input.conversationKey) || !['text', 'md', 'file'].includes(input.type) || (input.type === 'file' ? !input.file : !input.text?.trim())) return { ok: false, code: 'invalid_params', message: 'Invalid msg parameters' }
  const record = input.requestId ? env.store.getRequest(input.requestId) : undefined
  const binding = input.conversationKey ? env.store.getBinding(input.conversationKey) : undefined
  if (input.requestId ? !record || record.kind === 'notify' : !binding) return { ok: false, code: 'not_found', message: 'Unknown id or ck' }
  if (record && (record.outcome || record.status === 'posted')) return alreadySettledOutcome(record)
  const target = record ?? binding!
  const authorize = () => {
    const bot = env.getBot(target.botId)
    if (!bot?.enableOutboundMessages) throw new Error('Outbound messages are disabled for this bot')
    const ownerState = env.store.getOwnerState(bot.id)
    if (record) {
      const auth = authorizeRecordDelivery(env, record)
      if (!auth.ok) throw new Error(auth.message)
    } else {
      const auth = authorizeDeliveryTarget(binding!, bot, ownerState)
      if (!auth.allowed) throw new Error(auth.message)
    }
    return { bot, ownerDm: resolveEffectiveOwnerDm(target, bot, ownerState) }
  }
  let authorized: ReturnType<typeof authorize>
  try { authorized = authorize() }
  catch (err) { return { ok: false, code: 'forbidden', message: errText(err) } }
  const client = env.getClient(target.botId)
  if (!client) return { ok: false, code: 'unavailable', message: 'Feishu transport offline' }
  if (record && (record.outboundMessageCount ?? 0) >= MAX_OUTBOUND_MESSAGES) return { ok: false, code: 'invalid_params', message: 'msg limit reached (20 per request)' }
  let file: Awaited<ReturnType<typeof readAllowedFile>> | undefined
  const fileRoots = JSON.stringify(authorized.bot.allowedFileRoots ?? [])
  if (input.type === 'file') {
    try { file = await readAllowedFile(input.file!, authorized.bot.allowedFileRoots ?? []) }
    catch (err) { return { ok: false, code: 'invalid_params', message: errText(err) } }
  }
  const uuid = randomUUID()
  let content = input.type === 'text'
    ? { msgType: 'text', content: JSON.stringify({ text: input.text }) }
    : { msgType: 'interactive', content: JSON.stringify(buildNotifyCard({ botName: target.targetBot, notifyId: uuid, text: input.text ?? '' })) }
  try {
    authorized = authorize()
    if (file && JSON.stringify(authorized.bot.allowedFileRoots ?? []) !== fileRoots) throw new Error('Allowed file roots changed; retry after checking the new configuration')
    if (record) {
      if (!await env.store.updateRequest(record.requestId, (cur) => ({ ...cur, outboundMessageCount: (cur.outboundMessageCount ?? 0) + 1, updatedAt: env.now() }))) throw new Error('Request no longer exists')
      await env.store.flush()
    }
    if (file) {
      if (!client.uploadMessageFile) throw new Error('File upload transport unavailable')
      if (authorized.bot.enableActiveMessaging) file = applyImageLimit(file)
      content = fileContent(file, await client.uploadMessageFile(file))
    }
    authorized = authorize()
    if (file && JSON.stringify(authorized.bot.allowedFileRoots ?? []) !== fileRoots) throw new Error('Allowed file roots changed during upload')
    const reply = await sendOutboundContent(client, {
      chatId: target.chatId, ownerDm: authorized.ownerDm, strictThread: !!target.topicSession,
      ...(record ? { messageId: record.messageId, threadId: topicReply(record) ? record.threadId || record.messageId : undefined } : binding!.chatType === 'group' && !binding!.threadOrRootId.startsWith('dm:') ? { messageId: binding!.lastMessageId, threadId: binding!.threadOrRootId.startsWith('thread:') ? binding!.threadOrRootId : undefined } : {})
    }, content, uuid)
    env.emitSnapshot()
    return { ok: true, message_id: reply.messageId }
  } catch (err) { return { ok: false, code: 'delivery_failed', message: errText(err) } }
}

export async function deliverFinalText(
  env: DeliveryEnv, client: FeishuClient, record: BridgeRequestRecord,
  ownerDm: BridgeRequestRecord['ownerDm'], text: string, uuid: string, card: Record<string, unknown>
) {
  await env.relay?.beforePost()
  try {
    const reply = await sendOutboundContent(client, { chatId: record.chatId, messageId: record.messageId, threadId: topicReply(record) ? record.threadId || record.messageId : undefined, strictThread: !!record.topicSession, ownerDm }, { msgType: 'text', content: JSON.stringify({ text }) }, uuid)
    if (record.progressMessageId && (!ownerDm || record.ownerDm)) {
      await client.patchCard(record.progressMessageId, card).catch((err) => env.log(`text completion card update failed: ${errText(err)}`))
    }
    return { ok: true as const, reply, patched: false }
  } catch (err) { return { ok: false as const, error: errText(err), retryable: !!env.relay && err instanceof MessageNotStarted } }
}
