import { RELIABLE_RELAY_MAX, maskFeishuId, type BotProfile, type BridgeRequestRecord as RecordRow,
  type RelayControl, type RelayChange } from '../types'
import { parseAllowedChatIds } from './guard'
import { digest } from './needs-you-items'
import type { BridgeStore } from './store'
import { createSerialQueue } from './utils'

export const DAY = 86_400_000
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
}

// Initial round plus three recoveries. Each round permits two identical PATCH calls.
export const MAX_PATCH_ROUNDS = 4
export const uncertain = (e: Entry) => ['replying', 'posting', 'sending', 'notice'].includes(e.stage)
const keyFor = (bot: BotProfile, chat: string) => digest([bot.domain, chat])
const topics = (r: Pick<RecordRow, 'chatId' | 'messageId' | 'rootId' | 'threadId'>, bot: BotProfile) => {
  const group = keyFor(bot, r.chatId)
  return [digest([group, 'root', r.rootId || r.messageId]), ...(r.threadId ? [digest([group, 'thread', r.threadId])] : [])]
}

interface Preferences { groups: Record<string, number>; timeouts: Record<string, number> }

// The journal is also the quota log. One atomic root flip reserves capacity and
// fixes the operation identity. History pruning cannot reclaim this capacity.
export class RelayLedger {
  private readonly serial = createSerialQueue()
  private entries = new Map<string, Entry>()
  private prefs: Preferences = { groups: {}, timeouts: {} }
  private loaded = false
  private readonly journal
  private readonly config

  constructor(private store: BridgeStore, private now: () => number) {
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
      groups.set(key, { key, label: bot.domain + ' · ' + maskFeishuId(chat) + ' · ' + key.slice(0, 6), rounds: this.prefs.groups[key] ?? 0 })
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
      const next = { groups: { ...this.prefs.groups }, timeouts: { ...this.prefs.timeouts } }
      if ('group' in input) {
        if (!this.snapshot().groups.some(g => g.key === input.group) || !Number.isInteger(input.rounds) ||
            input.rounds < 0 || input.rounds > RELIABLE_RELAY_MAX) throw new Error('无效群或轮数')
        if (input.rounds) next.groups[input.group] = input.rounds
        else delete next.groups[input.group]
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

  timeout(bot: string) { return Math.min(DAY / 1000, this.prefs.timeouts[bot] || 0) }
  limit(bot: BotProfile, chat: string) {
    const value = this.prefs.groups[keyFor(bot, chat)]
    return Number.isInteger(value) && value >= 1 ? Math.min(value, RELIABLE_RELAY_MAX) : 0
  }
  binding(bot: BotProfile) {
    const owner = this.store.peekOwnerState(bot.id)
    return digest([bot.id, bot.domain, bot.appId, owner.ownerOpenId, owner.pairedAt, bot.targetBot, bot.webhookUrl, bot.botRoutes])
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
    let remaining = 40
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
  write(build: () => Entry) {
    return this.serial(async () => {
      const e = build()
      const next = new Map(this.entries)
      next.set(e.id, e)
      const now = this.now(), cutoff = now - DAY
      // Retain every alias edge in a live component, even when its own
      // observation is older than the charges that depend on it.
      let live: Set<string> | undefined
      for (const [key, row] of next) {
        if (row.job || row.at > cutoff || (row.decision && row.at > now - 30 * DAY)) continue
        if (key.startsWith('alias-')) {
          live ??= this.aliases([...next.values()].flatMap(r =>
            r.job || (r.charged && r.at > cutoff) || (r.topicNoticeAt ?? -Infinity) > cutoff ? r.topics : []), next)
          if (row.topics.some(k => live?.has(k))) continue
        }
        next.delete(key)
      }
      await this.journal.save([...next.values()])
      this.entries = next
      return e
    })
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

  async observe(r: RecordRow, bot: BotProfile) {
    if (!r.threadId || !this.limit(bot, r.chatId)) return
    const keys = topics(r, bot)
    const id = 'alias-' + digest(keys)
    if (this.get(id)?.at !== this.now()) await this.write(() => ({ id, topics: keys, at: this.now(), stage: 'done', charged: false, revision: 1 }))
  }
}
