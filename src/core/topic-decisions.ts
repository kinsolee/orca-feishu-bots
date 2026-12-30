import { randomUUID } from 'node:crypto'
import type { CallbackOutcome } from '../bridge/callback-server'
import type { BotProfile, BridgeRequestRecord as Row } from '../types'
import { digest, validId } from './needs-you-items'
import type { DecisionRef, RelayLedger } from './relay-ledger'
import type { RequestEngineEnv } from './request-engine'

type Ask = Pick<DecisionRef, 'bot' | 'uid' | 'event'>
const nonblank = (s: unknown): s is string => typeof s === 'string' && !!s.trim()

// A request ID in arbitrary item text cannot establish public provenance.
// Bind a separate dispatch ticket to one ask and its approved public fields.
// Neither the ticket nor the public text is stored in the request history.
export class TopicDecisions {
  constructor(private env: RequestEngineEnv, private ledger: RelayLedger) {}

  // Opted-in requests must not take the legacy marker-only resume path,
  // even if dispatch never acquires a confirmed thread or a ticket.
  initial(bot: BotProfile, chat: string) {
    return this.ledger.decisionEpoch(bot, chat) ? { decisionTopic: 'unverified' } : {}
  }

  private scope(row: Row) {
    const bot = this.env.store.getBot(row.botId)
    const settings = this.env.getSettings()
    if (!settings.autoConnect || settings.enableGroupRelay === false || !bot?.autoConnect ||
        bot.enableNeedsYou !== true || !bot.needsYouSince || row.decisionSince !== bot.needsYouSince ||
        row.createdAt < bot.needsYouSince || bot.appId !== row.appId || row.targetBot !== bot.targetBot ||
        !this.ledger.authorized(row, bot) || row.deliveryBlocked || row.outcome === 'failed' ||
        row.relayToRequestId || !nonblank(row.threadId) || !nonblank(row.messageId) ||
        row.repliedInThread !== true || (row.topicSession && !this.ledger.sessionAuthorized(row, bot))) return
    const epoch = this.ledger.decisionEpoch(bot, row.chatId)
    const owner = this.env.store.peekOwnerState(bot.id)
    if (!epoch || !owner.ownerDmChatId || !owner.pairedAt || row.createdAt < owner.pairedAt) return
    return digest([epoch, row.requestId, row.createdAt, row.decisionSince, row.relayBinding, owner.ownerDmChatId,
      row.conversationKey, row.chatId, row.threadId, row.rootId, row.messageId, row.topicSession?.epoch])
  }

  private current(row: Row) {
    const binding = this.env.store.getBinding(row.conversationKey)
    return binding?.lastRequestId === row.requestId && binding.lastMessageId === row.messageId &&
      binding.botId === row.botId && binding.appId === row.appId && binding.targetBot === row.targetBot &&
      binding.chatType === 'group' && binding.chatId === row.chatId && binding.threadOrRootId === 'thread:' + row.threadId &&
      this.ledger.decisionConflict(row.requestId) !== 'claimed'
  }

  async instruction(row: Row) {
    const scope = this.scope(row)
    if (!row.decisionTopic || !scope || !this.current(row) || row.decisionAsk) return ''
    const ticket = randomUUID()
    const saved = await this.env.store.updateRequest(row.requestId, r =>
      !r.outcome && !r.decisionAsk && this.scope(r) === scope && this.current(r)
        ? { ...r, decisionTopic: scope, decisionTicketHash: digest(ticket) } : r, { flush: true })
    if (saved?.decisionTicketHash !== digest(ticket)) return ''
    // Binding updates normally coalesce. Persist the exact topic before handing out a ticket.
    await this.env.store.flush()
    const current = this.env.store.peekRequest(row.requestId)
    if (!current || current.outcome || current.decisionTicketHash !== digest(ticket) ||
        this.scope(current) !== scope || !this.current(current)) return ''
    return '\n仅本请求新建且可在本话题公开的决定，ask 后立即在本次派发内调用 ' +
      'feishu(op="bind",id="' + row.requestId + '",st="' + ticket + '",t=<JSON字符串>)。' +
      't 为 [事项owner.botId,事项UID,提问事件ID,版本号,[[题目,选项一,选项二],...]]，按原顺序只填题目和选项标签。自由作答只填题目，仅私聊发卡。' +
      '禁止登记私聊、历史或引用内容，勿公开编号、登记码或答案。登记不替代批准。'
  }

  async register(id: string, ticket: string, data: string): Promise<CallbackOutcome> {
    const denied = { ok: false, code: 'forbidden' } as const
    if (!nonblank(ticket) || data.length > 65536) return denied
    let input: unknown
    try { input = JSON.parse(data) } catch { return denied }
    if (!Array.isArray(input) || input.length !== 5) return denied
    const [bot, uid, event, version, fields] = input
    if (!nonblank(bot) || !nonblank(uid) || !validId(event) || !Number.isSafeInteger(version) || version <= 0 ||
        !Array.isArray(fields) || !fields.length || !fields.every(q => Array.isArray(q) && q.length >= 1 && q.every(nonblank))) return denied
    let registered = false
    await this.env.store.updateRequest(id, r => {
      if (!r.decisionTopic || r.decisionTopic !== this.scope(r) || !this.current(r) || r.outcome ||
          r.decisionAsk || r.decisionTicketHash !== digest(ticket)) return r
      registered = true
      return { ...r, decisionTicketHash: undefined, decisionAsk: digest([bot, uid, event]), decisionDisplay: digest([version, fields]) }
    }, { flush: true })
    return registered ? { ok: true } : denied
  }

  matches(row: Row, { bot, uid, event }: Ask) {
    return !!row.decisionTopic && row.decisionTopic === this.scope(row) && row.decisionAsk === digest([bot, uid, event])
  }

  target(id: string, ask: Ask) {
    const r = this.env.store.peekRequest(id)
    if (!r || !this.matches(r, ask) || !this.current(r) || !r.decisionDisplay) return
    return { scope: r.decisionTopic!, chat: r.chatId, thread: r.threadId!, anchor: r.rootId || r.messageId, display: r.decisionDisplay }
  }
}
