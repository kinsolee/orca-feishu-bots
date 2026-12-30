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

  // An opt-in marker alone grants neither a ticket nor public delivery.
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
        row.relayToRequestId || !nonblank(row.threadId) || !nonblank(row.messageId) || !nonblank(row.progressMessageId) ||
        row.repliedInThread !== true || (row.topicSession && !this.ledger.sessionAuthorized(row, bot))) return
    const epoch = this.ledger.decisionEpoch(bot, row.chatId)
    const owner = this.env.store.peekOwnerState(bot.id)
    if (!epoch || !owner.ownerDmChatId || !owner.pairedAt || row.createdAt < owner.pairedAt) return
    return digest([epoch, row.requestId, row.createdAt, row.decisionSince, row.relayBinding, owner.ownerDmChatId,
      row.conversationKey, row.chatId, row.threadId, row.rootId, row.messageId, row.topicSession?.epoch])
  }

  private current(row: Row) {
    const binding = this.env.store.getBinding(row.conversationKey)
    // A newer message can advance the conversation without moving the original ask.
    return !!binding && (binding.lastRequestId !== row.requestId || binding.lastMessageId === row.messageId) &&
      binding.botId === row.botId && binding.appId === row.appId && binding.targetBot === row.targetBot &&
      binding.chatType === 'group' && binding.chatId === row.chatId && binding.threadOrRootId === 'thread:' + row.threadId &&
      this.ledger.decisionConflict(row.requestId) !== 'claimed'
  }

  async instruction(row: Row) {
    const scope = this.scope(row)
    if (process.env.ORCA_FEISHU_LEGACY_TOOLS === '1' || !row.decisionTopic || !scope || !this.current(row) || row.decisionAsk) return ''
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
    return `[决定登记] 只为本次新建、可在本话题公开的决定，将 Feishu-Request: ${row.requestId} 单独置于 ask 的 context 首行。` +
      'ask 后、done 前立即执行 orca bot item show <编号> --environment local --json。取 x=result.item，q=x.question，' +
      'fields=q.decisions.map(d=>[d.question,...d.replies.map(r=>r.label)])，无 decisions 时用 [[q.text||q.gist]]（仅私聊）。' +
      `调用 feishu(op="bind",id="${row.requestId}",st="${ticket}",t=JSON.stringify([x.owner.botId,x.uid,q.eventId,x.version,fields,x.number]))。` +
      '失败请核对字段后纠正。禁止登记私聊、历史、引用、标题、内部标识或答案。勿公开登记码。登记不替代 Orca 原生批准。\n\n'
  }

  private eligible(row: Row) {
    return !!row.decisionTicketHash && !row.decisionAsk && !row.outcome &&
      !!row.decisionTopic && row.decisionTopic === this.scope(row) && this.current(row)
  }

  awaiting(id: string) {
    const row = this.env.store.peekRequest(id)
    return process.env.ORCA_FEISHU_LEGACY_TOOLS !== '1' && !!row && this.eligible(row)
  }

  async register(id: string, ticket: string, data: string): Promise<CallbackOutcome> {
    const denied = { ok: false, code: 'forbidden' } as const
    const invalid = { ok: false, code: 'invalid_params', message: '请核对当前提问、来源、版本和公开字段后重新登记。' } as const
    if (!nonblank(ticket) || data.length > 65536) return denied
    await this.env.store.load()
    await this.ledger.load()
    const row = this.env.store.peekRequest(id)
    const hash = digest(ticket)
    if (!row || row.decisionTicketHash !== hash || !this.eligible(row)) return denied
    let input: unknown
    try { input = JSON.parse(data) } catch { return invalid }
    if (!Array.isArray(input) || input.length !== 6) return invalid
    const [bot, uid, event, version, fields, number] = input
    if (!nonblank(bot) || !nonblank(uid) || !validId(event) || !Number.isSafeInteger(version) || version <= 0 ||
        !Number.isSafeInteger(number) || number <= 0 || !Array.isArray(fields) || !fields.length ||
        !fields.every(q => Array.isArray(q) && q.length >= 1 && q.every(nonblank))) return invalid

    // Never hold the store lock across the item read. Recheck the grant atomically afterwards.
    const cards = this.env.decisionCards?.()
    const display = digest([version, fields])
    const ask = { bot, uid, event, version, number }
    if (!cards || !await cards.verifyRegistration(row.botId, id, ask, display).catch(() => false)) return invalid
    let registered = false
    await this.env.store.updateRequest(id, r => {
      if (r.decisionTicketHash !== hash || !this.eligible(r)) return r
      registered = true
      return { ...r, decisionTicketHash: undefined, decisionAsk: digest([bot, uid, event]),
        decisionDisplay: display, decisionRegisteredAt: this.env.now() }
    }, { flush: true })
    if (!registered) return denied
    cards.registered(row.botId, id)
    return { ok: true }
  }

  private matches(row: Row, { bot, uid, event }: Ask) {
    return !!row.decisionTopic && row.decisionTopic === this.scope(row) && row.decisionAsk === digest([bot, uid, event])
  }

  target(id: string, ask: Ask, deadline?: number) {
    const r = this.env.store.peekRequest(id)
    if (!r || !this.matches(r, ask) || !this.current(r) || !r.decisionDisplay) return
    if (deadline !== undefined && (!r.decisionRegisteredAt || r.decisionRegisteredAt >= deadline)) return
    return { scope: r.decisionTopic!, chat: r.chatId, thread: r.threadId!, anchor: r.rootId || r.messageId, display: r.decisionDisplay }
  }
}
