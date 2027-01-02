import type { JsonValue } from 'orca/host'
import type { SecretStore } from '../src/core/bot-manager'
import type { CallerIdentity } from '../src/core/caller-identity'
import type { KeyValueStorage } from '../src/core/store'

const testBotId = async (name: string | null) => name && `id:${name.trim().toLowerCase()}`
/** Treats the session id as the caller's bot name. Ids never equal names, so a comparison by name fails. */
export const TEST_IDENTITY: CallerIdentity = { botOf: testBotId, idOf: testBotId, settle: async () => null }

export function findUndefined(value: unknown, path = '$'): string | null {
  if (value === undefined) return path
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return null
  if (typeof value === 'number') return Number.isFinite(value) ? null : path
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const bad = findUndefined(value[i], `${path}[${i}]`)
      if (bad) return bad
    }
    return null
  }
  if (typeof value === 'object') {
    for (const k of Object.keys(value as Record<string, unknown>)) {
      const bad = findUndefined((value as Record<string, unknown>)[k], `${path}.${k}`)
      if (bad) return bad
    }
    return null
  }
  return path
}

/** Mirrors Orca's zod `z.json()` IPC check: rejects any `undefined` property/element or non-finite number. */
export function assertStrictJson(value: unknown): void {
  if (findUndefined(value) !== null) throw new Error('value: Invalid input')
}

export interface MemoryStorageOptions {
  strictJson?: boolean
  maxBytes?: number
  onSet?: (key: string, value: JsonValue) => void | Promise<void>
}

export class MemoryStorage implements KeyValueStorage {
  readonly data = new Map<string, JsonValue>()
  onSet?: (key: string, value: JsonValue) => void | Promise<void>
  private readonly strictJson: boolean
  private readonly maxBytes?: number

  constructor(opts: MemoryStorageOptions = {}) {
    this.strictJson = opts.strictJson ?? true
    this.maxBytes = opts.maxBytes ?? 262_144
    this.onSet = opts.onSet
  }

  async get(key: string): Promise<JsonValue | null> {
    return this.data.has(key) ? structuredClone(this.data.get(key)!) : null
  }

  async set(key: string, value: JsonValue): Promise<void> {
    if (this.strictJson) assertStrictJson(value)
    if (this.onSet) await this.onSet(key, value)
    if (this.maxBytes !== undefined && new TextEncoder().encode(JSON.stringify(value)).length > this.maxBytes) {
      throw new Error('Orca storage value too large')
    }
    this.data.set(key, structuredClone(value))
  }

  async delete(key: string): Promise<void> {
    this.data.delete(key)
  }

  async keys(): Promise<string[]> {
    return Array.from(this.data.keys())
  }
}

export class MemorySecrets implements SecretStore {
  readonly map = new Map<string, string>()
  onGet?: () => Promise<void>

  async get(key: string): Promise<string | null> {
    if (this.onGet) await this.onGet()
    return this.map.get(key) ?? null
  }

  async set(key: string, value: string): Promise<void> {
    this.map.set(key, value)
  }

  async delete(key: string): Promise<void> {
    this.map.delete(key)
  }
}
