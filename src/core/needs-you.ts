// Owner-DM port of yakwu/orca-feishu-bots 0.9.1 NeedsYou (© 2026 yakwu, MIT).
import { randomUUID } from 'node:crypto'
import { jsonByteLength, MAX_CARD_BYTES } from '../feishu/cards'
import { questionCard, readAnswers, statusCard, topicCard, topicFields, topicStatus, type Question, type QuestionAction, type QuestionHandler } from '../feishu/needs-you'
import type { FeishuClient } from '../feishu/types'
import { resolveNeedsYouMode, type NeedsYouMode } from '../types'
import { classifyNeedsYouUrgency, currentDecision, decisionRequest, digest, questionOf, resolveOutcome, validId, type Detail, type Item, type ItemReader } from './needs-you-items'
import { AnsweredItems } from './answered-items'
import type { DecisionRef } from './relay-ledger'
import type { ReliableRelay } from './reliable-relay'
import { resolveBotRoutes } from './routes'
import { BoundedCollection, type BridgeStore, type KeyValueStorage } from './store'
import { createSerialQueue, unrefTimer } from './utils'
import type { BotDispatcher } from './webhook'

export const CARD_KEY = 'feishu-bots:needs-you:v1'
// Older versions must never reconcile a topic receipt with their private card renderer.
const TOPIC_SCOPE = 'topic:'
const RETENTION = 30 * 24 * 60 * 60_000
const MAX_SENDS = 3
const MAX_SUPPRESSED = 2048
const PATCH_DELAYS_MS = [30_000, 120_000, 600_000, 3600_000]
const CONFIRM_MS = 90_000
const REGISTRATION_MS = 45_000

export interface QuestionOptions {
  now?: () => number
  reader: ItemReader
  storage: KeyValueStorage
  dispatcher: BotDispatcher
}
interface Environment extends QuestionOptions {
  relay?: Pick<ReliableRelay, 'bindSource' | 'decision' | 'discoverySources' | 'topicDecisions'>
  store: BridgeStore
  client(id: string): FeishuClient | undefined
  log(message: string): void
}
interface Binding {
  mode: Exclude<NeedsYouMode, 'off'>
  botId: string; appId: string; owner: string; chat: string; target: string; webhookUrl: string
  scope: string; since: number; client: FeishuClient
}
interface Entry {
  scope: string; since: number; uid: string; number: number; bot: string; event: string; version: number
  sourceRequestId?: string
  waitUntil?: number
  // No receipt + topic means the group POST may have happened. Only DM may follow.
  topic?: string
  resumePending?: string
  resumeProof?: { version: number; hash: string }
  createdAt?: number; submittedAt?: number; patchFailures?: number; nextPatchAt?: number; restore?: boolean
  nonce: string; messageId?: string; commentHash?: string; waiting?: boolean; oversizeNotice?: boolean
}
interface DoneRecord { at: number; commentHash?: string; messageId?: string }
interface PersistedDoneEntry extends DoneRecord { done: string }
const key = (e: Entry) => digest([e.uid, e.event])
const nonceFor = (e: Entry) => (choice?: number) => digest([e.nonce, choice ?? 'form'])
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0
const sha256Hex = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)
const nonEmpty = (s: unknown): s is string => typeof s === 'string' && s.trim().length > 0
const refused = { type: 'error', content: '无法使用这张卡片，请在 Orca 核对。' } as const

export class NeedsYou {
  private readonly serial = createSerialQueue()
  private readonly cards: BoundedCollection
  private readonly answered: AnsweredItems
  private readonly suppressedUrgentOnly = new Map<string, number>()
  private readonly pending = new Map<string, Entry>()
  private readonly done = new Map<string, DoneRecord>()
  private readonly now: () => number
  private readonly busy = new Map<string, symbol>()
  private timer?: ReturnType<typeof setInterval>
  private scanning = false
  private receiptDirty = false
  private loaded = false
  private stopped = false

  constructor(private env: Environment) {
    this.now = env.now ?? Date.now
    this.answered = new AnsweredItems(env.reader, env.storage)
    this.cards = new BoundedCollection(env.storage, CARD_KEY)
  }

