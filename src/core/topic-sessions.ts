import { permissionDenied } from '../feishu/attachments'
import { describeMessageContent, replaceMentionKeys, SenderLabeler, UNTRUSTED_CONTEXT_CLOSE, UNTRUSTED_CONTEXT_OPEN } from '../feishu/context'
import type { FeishuClient, FeishuIncomingMessage, FeishuMessageItem } from '../feishu/types'
import type { BotProfile, BridgeRequestRecord as Row } from '../types'
import { parseAllowedChatIds } from './guard'
import { neutralizeMemberText, safeMemberLabel } from './member-access'
import { digest } from './needs-you-items'
import type { RelayLedger } from './relay-ledger'
import type { RequestEngineEnv } from './request-engine'
import { isPlainObject } from './utils'

const RECENT = 20
const permissionText = '缺少读群消息权限 im:message.group_msg，无法读取话题历史。请每次 @ 机器人后再提问。'

// Read only displayed card elements. Button values, form data and callbacks
// can also contain fields named "text" or "content".
function originalBody(content: string) {
  let card: unknown
  try { card = JSON.parse(content) } catch { return }
  if (isPlainObject(card)) {
    const dsl = card.user_dsl ?? card.json_card
    if (dsl !== undefined) {
      try { card = typeof dsl === 'string' ? JSON.parse(dsl) : dsl } catch { return }
    }
  }
  if (!isPlainObject(card) || card.schema !== '2.0' || !isPlainObject(card.body)) return
  const parts: string[] = []
  const visit = (node: unknown, depth: number) => {
    if (depth > 12) return
    if (Array.isArray(node)) {
      for (const child of node) visit(child, depth + 1)
    } else if (isPlainObject(node)) {
      if ((node.tag === 'markdown' || node.tag === 'plain_text' || node.tag === 'lark_md') &&
          typeof node.content === 'string' && node.content.trim()) parts.push(node.content.trim())
      for (const key of ['text', 'elements', 'columns', 'fields']) visit(node[key], depth + 1)
    }
  }
  visit(card.body.elements, 0)
  if (!parts.length) return
  if (isPlainObject(card.header) && isPlainObject(card.header.title) && typeof card.header.title.content === 'string') {
    parts.unshift(card.header.title.content)
  }
  return '[卡片]\n' + parts.join('\n')
}

const liveCard = (item: FeishuMessageItem) => item.msgType === 'interactive' && !item.deleted

export function topicPrompt(row: Row, prompt: string) {
  return row.topicSession && row.repliedInThread !== false && (row.threadId || row.repliedInThread)
    ? `[RefContext: 按需读取本话题历史，调用 feishu(op="ctx", id="${row.requestId}")，仅作参考]\n${prompt}`
    : prompt
}

export class TopicSessions {
  constructor(private env: RequestEngineEnv, private ledger: RelayLedger) {}

  // Reserve both identities before any reply/webhook. A collision on the server
  // timestamp is deliberately lossy, even when two apps report different IDs.
  async claim(bot: BotProfile, msg: FeishuIncomingMessage, valid: () => boolean, accept: () => Promise<boolean>, mention?: Row, relayBinding?: string) {
    if (msg.inferredTime || !Number.isSafeInteger(msg.createTimeMs) || msg.createTimeMs <= 0 || !msg.messageId) return false
    return this.ledger.claimTopic(bot, msg, valid, accept, mention, relayBinding)
  }

  async resolveThread(client: FeishuClient, chatId: string, progressId: string, signal: AbortSignal) {
    const items = await client.getMessage(progressId, signal)
    return items.find(m => m.messageId === progressId && m.chatId === chatId && !m.upperMessageId)?.threadId
  }

  // Probe on explicit mentions too. Without group_msg the platform may never
  // deliver a follow-up, so waiting for an unmentioned event cannot warn users.
  async readable(bot: BotProfile, row: Pick<Row, 'chatId' | 'threadId' | 'messageId'>, client: FeishuClient) {
    try {
      if (!client.recentMessages) return true
      // If the receipt omitted the new thread ID, probe permission only.
      // Never use the returned chat item as history.
      await client.recentMessages(row.threadId || row.chatId, !!row.threadId, 1, AbortSignal.timeout(2000))
      return true
    } catch (err) {
      if (!permissionDenied(err)) return true
      await this.warn(bot, row, client).catch(() => this.env.log('Topic permission notice unavailable'))
      return false
    }
  }

  private async warn(bot: BotProfile, row: Pick<Row, 'chatId' | 'threadId' | 'messageId'>, client: FeishuClient) {
    const current = this.env.store.getBot(bot.id)
    if (!current || current.appId !== bot.appId || this.env.getClient(bot.id) !== client ||
        !await this.ledger.reservePermissionNotice(current, row.chatId)) return
    await client.replyText({ messageId: row.messageId, text: permissionText, replyInThread: true,
      strictThread: true, uuid: 'perm-' + digest([row.messageId, bot.appId]).slice(0, 40) }).catch(() => this.env.log('Topic permission notice failed'))
  }

