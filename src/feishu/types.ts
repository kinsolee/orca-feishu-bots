import type { BotConnectionSnapshot, FeishuChatType } from '../types'
import type { AttachmentRef } from './attachments'

/** Default per-call HTTP deadline for Feishu OpenAPI requests. */
export const FEISHU_HTTP_TIMEOUT_MS = 15_000
/** Dedicated deadline for `GET /open-apis/bot/v3/info`. */
export const BOT_INFO_TIMEOUT_MS = 5_000

export interface FeishuBotInfo {
  openId?: string
  appName?: string
}

export interface FeishuMention {
  key: string
  openId?: string
  name?: string
}

export interface FeishuIncomingMessage {
  eventId?: string
  messageId: string
  chatId: string
  chatType: FeishuChatType
  rootId?: string
  parentId?: string
  threadId?: string
  senderOpenId: string
  senderUnionId?: string
  inferredSender?: boolean
  inferredTime?: boolean
  senderType: string
  senderName?: string
  messageType: string
  rawContent: string
  text: string
  mentions: FeishuMention[]
  createTimeMs: number
}

export interface FeishuMessageItem {
  messageId: string
  chatId?: string
  threadId?: string
  msgType: string
  content: string
  createTimeMs: number
  senderId?: string
  senderType?: string
  upperMessageId?: string
  deleted?: boolean
  mentions?: FeishuMention[]
}

export interface FeishuReceiveTarget {
  receiveIdType: 'chat_id' | 'open_id'
  receiveId: string
}

export interface FeishuReplyResult {
  messageId: string
  threadId?: string
  repliedInThread: boolean
}

export type FeishuMessageHandler = (
  msg: FeishuIncomingMessage
) => Promise<void | { completion?: Promise<unknown> }>

export type FeishuStatusHandler = (status: BotConnectionSnapshot) => void

// Only raised before a message HTTP request, never for an ambiguous fetch failure.
export class MessageNotStarted extends Error {}

export interface FeishuClient {
  start(onMessage: FeishuMessageHandler, onStatus?: FeishuStatusHandler, onQuestion?: import('./needs-you').QuestionHandler): Promise<void>
  stop(): Promise<void>
  getStatus(): BotConnectionSnapshot
  refreshBotInfo(options?: { force?: boolean }): Promise<FeishuBotInfo>
  addReaction(messageId: string, emojiType: string): Promise<string | null>
  deleteReaction(messageId: string, reactionId: string): Promise<void>
  replyCard(params: {
    messageId: string
    card: Record<string, unknown>
    replyInThread: boolean
    strictThread?: boolean
    uuid?: string
  }): Promise<FeishuReplyResult>
  patchCard(messageId: string, card: Record<string, unknown>, check?: () => void, mode?: 'active'): Promise<void>
  replyText(params: {
    messageId: string
    text: string
    replyInThread: boolean
    strictThread?: boolean
    uuid?: string
  }): Promise<FeishuReplyResult>
  sendCard(params: {
    target: FeishuReceiveTarget
    card: Record<string, unknown>
    uuid?: string
  }, check?: () => void): Promise<{ messageId: string }>
  getMessage(messageId: string, signal?: AbortSignal, cardContent?: 'user_card_content'): Promise<FeishuMessageItem[]>
  getGroupName?(chatId: string, signal: AbortSignal): Promise<string>
  recentMessages?(containerId: string, thread: boolean, limit: number, signal: AbortSignal, order?: 'asc', cardContent?: 'user_card_content'): Promise<FeishuMessageItem[]>
  listAttachmentMessages?(params: { containerId: string; thread: boolean; after: number; before: number }, signal?: AbortSignal): Promise<{ items: FeishuMessageItem[]; incomplete: boolean }>
  downloadAttachment?(ref: AttachmentRef, signal?: AbortSignal): Promise<Uint8Array>
  getChatMemberName?(chatId: string, openId: string, signal?: AbortSignal): Promise<string | undefined>
  sendMessage?(params: { target: FeishuReceiveTarget; msgType: string; content: string; uuid: string }, check?: () => void, mode?: 'active'): Promise<FeishuReplyResult>
  replyMessage?(params: { messageId: string; msgType: string; content: string; replyInThread: boolean; uuid: string }, check?: () => void, mode?: 'active'): Promise<FeishuReplyResult>
  uploadMessageFile?(params: { name: string; bytes: Uint8Array; image: boolean }, check?: () => void, mode?: 'active'): Promise<string>
}

/** Derives a distinct <=50-char idempotency UUID when falling back from `reply_in_thread: true` to `false`. */
export function fallbackReplyUuid(uuid: string | undefined): string | undefined {
  if (!uuid) return undefined
  const suffix = '-fb'
  return `${uuid.slice(0, 50 - suffix.length)}${suffix}`
}
