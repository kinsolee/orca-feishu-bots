import { randomUUID } from 'node:crypto'
import type { FeishuIncomingMessage } from '../feishu/types'
import { RELIABLE_RELAY_MAX, RELIABLE_RELAY_TOPIC_DAILY_MAX, maskFeishuId, type BotProfile, type BridgeRequestRecord as RecordRow,
  type RelayControl, type RelayChange } from '../types'
import { parseAllowedChatIds } from './guard'
import { digest } from './needs-you-items'
import type { BridgeStore } from './store'
import { createSerialQueue } from './utils'

export const DAY = 86_400_000
const SESSION_TTL = 30 * DAY
export const MAX_IDLE_TOPICS = 256
export const TOPIC_WINDOW = 128
export const JOURNAL = 'feishu-bots:relay-journal:v1'
export interface DecisionRef {
  bot: string; uid: string; number: number; event: string; version: number; scope: string; since: number; hash: string
}
export interface Job {
  source: RecordRow
  childId: string
  targetId: string
  targetBinding: string
  task: string
  prompt: string
  decision?: DecisionRef
  reason?: string
  replyOnly?: boolean
  patch?: { id: string; attempts: number }
  retryAt?: number
  unsent?: number
  waitingForActive?: boolean
  newCard?: boolean
  active?: { ref: string; ownerDmScope?: string; part?: 'summary' | 'file'; newCard?: boolean }
  cardConfirmed?: boolean
  receipt?: { messageId: string; threadId?: string; repliedInThread: boolean }
}
export interface Entry {
  id: string
  revision: number
  at: number
  topics: string[]
  charged: boolean
  stage: 'prepared' | 'replying' | 'ready' | 'posting' | 'card' | 'sending' | 'accepted' | 'retry' | 'notice' | 'done'
  job?: Job
  replaces?: string
  decision?: boolean
  stopped?: string
  topicNoticeAt?: number
  session?: { epoch: string; binding: string; targetBot: string; mentionedAt?: number }
  permissionNotice?: string
  watermark?: { epoch: string; time?: number; recent?: [number, string][]; floor?: number }
}

// Initial round plus three recoveries. Each round permits two identical PATCH calls.
export const MAX_PATCH_ROUNDS = 4
export const uncertain = (e: Entry) => ['replying', 'posting', 'sending', 'notice'].includes(e.stage)
const keyFor = (bot: BotProfile, chat: string) => digest([bot.domain, chat])
const topics = (r: Pick<RecordRow, 'chatId' | 'messageId' | 'rootId' | 'threadId'>, bot: BotProfile) => {
  const group = keyFor(bot, r.chatId)
  return [digest([group, 'root', r.rootId || r.messageId]), ...(r.threadId ? [digest([group, 'thread', r.threadId])] : [])]
}

export type TopicSeat = NonNullable<Entry['session']>

interface Preferences { decisions?: Record<string, string>; sessions?: Record<string, string>; groups: Record<string, number>; timeouts: Record<string, number> }

// The journal is also the quota log. One atomic root flip reserves capacity and
// fixes the operation identity. History pruning cannot reclaim this capacity.
export class RelayLedger {
  private readonly serial = createSerialQueue()
  private readonly handoffs = new WeakMap<Entry, { previous: TopicSeat; next: TopicSeat }>()
  private entries = new Map<string, Entry>()
  private prefs: Preferences = { groups: {}, timeouts: {} }
  private loaded = false
  private readonly journal
  private readonly config

  constructor(private store: BridgeStore, private now: () => number,
    private onHandoff: (previous: TopicSeat, next: TopicSeat) => Promise<void>) {
    this.journal = store.collection(JOURNAL)
    this.config = store.collection('feishu-bots:relay-options:v1')
  }

  load() {
    if (this.loaded) return Promise.resolve()
    return this.serial(async () => {
      if (this.loaded) return
      const [prefs] = await this.config.load() as unknown as Preferences[]
      const rows = await this.journal.load() as unknown as Entry[]
      if (prefs) this.prefs = prefs
      for (const e of rows) {
        if (!e.id || !Array.isArray(e.topics) || !Number.isFinite(e.at) || typeof e.charged !== 'boolean') {
          throw new Error('Invalid relay journal')
        }
        this.entries.set(e.id, e)
      }
      this.loaded = true
    })
  }

