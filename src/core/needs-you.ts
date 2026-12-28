// Owner-DM port of yakwu/orca-feishu-bots 0.9.1 NeedsYou (© 2026 yakwu, MIT).
import { randomUUID } from 'node:crypto'
import { jsonByteLength, MAX_CARD_BYTES } from '../feishu/cards'
import { questionCard, readAnswers, statusCard, type QuestionAction, type QuestionHandler } from '../feishu/needs-you'
import type { FeishuClient } from '../feishu/types'
import { decisionRequest, digest, outcome, questionOf, validId, type Detail, type Item, type ItemReader } from './needs-you-items'
import { resolveBotRoutes } from './routes'
import { BoundedCollection, type BridgeStore, type KeyValueStorage } from './store'
import { createSerialQueue, unrefTimer } from './utils'
import type { BotDispatcher } from './webhook'

export const CARD_KEY = 'feishu-bots:needs-you:v1'
export interface QuestionOptions {
  reader: ItemReader
  storage: KeyValueStorage
  dispatcher: BotDispatcher
}
interface Environment extends QuestionOptions {
  store: BridgeStore
  client(id: string): FeishuClient | undefined
  log(message: string): void
}
interface Binding {
  botId: string; appId: string; owner: string; chat: string; target: string; webhookUrl: string
  scope: string; since: number; client: FeishuClient
}
interface Entry {
  scope: string; since: number; uid: string; number: number; bot: string; event: string; version: number
  nonce: string; messageId?: string; commentHash?: string; waiting?: boolean
}
const key = (e: Entry) => digest([e.uid, e.event])
const nonceFor = (e: Entry) => (choice?: number) => digest([e.nonce, choice ?? 'form'])
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0
const refused = { type: 'error', content: '无法使用这张卡片，请在 Orca 核对。' } as const

export class NeedsYou {
  private readonly serial = createSerialQueue()
  private readonly cards: BoundedCollection
  private readonly pending = new Map<string, Entry>()
  private readonly busy = new Set<string>()
  private timer?: ReturnType<typeof setInterval>
  private scanning = false
  private receiptDirty = false
  private loaded = false
  private stopped = false

  constructor(private env: Environment) {
    this.cards = new BoundedCollection(env.storage, CARD_KEY)
  }

  start() {
    this.timer = unrefTimer(setInterval(() => void this.poll(), 30_000))
  }

  async stop() {
    this.stopped = true
    clearInterval(this.timer)
    await this.serial(async () => {})
  }

  private binding(botId: string): Binding | undefined {
    if (this.stopped) return
    const bot = this.env.store.getBot(botId)
    if (!bot?.autoConnect || bot.enableNeedsYou !== true || !bot.needsYouSince || !bot.webhookUrl) return
    const client = this.env.client(botId)
    if (client?.getStatus().state !== 'connected') return
    const { ownerOpenId: owner, ownerDmChatId: chat, pairedAt } = this.env.store.getOwnerState(botId)
    if (!owner || !chat || !positive(pairedAt) || !positive(bot.needsYouSince)) return
    // Opt-in covers only this profile's primary bot. Never guess which owner a shared route belongs to.
    const target = bot.targetBot, webhookUrl = bot.webhookUrl
    if (resolveBotRoutes(bot).defaultRoute.webhookUrl !== webhookUrl) return
    if (this.env.store.listBots().some(other => other.id !== botId &&
      (other.appId === bot.appId || resolveBotRoutes(other).routes.some(r => r.name.toLowerCase() === target.toLowerCase())))) return
    const since = Math.max(bot.needsYouSince, pairedAt)
    const scope = digest([botId, bot.appId, bot.domain, owner, chat, target, webhookUrl, pairedAt])
    return { botId, appId: bot.appId, owner, chat, target, webhookUrl, scope, since, client }
  }

  private check(b: Binding) {
    const current = this.binding(b.botId)
    if (current?.client !== b.client || current.scope !== b.scope || current.since !== b.since) throw new Error('Binding changed')
  }