  async preload() {
    await this.serial(async () => { await this.load(); await this.prune() }).catch(() => this.env.log('Needs you: preload deferred'))
  }

  start() {
    let tick = 0
    this.timer = unrefTimer(setInterval(() => {
      // A short confirmation tick must not preempt the regular scan.
      if (++tick % 6 === 0) void this.poll()
      else if ([...this.pending.values()].some(e => this.due(e))) void this.poll(true)
    }, 5_000))
  }

  private due(e: Entry) {
    return (e.commentHash && !e.waiting) || (e.waitUntil && e.waitUntil <= this.now())
  }

  async stop() {
    this.stopped = true
    clearInterval(this.timer)
    await this.serial(async () => {})
  }

  private binding(botId: string): Binding | undefined {
    if (this.stopped) return
    const bot = this.env.store.getBot(botId)
    if (!bot?.autoConnect || !bot.needsYouSince || !bot.webhookUrl) return
    const mode = resolveNeedsYouMode(bot)
    if (mode === 'off') return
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
    const groupUrl = bot.groupWebhookUrl?.trim()
    const scope = digest([botId, bot.appId, bot.domain, owner, chat, target, webhookUrl, pairedAt, ...(groupUrl ? [groupUrl] : [])])
    return { mode, botId, appId: bot.appId, owner, chat, target, webhookUrl, scope, since, client }
  }

  private check(b: Binding) {
    const current = this.binding(b.botId)
    if (current?.client !== b.client || current.scope !== b.scope || current.since !== b.since) throw new Error('Binding changed')
    return current
  }

  private async load() {
    if (this.loaded) return
    const entries = await this.cards.load() as unknown as (Entry | PersistedDoneEntry)[]
    for (const e of entries) {
      if (e && 'done' in e) {
        const bare = e.commentHash === undefined && e.messageId === undefined
        const verified = sha256Hex(e.commentHash) && nonEmpty(e.messageId)
        if (nonEmpty(e.done) && positive(e.at) && (bare || verified)) continue
        throw new Error('Invalid decision store')
      }
      if (!e || 'done' in e || !nonEmpty(e.scope) || !positive(e.since) || !e.uid || !positive(e.number) || !e.bot ||
          !validId(e.event) || !positive(e.version) || !e.nonce ||
          (e.waitUntil !== undefined && (!positive(e.waitUntil) || !e.sourceRequestId || e.messageId || e.topic)) ||
          (e.scope.startsWith(TOPIC_SCOPE) !== (e.topic !== undefined)) ||
          (e.topic !== undefined && (!sha256Hex(e.topic) || !nonEmpty(e.sourceRequestId)))) throw new Error('Invalid decision store')
    }
    for (const e of entries) {
      if ('done' in e) {
        this.done.set(e.done, e.commentHash !== undefined && e.messageId !== undefined
          ? { at: e.at, commentHash: e.commentHash, messageId: e.messageId.trim() }
          : { at: e.at })
      } else {
        if (e.topic) e.scope = e.scope.slice(TOPIC_SCOPE.length)
        if (!e.createdAt) { e.createdAt = this.now(); this.receiptDirty = true }
        this.pending.set(key(e), e)
      }
    }
    this.loaded = true
  }

  private async persist(pending = this.pending, done = this.done) {
    const entries = Array.from(pending.values(), e => e.topic ? { ...e, scope: TOPIC_SCOPE + e.scope } : e)
    await this.cards.save([...entries, ...Array.from(done, ([id, rec]) =>
      rec.commentHash && rec.messageId
        ? { done: id, at: rec.at, commentHash: rec.commentHash, messageId: rec.messageId }
        : { done: id, at: rec.at })])
    this.receiptDirty = false
  }

  // Prune only beyond the same age gate enforced against the original ask in post().
  private async prune() {
    const cutoff = this.now() - RETENTION
    for (const [id, rec] of this.done) {
      if (rec.at <= cutoff) { this.done.delete(id); this.receiptDirty = true }
    }
    for (const [id, e] of this.pending) {
      if (e.createdAt! <= cutoff) { this.pending.delete(id); this.receiptDirty = true }
    }
    if (this.receiptDirty) await this.persist()
  }

