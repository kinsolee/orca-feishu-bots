import { randomUUID } from 'node:crypto'
import { MessageNotStarted, type FeishuClient, type FeishuReceiveTarget, type FeishuReplyResult } from '../feishu/types'
import { CARD_TEXT_LIMITS, MAX_CARD_BYTES, runeLength, truncateRunes, utf8ByteLength } from '../feishu/cards'
import { fileContent, type OutboundFile } from './outbound-message'

export interface RelayDelivery {
  ref?: string
  beforePatch(id: string): Promise<void>
  beforePost(): Promise<void>
  uuid: string
  fileUuid: string
  part?: 'summary' | 'file'
  beforePart(part: 'summary' | 'file'): Promise<void>
}

interface Destination {
  relay?: RelayDelivery
  client: FeishuClient
  check: () => void
  target?: FeishuReceiveTarget
  anchor?: string
  inThread?: boolean
}

export const retryDone = { ok: false, code: 'unavailable', message: '答复尚未发出。请在连接恢复后用相同请求编号和完整原文重试 done。' } as const
export const uncertainMessage = '投递未确认，可能已部分送达。请核对飞书消息，不要自动重发。'

async function post(destination: Destination, content: { msgType: string; content: string }) {
  const { client, check, target, anchor, inThread } = destination
  const uuid = destination.relay
    ? (content.msgType === 'file' ? destination.relay.fileUuid : destination.relay.uuid)
    : randomUUID()
  await destination.relay?.beforePost()
  check()
  if (anchor ? !client.replyMessage : !target || !client.sendMessage) throw new MessageNotStarted()
  let result: FeishuReplyResult | undefined
  if (anchor) result = await client.replyMessage?.({ messageId: anchor, replyInThread: Boolean(inThread), ...content, uuid }, check, 'active')
  else if (target) result = await client.sendMessage?.({ target, ...content, uuid }, check, 'active')
  if (!result?.messageId) throw new Error(uncertainMessage)
  return result
}

export async function postFile(destination: Destination, file: OutboundFile) {
  const { client, check } = destination
  check()
  const key = await client.uploadMessageFile?.(file, check, 'active')
  if (!key) throw new Error(uncertainMessage)
  return post(destination, fileContent(file, key))
}

export function needsAttachment(text: string, card: Record<string, unknown>) {
  const elements = (card.body as { elements: { content?: string }[] }).elements
  return utf8ByteLength(text) > MAX_CARD_BYTES || runeLength(text) > CARD_TEXT_LIMITS.answer ||
    !elements.some((element) => element.content?.startsWith(text.trim()))
}

export async function postAnswer(destination: Destination, text: string, plain: boolean,
  render: (body: string) => Record<string, unknown>, progressId?: string, inThread = false) {
  const { relay } = destination
  const sendFile = () => postFile(destination, { name: 'reply.md', image: false, bytes: new TextEncoder().encode(text) })
  if (relay?.part === 'file') return sendFile()
  // Measure the actual fitted card including metadata, escaping and any balanced fences.
  let card = render(text)
  const long = needsAttachment(text, card)
  if (long) card = render('**摘要 · 全文见 reply.md**\n\n' + truncateRunes(text.trim(), 500))
  if (long && relay && !relay.part) await relay.beforePart('summary')
  let result: FeishuReplyResult
  if (plain && !long) {
    result = await post(destination, { msgType: 'text', content: JSON.stringify({ text }) })
    if (progressId) {
      try {
        destination.check()
        await destination.client.patchCard(progressId, card, destination.check, 'active')
      } catch { /* The text was already delivered. */ }
    }
  } else if (progressId) {
    await relay?.beforePatch(progressId)
    const patch = async () => {
      destination.check()
      await destination.client.patchCard(progressId, card, destination.check, 'active')
      return { messageId: progressId, repliedInThread: inThread }
    }
    try {
      result = await patch()
    } catch (error) {
      // Only an explicit Feishu rejection permits a second route to the same recipient.
      const { feishuStatus: status, feishuCode: code } = (error ?? {}) as { feishuStatus?: number; feishuCode?: number }
      const gone = relay && (status === 404 || status === 410)
      if (gone || (status && status >= 200 && status < 500 && status !== 408 && Number.isInteger(code) && code !== 0)) {
        result = await post(destination, { msgType: 'interactive', content: JSON.stringify(card) })
      } else {
        if (!relay || error instanceof MessageNotStarted) throw error
        // The first PATCH may already have succeeded. Only repeat the same edit.
        try { result = await patch() } catch { throw error }
      }
    }
  } else {
    result = await post(destination, { msgType: 'interactive', content: JSON.stringify(card) })
  }
  if (long) {
    try {
      await relay?.beforePart('file')
      await sendFile()
    } catch (error) {
      // The summary is already visible, even if the upload never started.
      if (!relay && error instanceof MessageNotStarted) throw new Error(uncertainMessage)
      throw error
    }
  }
  return result
}
