// Worker-side panel draft store: keeps full live form drafts (including in-memory appSecret)
// across declarative panel unmount/remount, and persists ONLY non-secret fields to `storage:own`.
// Never emits `bridge.snapshot` broadcasts.
import {
  FEISHU_OPEN_DOMAIN,
  type AddBotDraft,
  type AddMode,
  type AddRouteDraft,
  type DraftClearScope,
  type EditBotDraft,
  type GroupReplyMode,
  type PanelDraftState,
  type PanelTab
} from '../types'
import { serializedBytes, STORAGE_KEYS, STORAGE_VALUE_BYTES, writeBoundedValue, type KeyValueStorage } from './store'

const VALID_TABS = new Set<PanelTab>(['bots', 'add', 'requests', 'backup'])
const VALID_ADD_MODES = new Set<AddMode>(['one-click', 'manual'])
const MAX_TEXT_FIELD_LEN = 20_000
const MAX_IMPORT_DRAFT_LEN = 180_000

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clampString(value: unknown, fallback = '', maxLen = MAX_TEXT_FIELD_LEN): string {
  if (typeof value !== 'string') return fallback
  return value.length > maxLen ? value.slice(0, maxLen) : value
}

function normalizeAddDraft(raw: unknown): AddBotDraft | undefined {
  if (!isPlainObject(raw)) return undefined
  return {
    name: clampString(raw.name),
    appId: clampString(raw.appId, '', 256),
    appSecret: clampString(raw.appSecret, '', 512),
    domain: clampString(raw.domain, FEISHU_OPEN_DOMAIN, 256) || FEISHU_OPEN_DOMAIN,
    targetBot: clampString(raw.targetBot, '', 256),
    ...(raw.targetBotCustom ? { targetBotCustom: true } : {}),
    webhookUrl: clampString(raw.webhookUrl, '', 4096),
    copyOwnerFromBotId: clampString(raw.copyOwnerFromBotId, '', 128)
  }
}

function normalizeEditDraft(raw: unknown): EditBotDraft | undefined {
  if (!isPlainObject(raw)) return undefined
  const groupReplyMode: GroupReplyMode = raw.groupReplyMode === 'owner-dm' ? 'owner-dm' : 'in-place'
  return {
    name: clampString(raw.name),
    appId: clampString(raw.appId, '', 256),
    appSecret: clampString(raw.appSecret, '', 512),
    domain: clampString(raw.domain, FEISHU_OPEN_DOMAIN, 256) || FEISHU_OPEN_DOMAIN,
    targetBot: clampString(raw.targetBot, '', 256),
    ...(raw.targetBotCustom ? { targetBotCustom: true } : {}),
    webhookUrl: clampString(raw.webhookUrl, '', 4096),
    clearWebhook: Boolean(raw.clearWebhook),
    botRoutes: clampString(raw.botRoutes),
    clearBotRoutes: Boolean(raw.clearBotRoutes),
    allowedChatIds: clampString(raw.allowedChatIds),
    allowGroupPrefixWithoutMention: Boolean(raw.allowGroupPrefixWithoutMention),
    groupReplyMode,
    autoConnect: raw.autoConnect !== false
  }
}

function normalizeRouteDraft(raw: unknown): AddRouteDraft | undefined {
  if (!isPlainObject(raw)) return undefined
  const botId = clampString(raw.botId, '', 128).trim()
  const routeName = clampString(raw.routeName, '', 256)
  const routeNameCustom = Boolean(raw.routeNameCustom)
  const webhookUrl = clampString(raw.webhookUrl, '', 4096)
  if (!botId || (!routeName && !routeNameCustom && !webhookUrl)) return undefined
  return {
    botId,
    routeName,
    ...(routeNameCustom ? { routeNameCustom: true } : {}),
    webhookUrl
  }
}

export function normalizePanelDraft(raw: unknown, now = Date.now()): PanelDraftState | null {
  if (!isPlainObject(raw)) return null
  const activeTab =
    typeof raw.activeTab === 'string' && VALID_TABS.has(raw.activeTab as PanelTab)
      ? (raw.activeTab as PanelTab)
      : undefined
  const selectedBotId =
    raw.selectedBotId === null
      ? null
      : typeof raw.selectedBotId === 'string' && raw.selectedBotId.trim()
        ? raw.selectedBotId.trim().slice(0, 128)
        : undefined
  const addMode =
    typeof raw.addMode === 'string' && VALID_ADD_MODES.has(raw.addMode as AddMode)
      ? (raw.addMode as AddMode)
      : undefined
  const addDraft = normalizeAddDraft(raw.addDraft)
  const editingBotId =
    raw.editingBotId === null
      ? null
      : typeof raw.editingBotId === 'string' && raw.editingBotId.trim()
        ? raw.editingBotId.trim().slice(0, 128)
        : undefined
  const editDraft = normalizeEditDraft(raw.editDraft)
  const routeDraft = normalizeRouteDraft(raw.routeDraft)
  const ownerNameDraft = typeof raw.ownerNameDraft === 'string' ? clampString(raw.ownerNameDraft, '', 128) : undefined
  const copyOwnerSource =
    typeof raw.copyOwnerSource === 'string' ? clampString(raw.copyOwnerSource, '', 128) : undefined
  const importJsonDraft =
    typeof raw.importJsonDraft === 'string' ? clampString(raw.importJsonDraft, '', MAX_IMPORT_DRAFT_LEN) : undefined
  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0
      ? Math.round(raw.updatedAt)
      : now

  return {
    ...(activeTab !== undefined ? { activeTab } : {}),
    ...(selectedBotId !== undefined ? { selectedBotId } : {}),
    ...(addMode !== undefined ? { addMode } : {}),
    ...(addDraft !== undefined ? { addDraft } : {}),
    ...(editingBotId !== undefined ? { editingBotId } : {}),
    ...(editDraft !== undefined ? { editDraft } : {}),
    ...(routeDraft !== undefined ? { routeDraft } : {}),
    ...(ownerNameDraft !== undefined ? { ownerNameDraft } : {}),
    ...(copyOwnerSource !== undefined ? { copyOwnerSource } : {}),
    ...(importJsonDraft !== undefined ? { importJsonDraft } : {}),
    updatedAt
  }
}