  private async load() {
    if (this.loaded) return
    const entries = await this.cards.load() as unknown as Entry[]
    for (const e of entries) {
      if (!e?.scope || !positive(e.since) || !e.uid || !positive(e.number) || !e.bot || !validId(e.event) || !positive(e.version) || !e.nonce) {
        throw new Error('Invalid decision store')
      }
    }
    for (const e of entries) this.pending.set(key(e), e)
    this.loaded = true
  }

  // A reservation must be durable before either external side effect. A missing
  // message id after a crash means unknown delivery, never permission to resend.
  private async save(e: Entry, remove = false) {
    const next = new Map(this.pending)
    if (remove) next.delete(key(e))
    else next.set(key(e), e)
    await this.cards.save([...next.values()])
    this.receiptDirty = false
    if (remove) this.pending.delete(key(e))
    else this.pending.set(key(e), e)
  }

  async poll() {
    if (this.stopped || this.scanning) return
    this.scanning = true
    try {
      for (const bot of this.env.store.listBots()) {
        const b = this.binding(bot.id)
        if (!b) continue
        try {
          await this.serial(async () => {
            await this.load()
            if (this.receiptDirty) {
              await this.cards.save([...this.pending.values()])
              this.receiptDirty = false
            }
          })
          for (const e of [...this.pending.values()]) {
            if (e.scope !== b.scope || !e.messageId) continue
            this.check(b)
            await this.serial(async () => {
              if (this.pending.get(key(e)) === e) await this.reconcile(b, e)
            }).catch(() => this.env.log('Needs you: reconciliation deferred'))
          }
          await this.scan(b)
        } catch { this.env.log('Needs you: scan deferred') }
      }
    } finally { this.scanning = false }
  }

  private async scan(b: Binding) {
    const cursors = new Set<string>()
    let cursor: string | undefined
    do {
      this.check(b)
      const page = await this.env.reader.list(b.target, cursor)
      for (const item of page.items) {
        const event = item.question?.eventId
        if ((item.lastActivityAt !== undefined && item.lastActivityAt <= b.since) ||
            item.people?.length || !validId(event) || item.status !== 'needs_you' || !positive(item.number) || !item.uid ||
            !page.botId || item.owner.botId !== page.botId || item.owner.name !== b.target) continue
        const entry: Entry = { scope: b.scope, since: b.since, uid: item.uid, number: item.number, bot: page.botId,
          event, version: item.version, nonce: randomUUID() }
        if (this.pending.has(key(entry))) continue
        this.check(b)
        await this.serial(() => this.post(b, entry)).catch(() => this.env.log('Needs you: could not verify or send card'))
      }
      cursor = page.nextCursor
      if (!cursor || cursors.has(cursor)) return
      cursors.add(cursor)
    } while (cursors.size < 100)
  }

  private async detail(b: Binding, e: Entry): Promise<Detail> {
    // Include the ask itself for context, without walking the item's older history.
    const id = Number(e.event.slice(1))
    let after = id > 1 ? 'e' + (id - 1) : undefined
    const events: Detail['events'] = []
    const cursors = new Set<string>()
    let version: number | undefined
    while (cursors.size < 100) {
      this.check(b)
      const page = await this.env.reader.show(e.number, after)
      this.check(b)
      const { item, nextCursor } = page
      if (item.uid !== e.uid || item.number !== e.number || !item.status || !positive(item.version) ||
          (version !== undefined && version !== item.version)) throw new Error('Inconsistent item')
      version = item.version
      events.push(...page.events)
      if (!nextCursor) return { item, events }
      if (!validId(nextCursor) || cursors.has(nextCursor)) break
      cursors.add(nextCursor)
      after = nextCursor
    }
    throw new Error('Incomplete history')
  }

  private current(b: Binding, e: Entry, item: Item) {
    return !item.people?.length && item.owner.botId === e.bot && item.owner.name === b.target &&
      item.status === 'needs_you' && item.question?.eventId === e.event
  }

