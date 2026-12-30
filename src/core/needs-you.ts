// Owner-DM port of yakwu/orca-feishu-bots 0.9.1 NeedsYou (© 2026 yakwu, MIT).
import { randomUUID } from 'node:crypto'
import { jsonByteLength, MAX_CARD_BYTES } from '../feishu/cards'
import { questionCard, readAnswers, statusCard, type Question, type QuestionAction, type QuestionHandler } from '../feishu/needs-you'
import type { FeishuClient } from '../feishu/types'
import { currentDecision, decisionRequest, digest, questionOf, resolveOutcome, validId, type Detail, type Item, type ItemReader } from './needs-you-items'
import { AnsweredItems } from './answered-items'
import type { DecisionRef } from './relay-ledger'
import type { ReliableRelay } from './reliable-relay'
import { resolveBotRoutes } from './routes'
import { BoundedCollection, type BridgeStore, type KeyValueStorage } from './store'
import { createSerialQueue, unrefTimer } from './utils'
import type { BotDispatcher } from './webhook'

export const CARD_KEY = 'feishu-bots:needs-you:v1'
const RETENTION = 30 * 24 * 60 * 60_000
const MAX_SENDS = 3
const PATCH_DELAYS_MS = [30_000, 120_000, 600_000, 3600_000]
const CONFIRM_MS = 90_000

export interface QuestionOptions {
  now?: () => number
  reader: ItemReader
  storage: KeyValueStorage
  dispatcher: BotDispatcher
}
interface Environment extends QuestionOptions {
  relay?: Pick<ReliableRelay, 'bindSource' | 'decision' | 'discoverySources'>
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
  sourceRequestId?: string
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
      else if ([...this.pending.values()].some(e => e.commentHash && !e.waiting)) void this.poll(true)
    }, 5_000))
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
    const groupUrl = bot.groupWebhookUrl?.trim()
    const scope = digest([botId, bot.appId, bot.domain, owner, chat, target, webhookUrl, pairedAt, ...(groupUrl ? [groupUrl] : [])])
    return { botId, appId: bot.appId, owner, chat, target, webhookUrl, scope, since, client }
  }

  private check(b: Binding) {
    const current = this.binding(b.botId)
    if (current?.client !== b.client || current.scope !== b.scope || current.since !== b.since) throw new Error('Binding changed')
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
      if (!e || 'done' in e || !e.scope || !positive(e.since) || !e.uid || !positive(e.number) || !e.bot ||
          !validId(e.event) || !positive(e.version) || !e.nonce) throw new Error('Invalid decision store')
    }
    for (const e of entries) {
      if ('done' in e) {
        this.done.set(e.done, e.commentHash !== undefined && e.messageId !== undefined
          ? { at: e.at, commentHash: e.commentHash, messageId: e.messageId.trim() }
          : { at: e.at })
      } else {
        if (!e.createdAt) { e.createdAt = this.now(); this.receiptDirty = true }
        this.pending.set(key(e), e)
      }
    }
    this.loaded = true
  }

  private async persist(pending = this.pending, done = this.done) {
    await this.cards.save([...pending.values(), ...Array.from(done, ([id, rec]) =>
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
            if (confirmOnly && (!e.commentHash || e.waiting)) continue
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
        const source = ask && sourceOf(ask)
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
        if (this.pending.has(key(entry)) || this.done.has(key(entry))) continue
        this.check(b)
        await this.serial(() => this.post(b, entry)).catch(() => this.env.log('Needs you: could not verify or send card'))
        // Unknown delivery consumes a slot too. Never let a page boundary reset the budget.
        if (this.pending.has(key(entry)) && --remaining === 0) return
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
    e.createdAt = this.now()
    e.version = detail.item.version
    const source = this.env.relay?.bindSource(b.botId, ask.data.ask?.context, ask.at)
    if (source) e.sourceRequestId = source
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
      if (prevented) await this.save(e, 'release')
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

  private async patch(b: Binding, e: Entry, card: Record<string, unknown>, notice?: 'oversize') {
    this.check(b)
    // A missing receipt or exhausted PATCH budget only disables card updates.
    if (!e.messageId || (e.resumeProof && (e.patchFailures ?? 0) > PATCH_DELAYS_MS.length)) return true
    // Readback can run every five seconds. Only actual PATCH attempts consume the retry budget.
    if (e.nextPatchAt && this.now() < e.nextPatchAt) return false
    // Keep the message cooldown but never charge notice failures to another update.
    if (!notice && e.oversizeNotice) this.clearNotice(e)
    try {
      await b.client.patchCard(e.messageId!, card, () => this.check(b))
      e.patchFailures = 0
      e.nextPatchAt = undefined
      return true
    } catch (error) {
      // If the socket dropped during the first notice, still save its retry intent.
      if (!notice) this.check(b)
      const patchFailures = (e.patchFailures ?? 0) + 1
      const delay = PATCH_DELAYS_MS[patchFailures - 1]
      if (notice) {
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
    const card = questionCard({ ...question, title: '内容过长，未提交，请在 Orca 作答' }, nonceFor(e))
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
    if (!await this.patch(b, e, statusCard(e.number, text))) return
    await this.save({ ...e, waiting: expired })
  }

  private sourceMatches(b: Binding, e: Entry, detail: Detail) {
    const ask = detail.events.find(event => event.id === e.event)
    return !!ask && this.env.relay?.bindSource(b.botId, ask.data.ask?.context, ask.at) === e.sourceRequestId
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
        if (e.resumePending !== result.pending && await this.patch(b, e, statusCard(e.number, '已选，暂未续跑。' + result.pending))) {
          await this.save({ ...e, resumePending: result.pending })
        }
        return
      }
      stopped = result?.stopped
    }
    if (answer || e.resumeProof || e.since !== b.since || !this.current(b, e, item)) {
      const summary = answer ? '已选 ✓\n' + answer : '卡片已失效'
      if (!await this.patch(b, e, statusCard(e.number, summary + (stopped ? '\n未续跑。' + stopped : '')))) return
      await this.save(e, 'done', matched?.feishuConfirmed === true)
      return
    }
    if (item.version !== e.version || e.restore) {
      // Unrelated edits invalidate the old controls. Refresh in place without
      // applying the old click to a new version.
      const refreshed = { ...e, version: item.version, nonce: randomUUID(),
        commentHash: undefined, submittedAt: undefined, waiting: undefined, restore: undefined, oversizeNotice: undefined }
      const card = questionCard(questionOf(detail), nonceFor(refreshed))
      if (jsonByteLength(card) > MAX_CARD_BYTES) throw new Error('Oversized card')
      if (!await this.patch(b, e, card)) return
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
      if (await this.patch(b, e, statusCard(e.number, '关联请求已失效'))) await this.save(e, 'done')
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
    try { this.check(b) } catch (error) {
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
    if (!b || b.client !== client || action.appId !== b.appId || action.operator !== b.owner || action.chatId !== b.chat) return refused
    const choice = action.choice
    if (choice !== undefined && (typeof choice !== 'number' || !Number.isSafeInteger(choice) || choice < 0)) return refused
    const e = [...this.pending.values()].find(entry => entry.scope === b.scope && entry.since === b.since &&
      entry.messageId === action.messageId && nonceFor(entry)(choice) === action.nonce)
    if (!e?.messageId || e.commentHash || e.resumeProof || this.busy.has(e.nonce)) return refused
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