  snapshot(): RelayControl {
    const groups = new Map<string, RelayControl['groups'][number]>()
    for (const bot of this.store.listBots()) for (const chat of parseAllowedChatIds(bot.allowedChatIds)) {
      const key = keyFor(bot, chat)
      groups.set(key, { key, label: bot.domain + ' · ' + maskFeishuId(chat) + ' · ' + key.slice(0, 6), rounds: this.prefs.groups[key] ?? 0, topicSessions: !!this.prefs.sessions?.[key], topicDecisions: !!this.prefs.decisions?.[key] })
    }
    const pending = this.pending().map(e => ({
      id: e.id, childId: e.job!.childId, revision: e.revision, unknown: uncertain(e),
      label: (e.job!.source.relayChain ?? [e.job!.source.targetBot]).join(' → ') + ' · ' +
        (e.job!.replyOnly ? '' : (this.store.getBot(e.job!.targetId)?.name ?? '已移除') + ' · ') +
        (e.job!.waitingForActive ? '全文待发送，请恢复主动收发' :
          { replying: e.job!.patch ? (e.job!.patch.attempts < MAX_PATCH_ROUNDS ? '原卡更新待重试，可核对' : '原卡更新待核对') :
            e.job!.active?.part === 'file' ? '全文附件待核对' :
            e.job!.active?.part === 'summary' ? '摘要卡待核对' : '来源答复待核对', posting: '进度卡待核对', sending: '派发待核对', notice: '提醒待核对',
          retry: '未受理', ready: '等待连接', accepted: '已受理，待保存', prepared: '待答复', card: '待派发', done: '完成' }[e.stage])
    }))
    return { groups: [...groups.values()], timeouts: { ...this.prefs.timeouts }, pending }
  }

  async configure(input: Exclude<RelayChange, { retry: string }>) {
    await this.load()
    await this.serial(async () => {
      const next = { decisions: { ...this.prefs.decisions }, sessions: { ...this.prefs.sessions }, groups: { ...this.prefs.groups }, timeouts: { ...this.prefs.timeouts } }
      if ('topicDecisions' in input) {
        if (typeof input.topicDecisions !== 'boolean' || !this.snapshot().groups.some(g =>
          g.key === input.group && (!input.topicDecisions || g.rounds > 0))) throw new Error('请先开启该群可靠交接')
        if (input.topicDecisions) next.decisions[input.group] ??= randomUUID()
        else delete next.decisions[input.group]
      } else if ('topicSessions' in input) {
        if (!this.snapshot().groups.some(g => g.key === input.group) || typeof input.topicSessions !== 'boolean') throw new Error('无效话题设置')
        if (input.topicSessions) next.sessions[input.group] ??= randomUUID()
        else delete next.sessions[input.group]
      } else if ('group' in input) {
        if (!this.snapshot().groups.some(g => g.key === input.group) || !Number.isInteger(input.rounds) ||
            input.rounds < 0 || input.rounds > RELIABLE_RELAY_MAX) throw new Error('无效群或轮数')
        if (input.rounds) next.groups[input.group] = input.rounds
        else {
          delete next.groups[input.group]
          delete next.decisions[input.group]
        }
      } else {
        if (!this.store.getBot(input.bot) || !Number.isInteger(input.seconds) || input.seconds < 0 || input.seconds > DAY / 1000) {
          throw new Error('无效机器人或时限')
        }
        if (input.seconds) next.timeouts[input.bot] = input.seconds
        else delete next.timeouts[input.bot]
      }
      await this.config.save([next])
      this.prefs = next
    })
  }

  decisionEpoch(bot: BotProfile, chat: string) {
    const epoch = this.prefs.decisions?.[keyFor(bot, chat)]
    return typeof epoch === 'string' && this.limit(bot, chat) ? epoch : undefined
  }

  session(bot: BotProfile, chat: string) {
    const epoch = this.prefs.sessions?.[keyFor(bot, chat)]
    if (epoch && bot.groupReplyMode !== 'owner-dm' && parseAllowedChatIds(bot.allowedChatIds).includes(chat)) {
      return { epoch, binding: this.binding(bot) }
    }
  }

  relaySession(source: RecordRow, target: BotProfile) {
    const session = this.session(target, source.chatId)
    return session && session.epoch === source.topicSession?.epoch ? session : undefined
  }