  private async post(b: Binding, e: Entry) {
    const detail = await this.detail(b, e)
    if (!this.current(b, e, detail.item) || this.pending.has(key(e))) return
    const ask = detail.events.find(event => event.id === e.event)
    if (!ask || ask.actor.kind !== 'bot' || ask.actor.botId !== e.bot || !(ask.at > b.since)) return
    e.version = detail.item.version
    const card = questionCard(questionOf(detail), nonceFor(e))
    if (jsonByteLength(card) > MAX_CARD_BYTES) throw new Error('Oversized card')
    await this.save(e)
    // Release only if our guard prevented the POST (including after token refresh).
    let prevented = false
    const beforePost = () => {
      try { this.check(b) } catch (error) { prevented = true; throw error }
    }
    let messageId: string
    try {
      beforePost()
      const receipt = await b.client.sendCard({
        card, uuid: key(e).slice(0, 40), target: { receiveIdType: 'open_id', receiveId: b.owner }
      }, beforePost)
      messageId = receipt.messageId
    } catch (error) {
      if (prevented) await this.save(e, true)
      throw error
    }
    if (!messageId) throw new Error('Unknown delivery')
    // Keep the receipt in memory even if saving fails. A later poll can repair it.
    e.messageId = messageId
    this.receiptDirty = true
    await this.save(e)
  }

  private async patch(b: Binding, e: Entry, card: Record<string, unknown>) {
    this.check(b)
    await b.client.patchCard(e.messageId!, card, () => this.check(b))
  }

  private async reconcile(b: Binding, e: Entry, action?: QuestionAction) {
    const detail = await this.detail(b, e)
    const { item } = detail
    const answer = !item.people?.length && item.owner.botId === e.bot && item.owner.name === b.target ? outcome(detail, e.event, e.commentHash) : undefined
    if (answer || e.since !== b.since || !this.current(b, e, item)) {
      await this.patch(b, e, statusCard(e.number, answer ? '已选 ✓\n' + answer : '卡片已失效'))
      await this.save(e, true)
      return
    }
    if (item.version !== e.version) {
      // Unrelated edits invalidate the old controls. Refresh in place without
      // applying the old click to a new version.
      const refreshed = { ...e, version: item.version, nonce: randomUUID(), commentHash: undefined, waiting: undefined }
      await this.patch(b, e, questionCard(questionOf(detail), nonceFor(refreshed)))
      await this.save(refreshed)
      return
    }
    if (e.commentHash) {
      if (!e.waiting) {
        await this.patch(b, e, statusCard(e.number, '尚未确认写入，请在 Orca 核对。'))
        await this.save({ ...e, waiting: true })
      }
      return
    }
    if (!action) return
    const answers = readAnswers(questionOf(detail), action)
    if (!answers) return
    const { payload, commentHash } = decisionRequest(b.target, item, answers, 'req_' + randomUUID(), e.messageId!)
    const submitted = { ...e, commentHash }
    await this.save(submitted)
    try { this.check(b) } catch (error) {
      await this.save(e)
      throw error
    }
    // A transport ACK says nothing about who won. Only readback settles the card.
    try { await this.env.dispatcher.dispatch(payload, { webhookUrl: b.webhookUrl }) }
    finally { await this.reconcile(b, submitted) }
  }

  click(botId: string, client: FeishuClient, action: QuestionAction): ReturnType<QuestionHandler> {
    const b = this.binding(botId)
    if (!b || b.client !== client || action.appId !== b.appId || action.operator !== b.owner || action.chatId !== b.chat) return refused
    const choice = action.choice
    if (choice !== undefined && (typeof choice !== 'number' || !Number.isSafeInteger(choice) || choice < 0)) return refused
    const e = [...this.pending.values()].find(entry => entry.scope === b.scope && entry.since === b.since &&
      entry.messageId === action.messageId && nonceFor(entry)(choice) === action.nonce)
    if (!e?.messageId || e.commentHash || this.busy.has(e.nonce)) return refused
    this.busy.add(e.nonce)
    void this.serial(async () => {
      if (this.pending.get(key(e)) === e) await this.reconcile(b, e, action)
    }).catch(() => this.env.log('Needs you: answer unconfirmed')).finally(() => this.busy.delete(e.nonce))
    return { type: 'info', content: '正在核对，以卡片更新为准。' }
  }
}
