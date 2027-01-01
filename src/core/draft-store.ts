// Worker-side panel draft store: keeps live form drafts (including in-memory appSecret)
// across declarative panel unmount/remount, and persists ONLY non-secret fields to `storage:own`.
import { normalizeAttachmentLookback } from '../feishu/attachments'
import {
  DEFAULT_SESSION_MODE,
  FEISHU_OPEN_DOMAIN,
  migratePanelTab,
  assertValidNeedsYouMode,
  needsYouSettings,
  resolveNeedsYouMode,
  type AddBotDraft,
  type AddMode,
  type AddRouteDraft,
  type DraftClearScope,
  type EditBotDraft,
  type GroupAccess,
  type PanelDraftState
} from '../types'
import { serializedBytes, STORAGE_KEYS, STORAGE_VALUE_BYTES, writeBoundedValue, type KeyValueStorage } from './store'
import { createSerialQueue, errText, isPlainObject } from './utils'

const VALID_MODES = new Set<AddMode>(['one-click', 'manual'])
const CLEAR_FIELDS: Record<Exclude<DraftClearScope, 'all'>, readonly (keyof PanelDraftState)[]> = {
  add: ['addDraft', 'addMode'], edit: ['editingBotId', 'editDraft'],
  import: ['importJsonDraft'], owner: ['ownerNameDraft', 'copyOwnerSource'], route: ['routeDraft']
}
const str = (v: unknown, max = 20_000, fb = ''): string => (typeof v === 'string' ? v.slice(0, max) : fb)
const groupDraft = (raw: unknown): Record<string, GroupAccess> => {
  if (!isPlainObject(raw)) return {}
  return Object.fromEntries(Object.entries(raw).slice(0, 100).filter(([key, value]) => /^[A-Za-z0-9_-]{1,200}$/.test(key) && isPlainObject(value)).map(([key, value]) => {
    const entry = value as Record<string, unknown>
    return [key, {
      wake: entry.wake === 'all' || entry.wake === 'roster' ? entry.wake : 'owner',
      allRole: entry.allRole === 'decider' ? 'decider' : 'member',
      roster: Array.isArray(entry.roster) ? entry.roster.filter(isPlainObject).slice(0, 100).map((member) => ({ openId: str(member.openId, 200), label: str(member.label, 80), role: member.role === 'decider' ? 'decider' : 'member' })) : []
    } as GroupAccess]
  }))
}
const optNullableId = (v: unknown): string | null | undefined =>
  v === null ? null : typeof v === 'string' && v.trim() ? v.trim().slice(0, 128) : undefined

function baseBotDraft(r: Record<string, unknown>) {
  assertValidNeedsYouMode(r.needsYouMode)
  return {
    name: str(r.name), appId: str(r.appId, 256), appSecret: str(r.appSecret, 512),
    domain: str(r.domain, 256, FEISHU_OPEN_DOMAIN) || FEISHU_OPEN_DOMAIN,
    targetBot: str(r.targetBot, 256), ...(r.targetBotCustom ? { targetBotCustom: true as const } : {}),
    webhookUrl: str(r.webhookUrl, 4096),
    ...needsYouSettings(resolveNeedsYouMode({ enableNeedsYou: r.enableNeedsYou === true, needsYouMode: r.needsYouMode }))
  }
}