  // Only a proven pre-POST cancellation can release the send reservation.
  private async save(e: Entry, mode: 'keep' | 'release' | 'done' = 'keep', feishuConfirmed = false) {
    const next = new Map(this.pending)
    const id = key(e)
    if (mode === 'keep') next.set(id, e)
    else next.delete(id)
    const done = new Map(this.done)
    if (mode === 'done') {
      const rec: DoneRecord = feishuConfirmed && sha256Hex(e.commentHash) && nonEmpty(e.messageId)
        ? { at: this.now(), commentHash: e.commentHash, messageId: e.messageId.trim() }
        : { at: this.now() }
      done.set(id, rec)
    }
    await this.persist(next, done)
    if (mode === 'keep') this.pending.set(id, e)
    else this.pending.delete(id)
    if (mode === 'done') this.done.set(id, done.get(id)!)
  }

  async poll(confirmOnly = false) {
    if (this.stopped || this.scanning) return
    this.scanning = true
    try {
      for (const bot of this.env.store.listBots()) {
        const b = this.binding(bot.id)
        if (!b) continue
        try {
          await this.serial(async () => {
            await this.load()
            await this.prune()
          })
          for (const e of [...this.pending.values()]) {
            if (confirmOnly && !this.due(e)) continue
            if (e.scope !== b.scope || (!e.messageId && !e.sourceRequestId)) continue
            this.check(b)
            await this.serial(async () => {
              if (this.pending.get(key(e)) === e) await this.reconcile(b, e)
            }).catch(() => this.env.log('Needs you: reconciliation deferred'))
          }
          if (!confirmOnly) {
            await this.scan(b).catch(() => this.env.log('Needs you: question scan deferred'))
            await this.scanAnswered(b)
          }
        } catch { this.env.log('Needs you: scan deferred') }
      }
    } finally { this.scanning = false }
  }

  private async scanAnswered(b: Binding) {
    const relay = this.env.relay
    if (!relay) return
    const sources = await relay.discoverySources(b.botId, b.since, this.now() - RETENTION)
    if (!sources.size) return
    const earliest = Math.min(...sources.values())
    const sourceOf = (ask: Detail['events'][number]) => {
      if (!positive(ask.at) || ask.at <= b.since || ask.at < earliest || ask.at > this.now()) return
      const id = relay.bindSource(b.botId, ask.data.ask?.context, ask.at)
      return id && sources.has(id) ? id : undefined
    }
    await this.answered.scan({
      botId: b.botId, scope: b.scope, since: b.since, target: b.target, earliest, sourceSet: digest([...sources.keys()]),
      check: () => this.check(b), linked: ask => !!sourceOf(ask),
      deferred: () => this.env.log('Needs you: answer scan deferred'),
      inspect: (row, event, page) => this.serial(async () => {
        const { uid, number, bot, version } = row
        const entry: Entry = { scope: b.scope, since: b.since, uid, number, bot, version, event, nonce: randomUUID() }
        if (this.pending.has(key(entry)) || this.done.has(key(entry))) return
        // For paged activity, re-read from the actual ask. A cursor is only a hint.
        const detail = page ?? await this.detail(b, entry)
        const { item } = detail
        const ask = detail.events.find(e => e.id === event)
        const source = ask && sourceOf(ask) && relay.bindSource(b.botId, ask.data.ask?.context, ask.at, entry)
        if (!source || item.version !== version || item.status !== 'in_progress' || item.question ||
            item.people?.length || item.owner.botId !== bot || item.owner.name !== b.target) return
        const proof = resolveOutcome(detail, event)?.proof
        if (!proof || !currentDecision(detail, event, proof.hash)) return
        this.check(b)
        // No pre-answer card version exists. Pin the observed committed version
        // and require it again on readback, including after a crash.
        entry.sourceRequestId = source
        entry.resumeProof = { version, hash: proof.hash }
        entry.createdAt = this.now()
        await this.save(entry)
        await this.reconcile(b, entry)
      })
    })
  }