/**
 * Produces a disk-safe copy of a draft with ALL `appSecret` fields strictly stripped.
 * `appSecret` may ONLY reside in worker RAM, never in `storage:own`.
 */
export function stripDraftSecretsForStorage(draft: PanelDraftState): PanelDraftState {
  return {
    ...draft,
    ...(draft.addDraft ? { addDraft: { ...draft.addDraft, appSecret: '' } } : {}),
    ...(draft.editDraft ? { editDraft: { ...draft.editDraft, appSecret: '' } } : {})
  }
}

function hasAnyDraftFields(draft: PanelDraftState): boolean {
  return Boolean(
    draft.activeTab !== undefined ||
      draft.selectedBotId !== undefined ||
      draft.addMode !== undefined ||
      draft.addDraft !== undefined ||
      draft.editingBotId !== undefined ||
      draft.editDraft !== undefined ||
      draft.routeDraft !== undefined ||
      draft.ownerNameDraft ||
      draft.copyOwnerSource ||
      draft.importJsonDraft
  )
}

export class PanelDraftStore {
  private memoryDraft: PanelDraftState | null = null
  private writeChain: Promise<void> = Promise.resolve()
  private loaded = false
  private readonly now: () => number
  private readonly log: (msg: string) => void

  constructor(
    private readonly storage: KeyValueStorage,
    options: { now?: () => number; log?: (msg: string) => void } = {}
  ) {
    this.now = options.now ?? (() => Date.now())
    this.log = options.log ?? (() => undefined)
  }

  async load(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const raw = await this.storage.get(STORAGE_KEYS.panelDraft)
      if (!this.memoryDraft && raw !== null) {
        const normalized = normalizePanelDraft(raw, this.now())
        // Defensively strip any secret field even when loading from disk.
        this.memoryDraft = normalized ? stripDraftSecretsForStorage(normalized) : null
      }
    } catch (err) {
      this.log(`panel draft load skipped: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  get(): PanelDraftState | null {
    return this.memoryDraft ? structuredClone(this.memoryDraft) : null
  }

  async save(input: PanelDraftState): Promise<void> {
    const normalized = normalizePanelDraft(input, this.now())
    // Synchronous in-memory update prevents any race with rapid unmount -> remount.
    this.memoryDraft = normalized
    const snapshotToPersist = normalized ? stripDraftSecretsForStorage(normalized) : null
    await this.enqueuePersist(snapshotToPersist)
  }

  async clear(scope: DraftClearScope = 'all'): Promise<void> {
    if (scope === 'all' || !this.memoryDraft) {
      this.memoryDraft = null
      await this.enqueuePersist(null)
      return
    }

    const next: PanelDraftState = { ...structuredClone(this.memoryDraft), updatedAt: this.now() }
    if (scope === 'add') {
      delete next.addDraft
      delete next.addMode
    } else if (scope === 'edit') {
      delete next.editingBotId
      delete next.editDraft
    } else if (scope === 'import') {
      delete next.importJsonDraft
    } else if (scope === 'owner') {
      delete next.ownerNameDraft
      delete next.copyOwnerSource
    } else if (scope === 'route') {
      delete next.routeDraft
    }

    this.memoryDraft = hasAnyDraftFields(next) ? next : null
    const snapshotToPersist = this.memoryDraft ? stripDraftSecretsForStorage(this.memoryDraft) : null
    await this.enqueuePersist(snapshotToPersist)
  }

  private enqueuePersist(sanitized: PanelDraftState | null): Promise<void> {
    const run = async (): Promise<void> => {
      try {
        if (!sanitized) {
          await this.storage.delete(STORAGE_KEYS.panelDraft)
          return
        }
        // If oversized (e.g. massive pasted text), omit importJsonDraft from disk copy while keeping RAM intact.
        let payload = sanitized
        if (serializedBytes(payload) > STORAGE_VALUE_BYTES) {
          const trimmed = { ...payload }
          delete trimmed.importJsonDraft
          payload = trimmed
        }
        if (serializedBytes(payload) <= STORAGE_VALUE_BYTES) {
          await writeBoundedValue(this.storage, STORAGE_KEYS.panelDraft, payload)
        }
      } catch (err) {
        this.log(`panel draft persist skipped: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    const next = this.writeChain.then(run, run)
    this.writeChain = next
    return next
  }
}
