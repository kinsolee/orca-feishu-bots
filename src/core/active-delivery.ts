import { randomUUID } from 'node:crypto'
import type { FeishuClient, FeishuReceiveTarget, FeishuReplyResult } from '../feishu/types'
import { CARD_TEXT_LIMITS, MAX_CARD_BYTES, runeLength, truncateRunes, utf8ByteLength } from '../feishu/cards'
import { fileContent, type OutboundFile } from './outbound-message'

interface Destination {
  client: FeishuClient
  check: () => void
  target?: FeishuReceiveTarget
  anchor?: string
  inThread?: boolean
}

export const uncertainMessage = '投递未确认，可能已部分送达。请核对飞书消息，不要自动重发。'

async function post(destination: Destination, content: { msgType: string; content: string }) {
  const { client, check, target, anchor, inThread } = destination
  const uuid = randomUUID()
  check()
  let result: FeishuReplyResult | undefined
  if (anchor) result = await client.replyMessage?.({ messageId: anchor, replyInThread: Boolean(inThread), ...content, uuid }, check)
  else if (target) result = await client.sendMessage?.({ target, ...content, uuid }, check)
  if (!result?.messageId) throw new Error(uncertainMessage)
  return result
}

export async function postFile(destination: Destination, file: OutboundFile) {
  const { client, check } = destination
  check()
  const key = await client.uploadMessageFile?.(file, check)
  if (!key) throw new Error(uncertainMessage)
  return post(destination, fileContent(file, key))
}

export async function postAnswer(destination: Destination, text: string, plain: boolean,
  render: (body: string) => Record<string, unknown>, progressId?: string, inThread = false) {
  // Measure the actual fitted card including metadata, escaping and any balanced fences.
  let card = render(text)
  const elements = (card.body as { elements: { content?: string }[] }).elements
  const long = utf8ByteLength(text) > MAX_CARD_BYTES || runeLength(text) > CARD_TEXT_LIMITS.answer ||
    !elements.some((element) => element.content?.startsWith(text.trim()))
  if (long) card = render('**摘要 · 全文见 reply.md**\n\n' + truncateRunes(text.trim(), 500))
  let result: FeishuReplyResult
  if (plain && !long) {
    result = await post(destination, { msgType: 'text', content: JSON.stringify({ text }) })
    if (progressId) {
      destination.check()
      await destination.client.patchCard(progressId, card, destination.check).catch(() => undefined)
    }
  } else if (progressId) {
    destination.check()
    await destination.client.patchCard(progressId, card, destination.check)
    result = { messageId: progressId, repliedInThread: inThread }
  } else {
    result = await post(destination, { msgType: 'interactive', content: JSON.stringify(card) })
  }
  if (long) {
    await postFile(destination, { name: 'reply.md', image: false, bytes: new TextEncoder().encode(text) })
  }
  return result
}