  sessionAuthorized(r: RecordRow, bot: BotProfile) {
    const current = this.session(bot, r.chatId)
    return !!current && current.epoch === r.topicSession?.epoch && current.binding === r.topicSession.binding &&
      r.chatType === 'group' && !r.ownerDm && !!r.senderOpenId && r.senderOpenId === this.store.peekOwnerState(bot.id).ownerOpenId
  }

  // Only an authenticated thread event can use the root alias. A plain quote is never a follow-up.
  currentSeat(msg: FeishuIncomingMessage, bot: BotProfile) {
    if (!msg.threadId || msg.chatType !== 'group') return
    const current = this.session(bot, msg.chatId)
    if (!current) return
    const [root, thread] = topics(msg, bot)
    const entry = this.get('seat-' + thread) ?? (msg.rootId ? this.get('seat-' + root) : undefined)
    if (!entry || (entry.at <= this.now() - SESSION_TTL && !this.protectedTopics().has(entry.id.slice(5)))) return
    const seat = entry.session
    if (seat?.epoch === current.epoch) return seat
  }

  currentRoute(msg: FeishuIncomingMessage, bot: BotProfile) {
    const seat = this.currentSeat(msg, bot)
    if (seat && seat.binding === this.binding(bot)) return seat.targetBot
  }

  private seat(r: RecordRow, mentionedAt?: number): Entry | undefined {
    const bot = this.store.getBot(r.botId)
    if (!bot || !r.topicSession || !this.sessionAuthorized(r, bot) || r.relayCancelled || r.repliedInThread === false ||
        (r.outcome && r.outcome !== 'completed') || r.status === 'failed') return
    const [root, thread] = topics(r, bot)
    const id = 'seat-' + (thread || root)
    const prior = this.get(id) ?? this.get('seat-' + root)
    // Only Feishu timestamps are comparable with a later explicit mention.
    const previous = prior?.session?.epoch === r.topicSession.epoch ? prior.session : undefined
    if (mentionedAt && (previous?.mentionedAt ?? 0) > mentionedAt) return prior
    return { id, topics: [], revision: 1, stage: 'done', charged: false, at: this.now(),
      session: { ...r.topicSession, targetBot: r.targetBot, mentionedAt: mentionedAt ?? previous?.mentionedAt } }
  }

  async takeOver(r: RecordRow, mentionedAt?: number) {
    if (!r.topicSession || r.repliedInThread === false) return
    const entry = await this.write(() => {
      const current = this.store.peekRequest(r.requestId)
      const seat = current && this.seat(current, mentionedAt)
      if (!seat) throw new Error('Topic request settled or authorization changed')
      return seat
    }, r)
    await this.replayHandoff(entry)
  }

  // Run outside the journal lock and after completion so a buffered /cancel
  // cannot cancel the very transfer that made its recipient eligible.
  async replayHandoff(entry: Entry) {
    const handoff = this.handoffs.get(entry)
    if (!handoff) return
    this.handoffs.delete(entry)
    await this.onHandoff(handoff.previous, handoff.next)
  }

