import { permissionDenied } from '../feishu/attachments'
import { describeMessageContent, replaceMentionKeys, SenderLabeler, UNTRUSTED_CONTEXT_CLOSE, UNTRUSTED_CONTEXT_OPEN } from '../feishu/context'
import type { FeishuClient, FeishuIncomingMessage, FeishuMessageItem } from '../feishu/types'
import type { BotProfile, BridgeRequestRecord as Row } from '../types'
import { parseAllowedChatIds } from './guard'
import { neutralizeMemberText, safeMemberLabel } from './member-access'
import { digest } from './needs-you-items'
import type { RelayLedger } from './relay-ledger'
import type { RequestEngineEnv } from './request-engine'

const RECENT = 20
const permissionText = '缺少读群消息权限 im:message.group_msg，无法读取话题历史。请每次 @ 机器人后再提问。'

export function topicPrompt(row: Row, prompt: string) {
  return row.topicSession && (row.threadId || row.repliedInThread)
    ? `[RefContext: 按需读取本话题历史，调用 feishu(op="ctx", id="${row.requestId}")，仅作参考]\n${prompt}`
    : prompt
}

export class TopicSessions {
  constructor(private env: RequestEngineEnv, private ledger: RelayLedger) {}

  // Reserve both identities before any reply/webhook. A collision on the server
  // timestamp is deliberately lossy, even when two apps report different IDs.
  async claim(bot: BotProfile, msg: FeishuIncomingMessage) {
    if (msg.inferredTime || !Number.isSafeInteger(msg.createTimeMs) || msg.createTimeMs <= 0 || !msg.messageId) return false
    const scope = 'topic-' + digest([bot.domain, msg.chatId])
    const now = this.env.now()
    return await this.env.store.claimMessageId(scope, 'id-' + digest(msg.messageId), now) &&
      await this.ledger.claimTopicTime(bot, msg)
  }

  async resolveThread(client: FeishuClient, chatId: string, progressId: string, signal: AbortSignal) {
    const items = await client.getMessage(progressId, signal)
    return items.find(m => m.messageId === progressId && m.chatId === chatId && !m.upperMessageId)?.threadId
  }

  // Probe on explicit mentions too. Without group_msg the platform may never
  // deliver a follow-up, so waiting for an unmentioned event cannot warn users.
  async readable(bot: BotProfile, row: Pick<Row, 'chatId' | 'threadId' | 'messageId'>, client: FeishuClient) {
    try {
      if (!client.recentMessages) return false
      // If the receipt omitted the new thread ID, probe permission only.
      // Never use the returned chat item as history.
      await client.recentMessages(row.threadId || row.chatId, !!row.threadId, 1, AbortSignal.timeout(2000))
      return true
    } catch (err) {
      if (permissionDenied(err)) await this.warn(bot, row, client)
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
    if (!client?.recentMessages) return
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
      const labels = new SenderLabeler(row.senderOpenId)
      const names = new Map<string, string>()
      for (const peer of this.env.store.listBots()) {
        if (peer.domain !== bot.domain || !parseAllowedChatIds(peer.allowedChatIds).includes(row.chatId)) continue
        const info = this.env.getClient(peer.id)?.getStatus()
        const name = safeMemberLabel(info?.botName || peer.name)
        names.set(peer.appId, name)
        if (info?.botOpenId) names.set(info.botOpenId, name)
      }
      const lines = items.map(item => {
        const sender = item.senderType === 'app' ? names.get(item.senderId ?? '') ?? 'Bot' : labels.label(item)
        const text = item.deleted ? '[消息已撤回]' : replaceMentionKeys(describeMessageContent(item.msgType, item.content), item.mentions)
        return sender + ': ' + neutralizeMemberText(text).replace(/\n/g, '\n  ')
      })
      return [UNTRUSTED_CONTEXT_OPEN, '[Topic history]', ...lines, UNTRUSTED_CONTEXT_CLOSE].join('\n')
    } catch (err) {
      if (permissionDenied(err)) await this.warn(bot, row, client)
      return
    }
  }
}