  private async scan(b: Binding) {
    const cursors = new Set<string>()
    let remaining = MAX_SENDS
    let cursor: string | undefined
    do {
      this.check(b)
      const page = await this.env.reader.list(b.target, cursor)
      for (const item of page.items) {
        const event = item.question?.eventId
        if (item.status !== 'needs_you') continue
        if (!validId(event)) {
          this.env.log('Needs you: invalid question event')
          continue
        }
        if ((item.lastActivityAt !== undefined && item.lastActivityAt <= b.since) ||
            item.people?.length || !positive(item.number) || !item.uid ||
            !page.botId || item.owner.botId !== page.botId || item.owner.name !== b.target) continue
        const entry: Entry = { scope: b.scope, since: b.since, uid: item.uid, number: item.number, bot: page.botId,
          event, version: item.version, nonce: randomUUID() }
        const id = key(entry)
        if (this.pending.has(id) || this.done.has(id)) continue
        const current = this.check(b)
        if (current.mode === 'urgent-only' && positive(item.version) && this.suppressedUrgentOnly.get(id) === item.version) continue
        await this.serial(() => this.post(current, entry)).catch(() => this.env.log('Needs you: could not verify or send card'))
        // Unknown delivery consumes a slot too. Never let a page boundary reset the budget.
        if (this.pending.has(id) && --remaining === 0) return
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
    if (!this.current(b, e, detail.item) || this.pending.has(key(e)) || this.done.has(key(e))) return
    const ask = detail.events.find(event => event.id === e.event)
    if (!ask || ask.actor.kind !== 'bot' || ask.actor.botId !== e.bot || !positive(ask.at) ||
        ask.at <= b.since || ask.at <= this.now() - RETENTION || ask.at > this.now()) return
    const question = questionOf(detail)
    // Only filter new asks. A mode change never invalidates an existing reservation or receipt.
    const current = this.check(b)
    // Free-text cards omit the ask context from display, but it can still signal urgency.
    const context = question.context || ask.data.ask?.context || ''
    if (current.mode === 'urgent-only' && !classifyNeedsYouUrgency({ ...question, context }).urgent) {
      this.suppressedUrgentOnly.set(key(e), detail.item.version)
      if (this.suppressedUrgentOnly.size > MAX_SUPPRESSED) {
        this.suppressedUrgentOnly.delete(this.suppressedUrgentOnly.keys().next().value!)
      }
      return
    }
    e.createdAt = this.now()
    e.version = detail.item.version
    const source = this.env.relay?.bindSource(b.botId, ask.data.ask?.context, ask.at, e)
    if (source) e.sourceRequestId = source
    return this.deliver(current, e, detail, question)
  }

  private async deliver(b: Binding, entry: Entry, detail: Detail, question = questionOf(detail)) {
    const id = entry.sourceRequestId
    const e = { ...entry, version: detail.item.version, waitUntil: undefined }
    const linked = id && this.sourceMatches(b, e, detail)
    const target = linked && this.env.relay?.topicDecisions.target(id, e, entry.waitUntil)
    // Reserve the scan slot before waiting. Replace the wait directly with a POST
    // intent, so a restart cannot reset the deadline or repeat a send.
    if (linked && !target && b.client.replyMessage && this.env.relay?.topicDecisions.awaiting(id) &&
        this.publicQuestion(e, detail) && (!entry.waitUntil || entry.waitUntil > this.now())) {
      if (!entry.waitUntil) await this.save({ ...entry, waitUntil: this.now() + REGISTRATION_MS })
      return
    }
    if (!linked) e.sourceRequestId = undefined
    if (target && b.client.replyMessage && this.publicQuestion(e, detail, target.display)) {
      const card = topicCard(question, nonceFor(e))
      if (jsonByteLength(card) <= MAX_CARD_BYTES) {
        e.topic = digest(target)
        await this.save(e)
        const guard = () => {
          this.check(b)
          if (!this.sameTopic(e)) throw new Error('Topic changed')
        }
        let messageId: string | undefined
        try {
          guard()
          // replyCard can downgrade to an ordinary quote on unsupported threads.
          const receipt = await b.client.replyMessage({ messageId: target.anchor, replyInThread: true,
            msgType: 'interactive', content: JSON.stringify(card), uuid: digest(['topic', key(e)]).slice(0, 40) }, guard, 'active')
          if (receipt.repliedInThread && receipt.threadId === target.thread && nonEmpty(receipt.messageId)) {
            messageId = receipt.messageId
          }
        } catch { /* An uncertain group POST must never be repeated. */ }
        if (messageId) {
          e.messageId = messageId
          this.receiptDirty = true
          await this.save(e)
          return
        }
        return this.fallback(b, e, detail)
      }
    }
    await this.postDm(b, e, question, entry.waitUntil ? entry : undefined)
  }

  private target(e: Entry) {
    return e.sourceRequestId ? this.env.relay?.topicDecisions.target(e.sourceRequestId, e) : undefined
  }

  private sameTopic(e: Entry) {
    const target = this.target(e)
    return target && digest(target) === e.topic ? target : undefined
  }

  private currentAsk(e: Entry, detail: Detail) {
    const index = detail.events.findIndex(event => event.id === e.event)
    if (index < 0 || detail.events[index].kind !== 'commented' ||
        detail.events.slice(index + 1).some(event => event.id === e.event || event.data.ask ||
          event.data.answers === e.event || (event.kind === 'status' && event.data.from === 'needs_you'))) return false
    return true
  }

  private publicQuestion(e: Entry, detail: Detail, display?: string) {
    if (!this.currentAsk(e, detail)) return false
    const question = questionOf(detail)
    const fields = topicFields(question)
    const source = e.sourceRequestId && this.env.store.peekRequest(e.sourceRequestId)
    if (!source || (display && digest([e.version, fields]) !== display)) return false
    // Only the registered projection is public. Ordinary words in the title,
    // context or explanations are not a blacklist for questions and labels.
    const ids = [e.uid, e.bot, e.sourceRequestId, detail.item.chat?.id, source.appId, source.senderOpenId,
      source.chatId, source.threadId, source.messageId, source.rootId, source.conversationKey]
    const privateLines = new Set([question.title, question.context, ...question.decisions.flatMap(d => d.replies?.map(r => r.detail) ?? [])]
      .flatMap(value => value?.split(/[\r\n\u2028\u2029]/).map(line => line.trim()) ?? []))
    return fields.every(row => row.length > 1 && row.every(text =>
      !privateLines.has(text.trim()) && !ids.some(id => id && text.includes(id)) &&
      !/Feishu-Request:|(?:req|conv|ou|oc|om|omt|cli)_[a-z0-9-]+|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|[\r\n\u2028\u2029]/i.test(text) &&
      !text.match(/#\d+/g)?.includes('#' + e.number)))
  }

  async verifyRegistration(botId: string, sourceRequestId: string,
    ask: Pick<Entry, 'bot' | 'uid' | 'event' | 'version' | 'number'>, display: string) {
    const b = this.binding(botId)
    if (!b) return false
    const e: Entry = { ...ask, sourceRequestId, scope: b.scope, since: b.since, nonce: '' }
    const detail = await this.detail(b, e)
    const event = detail.events.find(event => event.id === e.event)
    if (!event || event.at <= this.now() - RETENTION || !this.sourceMatches(b, e, detail) ||
        !this.current(b, e, detail.item) || detail.item.version !== e.version || !this.currentAsk(e, detail)) return false
    const fields = topicFields(questionOf(detail))
    return digest([e.version, fields]) === display &&
      (fields.some(row => row.length === 1) || this.publicQuestion(e, detail, display))
  }

  registered(botId: string, id: string) {
    // A resume webhook can itself trigger bind. Never make its callback wait
    // for the same queue that is waiting for the webhook to return.
    void this.serial(async () => {
      const b = this.binding(botId)
      if (!b) return
      await this.load()
      for (const e of this.pending.values()) {
        if (e.waitUntil && e.scope === b.scope && e.sourceRequestId === id && this.target(e)) {
          await this.reconcile(b, e)
          break
        }
      }
    }).catch(() => this.env.log('Needs you: registered card deferred'))
  }

  private fallback(b: Binding, e: Entry, detail: Detail) {
    this.check(b)
    const sourceRequestId = this.sourceMatches(b, e, detail) ? e.sourceRequestId : undefined
    const dm = { ...e, commentHash: undefined, submittedAt: undefined, waiting: undefined, restore: undefined,
      version: detail.item.version, sourceRequestId, topic: undefined,
      messageId: undefined, nonce: randomUUID(), patchFailures: undefined, nextPatchAt: undefined, oversizeNotice: undefined }
    return this.postDm(b, dm, questionOf(detail), e)
  }

  private async postDm(b: Binding, e: Entry, question: Question, previous?: Entry) {
    let card = questionCard(question, nonceFor(e))
    if (previous && jsonByteLength(card) > MAX_CARD_BYTES) card = topicCard(question, nonceFor(e))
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
      if (prevented) {
        if (previous) await this.save(previous)
        else await this.save(e, 'release')
      }
      throw error
    }
    if (!messageId) throw new Error('Unknown delivery')
    // Keep the receipt in memory even if saving fails. A later poll can repair it.
    e.messageId = messageId
    this.receiptDirty = true
    await this.save(e)
  }

  private clearNotice(e: Entry) {
    delete e.oversizeNotice
    delete e.patchFailures
  }

  private async patch(b: Binding, e: Entry, card: Record<string, unknown>, purpose?: 'oversize' | 'controls') {
    this.check(b)
    // A missing receipt or exhausted PATCH budget only disables card updates.
    if (!e.messageId || (e.resumeProof && (e.patchFailures ?? 0) > PATCH_DELAYS_MS.length)) return true
    // Readback can run every five seconds. Only actual PATCH attempts consume the retry budget.
    if (e.nextPatchAt && this.now() < e.nextPatchAt) return false
    // Keep the message cooldown but never charge notice failures to another update.
    if (purpose !== 'oversize' && e.oversizeNotice) this.clearNotice(e)
    try {
      const check = () => {
        this.check(b)
        if (purpose === 'controls' && e.topic && !this.sameTopic(e)) throw new Error('Topic changed')
      }
      check()
      await b.client.patchCard(e.messageId!, card, check)
      e.patchFailures = 0
      e.nextPatchAt = undefined
      return true
    } catch (error) {
      // If the socket dropped during the first notice, still save its retry intent.
      if (purpose !== 'oversize') this.check(b)
      const patchFailures = (e.patchFailures ?? 0) + 1
      const delay = PATCH_DELAYS_MS[patchFailures - 1]
      if (purpose === 'oversize') {
        // Drop only the notice at the limit. Queued replies still reference this entry.
        if (delay === undefined) {
          this.clearNotice(e)
          delete e.nextPatchAt
        } else {
          e.oversizeNotice = true
          e.patchFailures = patchFailures
          e.nextPatchAt = this.now() + delay
        }
        this.receiptDirty = true
        await this.persist()
      } else if (delay === undefined) {
        if (e.resumeProof) await this.save({ ...e, patchFailures })
        else await this.save(e, 'done')
        this.env.log('Needs you: card update retry limit reached')
      } else await this.save({ ...e, patchFailures, nextPatchAt: this.now() + delay })
      throw error
    }
  }

  private async showOversizeNotice(b: Binding, e: Entry, question: Question) {
    const card = e.topic ? topicStatus('内容过长，未提交，请在 Orca 作答') :
      questionCard({ ...question, title: '内容过长，未提交，请在 Orca 作答' }, nonceFor(e))
    // Store only failed notices, never the answer or a submission lock.
    if (await this.patch(b, e, card, 'oversize') && e.oversizeNotice) {
      this.clearNotice(e)
      this.receiptDirty = true
      await this.persist()
    }
  }

  private async showProgress(b: Binding, e: Entry) {
    const expired = e.submittedAt === undefined || this.now() - e.submittedAt >= CONFIRM_MS
    if (e.waiting === expired) return
    const text = expired ? '尚未确认写入，请在 Orca 核对。' : '已提交，正在写入'
    if (!await this.patch(b, e, e.topic ? topicStatus(text) : statusCard(e.number, text))) return
    await this.save({ ...e, waiting: expired })
  }

  private sourceMatches(b: Binding, e: Entry, detail: Detail) {
    const ask = detail.events.find(event => event.id === e.event)
    return !!ask && ask.actor.kind === 'bot' && ask.actor.botId === e.bot && positive(ask.at) &&
      ask.at > b.since && ask.at <= this.now() && this.env.relay?.bindSource(b.botId, ask.data.ask?.context, ask.at, e) === e.sourceRequestId
  }

  async verify(botId: string, ref: DecisionRef) {
    if (this.stopped || this.env.client(botId)?.getStatus().state !== 'connected') throw new Error('Connection unavailable')
    const b = this.binding(botId)
    if (!b || b.scope !== ref.scope || b.since !== ref.since) return false
    const detail = await this.detail(b, { ...ref, nonce: '' })
    const { item } = detail
    return item.version === ref.version && item.status === 'in_progress' && !item.question &&
      !item.people?.length && item.owner.botId === ref.bot && item.owner.name === b.target &&
      currentDecision(detail, ref.event, ref.hash)
  }

  private async reconcile(b: Binding, e: Entry, action?: QuestionAction) {
    const detail = await this.detail(b, e).catch(async error => {
      if (e.commentHash && !e.restore && !e.resumeProof) await this.showProgress(b, e)
      throw error
    })
    const { item } = detail
    const matched = !item.people?.length && item.owner.botId === e.bot && item.owner.name === b.target
      ? resolveOutcome(detail, e.event, e.commentHash) : undefined
    const answer = matched?.answer
    let stopped: string | undefined
    // The committed answer wins even if a Feishu submission is pending or was rejected.
    const ownerHash = matched?.feishuConfirmed ? undefined : matched?.proof?.hash
    const hash = e.resumeProof?.hash ?? ownerHash ?? (e.restore ? undefined : e.commentHash)
    if (e.sourceRequestId && hash) {
      // A pre-send reservation can outlive an upgrade. Without a receipt,
      // native answers need the same opt-in epoch as newly discovered items.
      const epoch = this.env.store.peekRequest(e.sourceRequestId)?.decisionSince
      const eligible = !!e.messageId || matched?.feishuConfirmed ||
        (positive(epoch) && epoch === this.env.store.getBot(b.botId)?.needsYouSince)
      const current = eligible && matched?.proof?.hash === hash && e.since === b.since && item.status === 'in_progress' &&
        !item.question && (e.resumeProof ? item.version === e.resumeProof.version : item.version > e.version) &&
        currentDecision(detail, e.event, hash) && this.sourceMatches(b, e, detail)
      const { bot, uid, number, event, scope, since } = e
      const result = await this.env.relay?.decision(b.botId, e.sourceRequestId, {
        bot, uid, number, event, scope, since, version: item.version, hash
      }, current)
      if (result?.pending) {
        // Waiting for the source receipt can precede journal creation. Pin the
        // confirmed version and proof before attempting the card update.
        if (current && !e.resumeProof) {
          e = { ...e, resumeProof: { version: item.version, hash } }
          await this.save(e)
        }
        if (e.resumePending !== result.pending && await this.patch(b, e, e.topic ? topicStatus('已处理，等待续跑') :
            statusCard(e.number, '已选，暂未续跑。' + result.pending))) {
          await this.save({ ...e, resumePending: result.pending })
        }
        return
      }
      stopped = result?.stopped
    }
    if (answer || e.resumeProof || e.since !== b.since || !this.current(b, e, item)) {
      const summary = answer ? '已选 ✓\n' + answer : '卡片已失效'
      const card = e.topic ? topicStatus(answer ? (stopped ? '已处理，未续跑' : '已处理') : '卡片已失效') :
        statusCard(e.number, summary + (stopped ? '\n未续跑。' + stopped : ''))
      if (!await this.patch(b, e, card)) return
      await this.save(e, 'done', matched?.feishuConfirmed === true)
      return
    }
    if (e.waitUntil) return this.deliver(b, e, detail)
    if (e.topic && (!e.commentHash || e.restore || item.version !== e.version)) {
      const target = this.sameTopic(e)
      const valid = target && item.version === e.version && this.sourceMatches(b, e, detail) &&
        this.publicQuestion(e, detail, target.display)
      if (!e.messageId || !valid) {
        if (e.messageId) await b.client.patchCard(e.messageId, topicStatus('卡片已失效'), () => this.check(b)).catch(() => {})
        return this.fallback(b, e, detail)
      }
    }
    if (item.version !== e.version || e.restore) {
      // Unrelated edits invalidate the old controls. Refresh in place without
      // applying the old click to a new version.
      const refreshed = { ...e, version: item.version, nonce: randomUUID(),
        commentHash: undefined, submittedAt: undefined, waiting: undefined, restore: undefined, oversizeNotice: undefined }
      const card = (e.topic ? topicCard : questionCard)(questionOf(detail), nonceFor(refreshed))
      if (jsonByteLength(card) > MAX_CARD_BYTES) throw new Error('Oversized card')
      if (!await this.patch(b, e, card, 'controls')) return
      refreshed.patchFailures = 0
      refreshed.nextPatchAt = undefined
      await this.save(refreshed)
      return
    }
    if (e.commentHash) return this.showProgress(b, e)
    if (!action) {
      if (e.oversizeNotice) await this.showOversizeNotice(b, e, questionOf(detail))
      return
    }
    const question = questionOf(detail)
    const answers = readAnswers(question, action)
    if (!answers) return
    if (e.sourceRequestId && !this.sourceMatches(b, e, detail)) {
      if (await this.patch(b, e, e.topic ? topicStatus('卡片已失效') : statusCard(e.number, '关联请求已失效'))) await this.save(e, 'done')
      return
    }
    const request = decisionRequest(b.target, item, answers, 'req_' + randomUUID(), e.messageId!, !!e.sourceRequestId)
    if (!request) {
      // Nothing was submitted. Accept a corrected answer while the first PATCH is pending.
      this.busy.delete(e.nonce)
      return this.showOversizeNotice(b, e, question)
    }
    const { payload, commentHash } = request
    const submitted: Entry = { ...e, commentHash, submittedAt: this.now() }
    if (submitted.oversizeNotice) this.clearNotice(submitted)
    await this.save(submitted)
    try {
      this.check(b)
      if (e.sourceRequestId && (!this.sourceMatches(b, e, detail) || (e.topic && !this.sameTopic(e)))) {
        throw new Error('Decision source changed')
      }
    } catch (error) {
      await this.save(e)
      throw error
    }
    // A transport ACK says nothing about who won. Only readback settles the card.
    const result = await this.env.dispatcher.dispatch(payload, { webhookUrl: b.webhookUrl, ...(e.sourceRequestId ? { singleAttempt: true } : {}) }).catch(() => undefined)
    const status = result?.statusCode
    // A timeout, rate limit or upstream failure cannot prove non-delivery.
    if (result?.accepted === false && positive(status) && status >= 400 && status < 500 && status !== 408 && status !== 429) {
      this.env.log('Needs you: webhook rejected submission')
      // Rotate the controls so a replay of the rejected click cannot submit again.
      submitted.restore = true
      submitted.waiting = true
      await this.save(submitted)
    }
    await this.reconcile(b, submitted)
  }

  click(botId: string, client: FeishuClient, action: QuestionAction): ReturnType<QuestionHandler> {
    const b = this.binding(botId)
    if (!b || b.client !== client || action.appId !== b.appId || action.operator !== b.owner) return refused
    const choice = action.choice
    if (choice !== undefined && (typeof choice !== 'number' || !Number.isSafeInteger(choice) || choice < 0)) return refused
    const e = [...this.pending.values()].find(entry => entry.scope === b.scope && entry.since === b.since &&
      entry.messageId === action.messageId && nonceFor(entry)(choice) === action.nonce)
    if (!e?.messageId || !action.chatId || action.chatId !== (e.topic ? this.sameTopic(e)?.chat : b.chat) ||
        e.commentHash || e.resumeProof || this.busy.has(e.nonce)) return refused
    const ticket = Symbol()
    this.busy.set(e.nonce, ticket)
    void this.serial(async () => {
      if (this.pending.get(key(e)) === e) await this.reconcile(b, e, action)
    }).catch(() => this.env.log('Needs you: answer unconfirmed')).finally(() => {
      if (this.busy.get(e.nonce) === ticket) this.busy.delete(e.nonce)
    })
    return { type: 'info', content: '正在核对，以卡片更新为准。' }
  }
}