  // Serialize against relay acceptance. Validate before claiming, commit both
  // identities and the seat together, then persist the request under this lock.
  // No Feishu or webhook I/O is allowed in either callback.
  claimTopic(bot: BotProfile, msg: FeishuIncomingMessage, valid: () => boolean, accept: () => Promise<boolean>, mention?: RecordRow, relayBinding?: string) {
    return this.serial(async () => {
      const session = this.session(bot, msg.chatId)
      if (!session || !valid()) return false
      const [root, thread] = topics(msg, bot)
      const scope = thread || keyFor(bot, msg.chatId)
      const id = 'time-' + scope
      const now = this.now()
      const next = new Map(this.entries)
      this.pruneSessions(next)
      const existing = next.get(id)?.watermark
      const history = existing?.epoch === session.epoch ? existing : undefined
      const time = msg.createTimeMs, hash = digest(msg.messageId)
      // Older journal versions only have a scalar time, without the ID.
      let floor = history?.floor ?? 0
      const recent: [number, string][] = [...(history?.recent ?? [])]
      if (history?.time) recent.push([history.time, ''])
      if (time <= floor || recent.some(([at]) => at === time)) return false
      for (const row of next.values()) {
        if (row.watermark?.epoch === session.epoch && row.watermark.recent?.some(([, value]) => value === hash)) return false
      }
      recent.push([time, hash])
      recent.sort((a, b) => a[0] - b[0])
      if (recent.length > TOPIC_WINDOW) {
        const removed = recent.shift()!
        if (removed[0] === time) return false
        floor = removed[0]
      }
      next.set(id, { id, topics: [], revision: 1, stage: 'done', charged: false, at: now,
        watermark: { epoch: session.epoch, recent, floor } })
      if (thread) {
        if (relayBinding) {
          const alias = this.alias([root, thread])
          next.set(alias.id, alias)
        }
        const key = 'seat-' + thread
        const alias = msg.rootId && 'seat-' + root
        const previous = next.get(key) ?? (alias ? next.get(alias) : undefined)
        const seat = mention ? this.seat(mention, time) : previous
        if (mention && !seat) return false
        if (seat?.session?.epoch === session.epoch) {
          next.set(key, { ...seat, id: key, at: now })
          if (alias) next.delete(alias)
        }
      }
      this.pruneSessions(next, scope)
      this.pruneJournal(next)
      await this.journal.save([...next.values()])
      let saved = false
      try {
        saved = valid() && await accept()
        if (saved) this.entries = next
        return saved
      } finally {
        if (!saved) await this.journal.save([...this.entries.values()])
      }
    })
  }

  private protectedTopics() {
    const keys = new Set<string>()
    for (const row of [...this.store.peekActiveRequests(), ...this.pending().map(e => e.job!.source)]) {
      const bot = row.topicSession && this.store.getBot(row.botId)
      if (!bot) continue
      for (const key of topics(row, bot)) keys.add(key)
      if (!row.threadId || row.messageId === row.rootId) keys.add(keyFor(bot, row.chatId))
    }
    return keys
  }

  // Only session state is evictable. Quota edges, jobs and permission notices
  // have independent lifetimes. A busy topic pins both its handler and window.
  private pruneSessions(next: Map<string, Entry>, current?: string) {
    const active = new Set(Object.values(this.prefs.sessions ?? {}))
    const pinned = this.protectedTopics()
    if (current) pinned.add(current)
    const idle = new Map<string, number>()
    for (const [id, row] of next) {
      const epoch = row.session?.epoch ?? row.watermark?.epoch
      if (!epoch) continue
      if (!active.has(epoch)) { next.delete(id); continue }
      const key = id.slice(5)
      if (!pinned.has(key)) idle.set(key, Math.max(idle.get(key) ?? 0, row.at))
    }
    const cutoff = this.now() - SESSION_TTL
    const ordered = [...idle].sort((a, b) => b[1] - a[1])
    for (const [i, [key, at]] of ordered.entries()) {
      if (at > cutoff && i < MAX_IDLE_TOPICS - (current ? 1 : 0)) continue
      next.delete('seat-' + key)
      next.delete('time-' + key)
    }
  }

  async reservePermissionNotice(bot: BotProfile, chat: string) {
    const session = this.session(bot, chat)
    if (!session) return false
    const id = 'permission-' + digest([session.epoch, bot.appId])
    let reserved = false
    await this.write(() => {
      const existing = this.get(id)
      if (existing) return existing
      reserved = true
      return { id, topics: [], revision: 1, stage: 'done', charged: false, at: this.now(), permissionNotice: session.epoch }
    })
    return reserved
  }

  timeout(bot: string) { return Math.min(DAY / 1000, this.prefs.timeouts[bot] || 0) }
  limit(bot: BotProfile, chat: string) {
    const value = this.prefs.groups[keyFor(bot, chat)]
    return Number.isInteger(value) && value >= 1 ? Math.min(value, RELIABLE_RELAY_MAX) : 0
  }
  binding(bot: BotProfile) {
    const owner = this.store.peekOwnerState(bot.id)
    // Preserve existing seats and queued jobs when no group override is set.
    const fields = [bot.id, bot.domain, bot.appId, owner.ownerOpenId, owner.pairedAt, bot.targetBot, bot.webhookUrl, bot.botRoutes]
    const groupUrl = bot.groupWebhookUrl?.trim()
    if (groupUrl) fields.push(groupUrl)
    return digest(fields)
  }
  sourceAuthorized(r: RecordRow, bot: BotProfile) {
    return !!r.relayBinding && r.relayBinding === this.binding(bot) && !r.relayCancelled && !r.denialReason &&
      r.kind !== 'notify' && r.chatType === 'group' && !r.ownerDm && bot.groupReplyMode !== 'owner-dm' &&
      (!r.senderRole || r.senderRole === 'owner') && !!r.senderOpenId && this.store.peekOwnerState(bot.id).ownerOpenId === r.senderOpenId &&
      parseAllowedChatIds(bot.allowedChatIds).includes(r.chatId)
  }
  authorized(r: RecordRow, bot: BotProfile) {
    return this.sourceAuthorized(r, bot) && !!this.limit(bot, r.chatId)
  }

