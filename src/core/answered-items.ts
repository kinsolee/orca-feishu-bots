import { digest, DISCOVERY_PAGE, validId, type Detail, type Item, type ItemReader } from './needs-you-items'
import type { KeyValueStorage } from './store'
import { isPlainObject } from './utils'

// Checkpoints contain only identities and cursors. Never persist activity text
// or treat a checkpoint as evidence of an answer.
type Candidate = {
  uid: string; number: number; version: number; bot: string
  after?: string; ask?: string
}
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0
function candidate(value: unknown): value is Candidate {
  return isPlainObject(value) && typeof value.uid === 'string' && typeof value.bot === 'string' &&
    positive(value.number) && positive(value.version) && validId(value.after) &&
    (value.ask === undefined || validId(value.ask))
}

const eligible = (item: Item, bot: string, target: string) =>
  !!bot && !!item.uid && positive(item.number) && positive(item.version) &&
  item.status === 'in_progress' && !item.question && !item.people?.length &&
  item.owner.botId === bot && item.owner.name === target

export class AnsweredItems {
  private readonly seen = new Set<string>()

  constructor(private reader: ItemReader, private storage: KeyValueStorage) {}

  // One list page and at most one activity page per row per regular poll.
  // A long history resumes on the next tick before moving to the next list page.
  async scan(options: {
    botId: string; scope: string; since: number; target: string; earliest: number; sourceSet: string
    check(): void
    linked(event: Detail['events'][number]): boolean
    inspect(row: Candidate, event: string, detail?: Detail): Promise<void>
    deferred(): void
  }) {
    const key = 'feishu-bots:answered:' + digest(options.botId)
    const saved = await this.storage.get(key)
    const state = isPlainObject(saved) && saved.scope === options.scope && saved.since === options.since ? saved : {}
    let cursor = typeof state.cursor === 'string' ? state.cursor : undefined
    const rows = Array.isArray(state.rows) ? state.rows.filter(candidate).slice(0, DISCOVERY_PAGE) : []
    if (!rows.length) {
      options.check()
      const page = await this.reader.list(options.target, cursor, 'in-progress').catch(async error => {
        // An expired opaque cursor must not wedge all subsequent scans.
        if (cursor) await this.storage.delete(key)
        throw error
      })
      cursor = page.nextCursor !== cursor ? page.nextCursor : undefined
      for (const item of page.items.slice(0, DISCOVERY_PAGE)) {
        // The CLI lists newest changes first. Equal timestamps may span pages.
        if (positive(item.lastActivityAt) && item.lastActivityAt < options.earliest) { cursor = undefined; break }
        if (!eligible(item, page.botId, options.target)) continue
        rows.push({ uid: item.uid, number: item.number, version: item.version, bot: page.botId })
      }
    }
    const pending: Candidate[] = []
    for (const row of rows) {
      const id = digest([options.scope, options.since, options.sourceSet, row.uid, row.version])
      if (this.seen.has(id)) continue
      options.check()
      try {
        const detail = await this.reader.show(row.number, row.after)
        options.check()
        const { item, nextCursor } = detail
        if (!eligible(item, row.bot, options.target) || item.uid !== row.uid || item.number !== row.number ||
            item.version !== row.version) continue
        for (const event of detail.events) {
          if (!event.data.ask) continue
          if (validId(event.id) && options.linked(event)) row.ask = event.id
          else delete row.ask
        }
        if (nextCursor) {
          if (!validId(nextCursor) || (row.after && Number(nextCursor.slice(1)) <= Number(row.after.slice(1)))) continue
          pending.push({ ...row, after: nextCursor })
          continue
        }
        if (row.ask) await options.inspect(row, row.ask, row.after ? undefined : detail)
        // Skip unchanged activity, never cache failed reads.
        this.seen.add(id)
        if (this.seen.size > 256) this.seen.delete(this.seen.values().next().value!)
      } catch { options.deferred() }
    }
    options.check()
    if (cursor || pending.length) {
      await this.storage.set(key, { scope: options.scope, since: options.since, cursor: cursor ?? null, rows: pending })
    } else if (saved) await this.storage.delete(key)
  }
}