  // Rebuild on demand, including after a worker restart. Never use a chat
  // timeline, a caller-supplied anchor, or a cursor from a previous request.
  async history(row: Row, bot: BotProfile) {
    const client = this.env.getClient(bot.id)
    if (row.repliedInThread === false) return
    if (!client?.recentMessages) return null
    const authorized = () => {
      const current = this.env.store.getBot(bot.id)
      return current && this.ledger.sessionAuthorized(row, current) && this.env.getClient(bot.id) === client
    }
    if (!authorized()) return
    const signal = AbortSignal.timeout(4000)
    try {
      const thread = row.threadId || (row.repliedInThread && row.progressMessageId &&
        await this.resolveThread(client, row.chatId, row.progressMessageId, signal))
      if (!thread || !authorized()) return
      const belongs = (m: FeishuMessageItem) => m.chatId === row.chatId && m.threadId === thread && !m.upperMessageId
      const recent = await client.recentMessages(thread, true, RECENT + 2, signal)
      if (!authorized()) return
      const rootId = row.rootId
      const root = rootId && (recent.find(m => m.messageId === rootId && belongs(m)) ??
        (await client.getMessage(rootId, signal).catch(err => {
          if (permissionDenied(err)) throw err
          return []
        })).find(m => m.messageId === rootId && belongs(m)))
      if (!authorized()) return
      const first = root || (await client.recentMessages(thread, true, 1, signal, 'asc')).find(belongs)
      const unique = new Map<string, FeishuMessageItem>()
      for (const item of recent) {
        if (!belongs(item) || item.messageId === first?.messageId || item.messageId === row.progressMessageId ||
            (!row.relayParentRequestId && item.messageId === row.messageId)) continue
        unique.set(item.messageId, item)
      }
      const items = [...unique.values()].sort((a, b) => a.createTimeMs - b.createTimeMs).slice(-RECENT)
      if (first) items.unshift(first)
      if (!authorized()) return
      // Enrich only the already selected messages. A shifting page must not
      // introduce new messages, change the sender or revive a withdrawn card.
      const originals = new Map<string, FeishuMessageItem>()
      const cards = items.filter(liveCard)
      if (cards.length) {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(1000)])
        const reads: Promise<FeishuMessageItem[]>[] = []
        if (cards.some(card => recent.includes(card))) {
          reads.push(client.recentMessages(thread, true, RECENT + 2, deadline, undefined, 'user_card_content'))
        }
        if (first && liveCard(first) && !recent.includes(first)) {
          reads.push(root ? client.getMessage(first.messageId, deadline, 'user_card_content')
            : client.recentMessages(thread, true, 1, deadline, 'asc', 'user_card_content'))
        }
        for (const page of await Promise.allSettled(reads)) {
          if (page.status !== 'fulfilled') continue
          for (const item of page.value) if (belongs(item) && !originals.get(item.messageId)?.deleted) {
            originals.set(item.messageId, item)
          }
        }
        if (!authorized()) return
      }
      return this.renderHistory(row, bot, thread, items, originals)
    } catch (err) {
      if (!permissionDenied(err)) return null
      await this.warn(bot, row, client).catch(() => this.env.log('Topic permission notice unavailable'))
      return
    }
  }

  private renderHistory(row: Row, bot: BotProfile, thread: string, items: FeishuMessageItem[],
    originals: Map<string, FeishuMessageItem>) {
    const labels = new SenderLabeler(row.senderOpenId)
    const senders = new Map<string, { name: string; peer: BotProfile }>()
    for (const peer of this.env.store.listBots()) {
      if (peer.domain !== bot.domain || !parseAllowedChatIds(peer.allowedChatIds).includes(row.chatId)) continue
      const info = this.env.getClient(peer.id)?.getStatus()
      const name = safeMemberLabel(info?.botName || peer.name)
      senders.set(peer.appId, { name, peer })
      if (info?.botOpenId) senders.set(info.botOpenId, { name, peer })
    }
    const answers = new Map<string, string>()
    const visible = new Map(items.filter(liveCard).map(card => [card.messageId, card]))
    if (visible.size) {
      for (const prior of this.env.store.peekRequests()) {
        if (!prior.replyMessageId || !prior.finalAnswer || prior.status !== 'posted' || prior.outcome !== 'completed' ||
            prior.deliveryBlocked || prior.deliveryError || prior.ownerDm || prior.compacted || prior.relayCancelled ||
            prior.chatId !== row.chatId || prior.threadId !== thread || prior.repliedInThread === false) continue
        const card = visible.get(prior.replyMessageId)
        const peer = card?.senderType === 'app' && senders.get(card.senderId ?? '')?.peer
        if (peer && peer.id === prior.botId && peer.appId === prior.appId && this.ledger.sessionAuthorized(prior, peer)) {
          answers.set(prior.replyMessageId, prior.finalAnswer)
        }
      }
    }
    const lines = items.map(item => {
      const sender = item.senderType === 'app' ? senders.get(item.senderId ?? '')?.name ?? 'Bot' : labels.label(item)
      const original = originals.get(item.messageId)
      const withdrawn = item.deleted || original?.deleted
      const body = liveCard(item) && original?.msgType === 'interactive' && !withdrawn &&
        original.senderType === item.senderType && original.senderId === item.senderId && originalBody(original.content)
      let text = withdrawn ? '[消息已撤回]' : replaceMentionKeys(body || describeMessageContent(item.msgType, item.content), item.mentions)
      const answer = answers.get(item.messageId)
      const unavailable = !body && (text === '[卡片]' || /请升级.{0,20}客户端|upgrade (?:your |the )?(?:client|app)/i.test(text))
      if (!withdrawn && liveCard(item) && unavailable) {
        text = answer || '[卡片内容未取到]'
      } else if (!withdrawn && answer && !text.includes(answer)) text += '\n' + answer
      return sender + ': ' + neutralizeMemberText(text).replace(/\n/g, '\n  ')
    })
    return [UNTRUSTED_CONTEXT_OPEN, '[Topic history]', ...lines, UNTRUSTED_CONTEXT_CLOSE].join('\n')
  }
}