  topicMatcher(msg: Parameters<typeof topics>[0], bot: BotProfile) {
    const keys = msg.threadId || msg.rootId ? this.aliases(topics(msg, bot)) : undefined
    return (r: RecordRow) => r.botId === bot.id && r.chatId === msg.chatId &&
      (keys ? topics(r, bot).some(k => keys.has(k)) : !r.threadId && !r.rootId)
  }

  policy(r: RecordRow, bot: BotProfile, except?: string) {
    const max = this.limit(bot, r.chatId)
    if (!max && !r.relayBinding) return
    const aliases = this.aliases(topics(r, bot))
    let remaining = RELIABLE_RELAY_TOPIC_DAILY_MAX
    for (const e of this.entries.values()) {
      if (e.id !== except && e.charged && (e.stage !== 'done' || e.at > this.now() - DAY) &&
          e.topics.some(t => aliases.has(t))) remaining--
    }
    return { max, remaining, authorized: this.authorized(r, bot) }
  }

  private aliases(ids: string[], entries = this.entries) {
    const keys = new Set(ids)
    let size
    do {
      size = keys.size
      for (const e of entries.values()) {
        if (e.topics.some(k => keys.has(k))) for (const k of e.topics) keys.add(k)
      }
    } while (size !== keys.size)
    return keys
  }

  get(id: string) { return this.entries.get(id) }
  replaced(id: string) { return [...this.entries.values()].some(e => e.replaces === id) }
  // Batch the same conflict check for discovery without scanning the
  // journal once per retained request. Reply-only jobs can still resume.
  claimedSources() {
    const claimed = new Set<string>()
    for (const e of this.entries.values()) {
      if (e.replaces) claimed.add(e.replaces)
      if (e.job && !e.job.replyOnly) claimed.add(e.id)
    }
    return claimed
  }
  decisionConflict(id: string) {
    if (this.replaced(id)) return 'claimed'
    const pending = this.get(id)?.job
    if (pending) return pending.replyOnly ? 'waiting' : 'claimed'
  }
  pending() { return [...this.entries.values()].filter(e => !!e.job) }
  canRespond(id: string) {
    const parent = this.pending().find(e => e.job!.childId === id)
    return !parent || (!parent.job!.source.relayCancelled && (parent.stage === 'sending' || parent.stage === 'accepted'))
  }
  owns(id: string) { return this.pending().some(e => e.job!.childId === id || e.job!.source.requestId === id) }

  // Persist cancellation independently of history, including queued requests
  // whose source row may be pruned before the next connection.
  async cancel(id: string) {
    for (const { id: key } of this.pending().filter(e => e.job!.source.requestId === id || e.job!.childId === id)) {
      await this.write(() => {
        const e = this.get(key)!
        if (!e.job) return e
        return { ...e, revision: e.revision + 1, job: { ...e.job, source: { ...e.job.source, relayCancelled: true } } }
      })
    }
  }