export function normalizePanelDraft(raw: unknown, now = Date.now()): PanelDraftState | null {
  if (!isPlainObject(raw)) return null
  const out: PanelDraftState = {
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0 ? Math.round(raw.updatedAt) : now
  }
  const migratedTab = migratePanelTab(raw.activeTab)
  if (migratedTab) out.activeTab = migratedTab
  const selectedBotId = optNullableId(raw.selectedBotId)
  if (selectedBotId !== undefined) out.selectedBotId = selectedBotId
  if (typeof raw.addMode === 'string' && VALID_MODES.has(raw.addMode as AddMode)) out.addMode = raw.addMode as AddMode
  if (isPlainObject(raw.addDraft)) out.addDraft = { ...baseBotDraft(raw.addDraft), copyOwnerFromBotId: str(raw.addDraft.copyOwnerFromBotId, 128) } as AddBotDraft
  const editingBotId = optNullableId(raw.editingBotId)
  if (editingBotId !== undefined) out.editingBotId = editingBotId
  if (isPlainObject(raw.editDraft)) {
    out.editDraft = {
      ...baseBotDraft(raw.editDraft), clearWebhook: Boolean(raw.editDraft.clearWebhook),
      groupWebhookUrl: str(raw.editDraft.groupWebhookUrl, 4096), clearGroupWebhook: Boolean(raw.editDraft.clearGroupWebhook),
      fastWebhookUrl: str(raw.editDraft.fastWebhookUrl, 4096), clearFastWebhook: Boolean(raw.editDraft.clearFastWebhook),
      botRoutes: str(raw.editDraft.botRoutes),
      clearBotRoutes: Boolean(raw.editDraft.clearBotRoutes), allowedChatIds: str(raw.editDraft.allowedChatIds),
      enableOutboundMessages: raw.editDraft.enableOutboundMessages === true,
      enableActiveMessaging: raw.editDraft.enableActiveMessaging === true,
      enableAttachments: raw.editDraft.enableAttachments === true,
      attachmentLookbackMinutes: normalizeAttachmentLookback(raw.editDraft.attachmentLookbackMinutes),
      enableMemberAccess: raw.editDraft.enableMemberAccess === true,
      groupAccess: groupDraft(raw.editDraft.groupAccess), memberRejectionText: str(raw.editDraft.memberRejectionText, 500),
      allowedFileRoots: Array.isArray(raw.editDraft.allowedFileRoots) ? raw.editDraft.allowedFileRoots.filter((root): root is string => typeof root === 'string') : [],
      allowGroupPrefixWithoutMention: Boolean(raw.editDraft.allowGroupPrefixWithoutMention),
      groupReplyMode: raw.editDraft.groupReplyMode === 'owner-dm' ? 'owner-dm' : 'in-place',
      sessionMode: raw.editDraft.sessionMode === 'new' ? 'new' : DEFAULT_SESSION_MODE,
      autoConnect: raw.editDraft.autoConnect !== false
    } as EditBotDraft
  }
  if (isPlainObject(raw.routeDraft)) {
    const botId = str(raw.routeDraft.botId, 128).trim(), routeName = str(raw.routeDraft.routeName, 256)
    const routeNameCustom = Boolean(raw.routeDraft.routeNameCustom), webhookUrl = str(raw.routeDraft.webhookUrl, 4096)
    if (botId && (routeName || routeNameCustom || webhookUrl)) {
      out.routeDraft = { botId, routeName, ...(routeNameCustom ? { routeNameCustom: true } : {}), webhookUrl } as AddRouteDraft
    }
  }
  if (typeof raw.ownerNameDraft === 'string') out.ownerNameDraft = str(raw.ownerNameDraft, 128)
  if (typeof raw.copyOwnerSource === 'string') out.copyOwnerSource = str(raw.copyOwnerSource, 128)
  if (typeof raw.importJsonDraft === 'string') out.importJsonDraft = str(raw.importJsonDraft, 180_000)
  return out
}

/** Strict I-1 boundary: strips ALL `appSecret` fields before writing to `storage:own`. */
export const stripDraftSecretsForStorage = (d: PanelDraftState): PanelDraftState => ({
  ...d,
  ...(d.addDraft ? { addDraft: { ...d.addDraft, appSecret: '' } } : {}),
  ...(d.editDraft ? { editDraft: { ...d.editDraft, appSecret: '' } } : {})
})

export class PanelDraftStore {
  private memoryDraft: PanelDraftState | null = null
  private readonly enqueue = createSerialQueue()
  private loaded = false
  private readonly now: () => number
  private readonly log: (msg: string) => void

  constructor(private readonly storage: KeyValueStorage, opts: { now?: () => number; log?: (msg: string) => void } = {}) {
    this.now = opts.now ?? Date.now
    this.log = opts.log ?? (() => undefined)
  }

  async load(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const raw = await this.storage.get(STORAGE_KEYS.panelDraft)
      if (!this.memoryDraft && raw !== null) {
        const normalized = normalizePanelDraft(raw, this.now())
        this.memoryDraft = normalized ? stripDraftSecretsForStorage(normalized) : null
      }
    } catch (err) {
      this.log(`panel draft load skipped: ${errText(err)}`)
    }
  }

  get = (): PanelDraftState | null => (this.memoryDraft ? structuredClone(this.memoryDraft) : null)

  async save(input: PanelDraftState): Promise<void> {
    this.memoryDraft = normalizePanelDraft(input, this.now())
    await this.persist(this.memoryDraft ? stripDraftSecretsForStorage(this.memoryDraft) : null)
  }

  async clear(scope: DraftClearScope = 'all'): Promise<void> {
    if (scope === 'all' || !this.memoryDraft) {
      this.memoryDraft = null
      return this.persist(null)
    }
    const next: PanelDraftState = { ...structuredClone(this.memoryDraft), updatedAt: this.now() }
    for (const key of CLEAR_FIELDS[scope]) delete next[key]
    const hasFields = Object.entries(next).some(([k, v]) => k !== 'updatedAt' && (typeof v === 'string' ? Boolean(v) : v !== undefined))
    this.memoryDraft = hasFields ? next : null
    await this.persist(this.memoryDraft ? stripDraftSecretsForStorage(this.memoryDraft) : null)
  }

  private persist(sanitized: PanelDraftState | null): Promise<void> {
    return this.enqueue(async () => {
      try {
        if (!sanitized) return await this.storage.delete(STORAGE_KEYS.panelDraft)
        let payload = sanitized
        if (serializedBytes(payload) > STORAGE_VALUE_BYTES) {
          const { importJsonDraft: _omit, ...trimmed } = payload
          payload = trimmed
        }
        if (serializedBytes(payload) <= STORAGE_VALUE_BYTES) await writeBoundedValue(this.storage, STORAGE_KEYS.panelDraft, payload)
      } catch (err) {
        this.log(`panel draft persist skipped: ${errText(err)}`)
      }
    })
  }
}