  // No network work under this lock. The callback re-evaluates policy on the
  // latest committed rows, including concurrent reservations for the last slot.
  write(build: () => Entry, observed?: RecordRow) {
    return this.serial(async () => {
      const e = build()
      if (this.get(e.id) === e) return e
      const next = new Map(this.entries)
      next.set(e.id, e)
      const bot = observed && this.store.getBot(observed.botId)
      if (observed?.relayBinding && observed.threadId && bot) {
        const alias = this.alias(topics(observed, bot))
        next.set(alias.id, alias)
      }
      let transfer = observed?.relayParentRequestId ? observed : undefined
      let handler = transfer && e.session
      // A confirmed relay and its new handler survive the same atomic journal flip.
      if (e.stage === 'accepted' && e.job && !e.job.decision && !e.job.source.relayCancelled) {
        const child = this.store.peekRequest(e.job.childId)
        const seat = child && this.seat(child)
        if (seat) {
          next.set(seat.id, seat)
          transfer = child
          handler = seat.session
        }
      }
      let previous: TopicSeat | undefined
      const target = transfer && this.store.getBot(transfer.botId)
      if (transfer && target && handler) {
        const [root, thread] = topics(transfer, target)
        previous = (this.get('seat-' + (thread || root)) ?? this.get('seat-' + root))?.session
      }
      this.pruneSessions(next, e.session ? e.id.slice(5) : undefined)
      this.pruneJournal(next)
      await this.journal.save([...next.values()])
      this.entries = next
      if (previous && handler && previous.epoch === handler.epoch && previous.binding !== handler.binding) {
        this.handoffs.set(e, { previous, next: handler })
      }
      return e
    })
  }

  private pruneJournal(next: Map<string, Entry>) {
    const active = new Set(Object.values(this.prefs.sessions ?? {}))
    const now = this.now(), cutoff = now - DAY
    // Retain every alias edge in a live component, even when its own
    // observation is older than the charges that depend on it.
    let live: Set<string> | undefined
    for (const [key, row] of next) {
      const epoch = row.session?.epoch ?? row.permissionNotice ?? row.watermark?.epoch
      if (epoch && active.has(epoch)) continue
      if (row.job || row.at > cutoff || (row.decision && row.at > now - 30 * DAY)) continue
      if (key.startsWith('alias-')) {
        live ??= this.aliases([...next.values()].flatMap(r =>
          r.job || (r.charged && r.at > cutoff) || (r.topicNoticeAt ?? -Infinity) > cutoff ? r.topics : []), next)
        if (row.topics.some(k => live?.has(k))) continue
      }
      next.delete(key)
    }
  }

  create(id: string, bot: BotProfile, build: () => Job) {
    return this.write(() => {
      if (this.get(id)) throw new Error('Already recorded')
      const job = build()
      if (job.decision ? this.decisionConflict(job.source.requestId) : this.replaced(job.source.requestId)) {
        throw new Error('Source already claimed')
      }
      return { id, job, stage: job.decision ? 'ready' : 'prepared', at: this.now(), revision: 1,
        ...(job.decision ? { replaces: job.source.requestId } : {}), topics: topics(job.source, bot),
        charged: !job.decision && !job.replyOnly && !job.reason, decision: !!job.decision }
    })
  }

  move(e: Entry, stage: Entry['stage'], changes: Partial<Entry> = {}) {
    return this.write(() => {
      if (this.get(e.id) !== e) throw new Error('Relay state changed')
      const next = { ...e, ...changes, stage, revision: e.revision + 1 }
      if (stage === 'done') { delete next.job; next.at = this.now() }
      return next
    })
  }

  // Reserve the notice before sending, under the same lock as quota writes.
  // A manual retry of this exact uncertain send may reuse its reservation.
  reserveNotice(e: Entry) {
    return this.write(() => {
      if (this.get(e.id) !== e) throw new Error('Relay state changed')
      const now = this.now()
      const next = { ...e, revision: e.revision + 1, charged: false }
      if (e.job?.reason === 'relay_topic_limit') {
        const keys = this.aliases(e.topics)
        for (const other of this.entries.values()) {
          if (other.id !== e.id && other.topicNoticeAt !== undefined && other.topicNoticeAt > now - DAY &&
              other.topics.some(k => keys.has(k))) {
            delete next.job
            return { ...next, stage: 'done', at: now }
          }
        }
        next.topicNoticeAt = now
      }
      return { ...next, stage: 'notice' }
    })
  }

  private alias(keys: string[]): Entry {
    return { id: 'alias-' + digest(keys), topics: keys, at: this.now(), stage: 'done', charged: false, revision: 1 }
  }

  async observe(r: RecordRow, bot: BotProfile) {
    if (!r.threadId || !this.limit(bot, r.chatId)) return
    const keys = topics(r, bot)
    if (this.get('alias-' + digest(keys))?.at !== this.now()) await this.write(() => this.alias(keys))
  }
}
