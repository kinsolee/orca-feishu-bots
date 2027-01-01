// Panel state atoms, iOS Push/Pop navigation stack, unified draft sync, and Worker RPC actions. Zero Node built-ins.
import { atom, files, plugin, read, set, shell, update, type PanelContext } from 'orca'
import { lookupKnownWebhookBot } from '../core/routes'
import { createSerialQueue, errText } from '../core/utils'
import '../protocol'
import {
  DEFAULT_SESSION_MODE,
  FEISHU_OPEN_DOMAIN,
  migratePanelTab,
  needsYouSettings,
  resolveNeedsYouMode,
  type ActivitySubView,
  type AddBotDraft,
  type AddMode,
  type AddRouteDraft,
  type BotProfileSnapshot,
  type BridgeSnapshot,
  type ConfigImportResult,
  type ConversationDetail,
  type DraftClearScope,
  type EditBotDraft,
  type HistoryMaintenanceResult,
  type HistoryPruneRetention,
  type LocalSessionContext,
  type PanelDraftState,
  type PanelRoute,
  type PanelTab,
  type RequestQueryResult,
  type RequestSceneFilter,
  type RequestStatusFilter,
  type RequestSummary,
  type StorageStats,
  type TimeRangePreset,
  type UsageReportResult,
  type UsageSceneFilter
} from '../types'

export type { ActivitySubView, AddBotDraft, AddMode, AddRouteDraft, EditBotDraft, PanelRoute, PanelTab }
export interface PanelNotice { tone: 'success' | 'danger' | 'warning'; text: string }
export interface RestoredDraftScopes { add: boolean; edit: boolean; import: boolean }
export interface PanelDrafts {
  addMode: AddMode
  add: AddBotDraft
  editingBotId: string | null
  edit: EditBotDraft
  route: AddRouteDraft
  ownerName: string
  copyOwnerSource: string
  importJson: string
  restored: RestoredDraftScopes
}

export interface RequestFilterState {
  botId: string
  targetBot: string
  scene: RequestSceneFilter
  status: RequestStatusFilter
  timeRange: TimeRangePreset
  keyword: string
}

export interface UsageFilterState {
  timeRange: TimeRangePreset
  botId: string
  scene: UsageSceneFilter
}

export type ConfirmHistoryAction = 'compact' | 'prune_7d' | 'prune_30d' | 'prune_all' | 'clear'

export const DEFAULT_REQUEST_FILTER: RequestFilterState = {
  botId: 'all',
  targetBot: 'all',
  scene: 'all',
  status: 'all',
  timeRange: 'all',
  keyword: ''
}

export const DEFAULT_USAGE_FILTER: UsageFilterState = {
  timeRange: '7d',
  botId: 'all',
  scene: 'all'
}

export const EMPTY_ADD_DRAFT: AddBotDraft = {
  name: '', appId: '', appSecret: '', domain: FEISHU_OPEN_DOMAIN,
  targetBot: '', targetBotCustom: false, webhookUrl: '', copyOwnerFromBotId: ''
}
export const EMPTY_EDIT_DRAFT: EditBotDraft = {
  ...EMPTY_ADD_DRAFT,
  clearWebhook: false, groupWebhookUrl: '', clearGroupWebhook: false, fastWebhookUrl: '', clearFastWebhook: false, botRoutes: '', clearBotRoutes: false, allowedChatIds: '',
  enableOutboundMessages: false, allowedFileRoots: [],
  enableActiveMessaging: false,
  enableAttachments: false, attachmentLookbackMinutes: 10,
  enableMemberAccess: false, groupAccess: {}, memberRejectionText: '',
  allowGroupPrefixWithoutMention: false, groupReplyMode: 'in-place', sessionMode: DEFAULT_SESSION_MODE, autoConnect: true
}
export const EMPTY_ROUTE_DRAFT: AddRouteDraft = { botId: '', routeName: '', routeNameCustom: false, webhookUrl: '' }
const EMPTY_RESTORED: RestoredDraftScopes = { add: false, edit: false, import: false }
const emptyDrafts = (): PanelDrafts => ({
  addMode: 'one-click', add: { ...EMPTY_ADD_DRAFT }, editingBotId: null, edit: { ...EMPTY_EDIT_DRAFT },
  route: { ...EMPTY_ROUTE_DRAFT }, ownerName: '', copyOwnerSource: '', importJson: '', restored: { ...EMPTY_RESTORED }
})

export const snapshotAtom = atom<BridgeSnapshot | null>(null)
export const selectedBotIdAtom = atom<string | null>('selectedBotId', null, { persist: 'plugin' })
export const activeTabAtom = atom<PanelTab>('activeTab', 'bots', { persist: 'plugin' })
export const routeAtom = atom<PanelRoute>('root')
export const activitySubViewAtom = atom<ActivitySubView>('feed')
export const draftsAtom = atom<PanelDrafts>(emptyDrafts())
export const exportedBackupJsonAtom = atom<string>('')
export const importResultAtom = atom<ConfigImportResult | null>(null)
export const importErrorAtom = atom<string | null>(null)
export const confirmDeleteBotIdAtom = atom<string | null>(null)
export const confirmHistoryActionAtom = atom<ConfirmHistoryAction | null>(null)
export const refreshingOrcaBotsAtom = atom<boolean>(false)
export const busyAtom = atom<boolean>(false)
export const noticeAtom = atom<PanelNotice | null>(null)

export const requestFilterAtom = atom<RequestFilterState>({ ...DEFAULT_REQUEST_FILTER })
export const requestQueryResultAtom = atom<RequestQueryResult | null>(null)
export const requestQueryLoadingAtom = atom<boolean>(false)

export const usageFilterAtom = atom<UsageFilterState>({ ...DEFAULT_USAGE_FILTER })
export const usageReportAtom = atom<UsageReportResult | null>(null)
export const usageLoadingAtom = atom<boolean>(false)
export const usageRefreshingAtom = atom<boolean>(false)
export const storageStatsAtom = atom<StorageStats | null>(null)

export const conversationRequestAtom = atom<RequestSummary | null>(null)
export const conversationDetailAtom = atom<ConversationDetail | null>(null)
export const localContextAtom = atom<LocalSessionContext | null>(null)
export const localContextLoadingAtom = atom<boolean>(false)

const PAGE_SIZE = 30

// Per-mount draft sync controller (reset on every panel setup/unmount).
let active = false, touched = false, scheduled = false, inFlight = false, dirty = false
let enqueueDraft = createSerialQueue()

export const isAddDraftEmpty = (d: AddBotDraft): boolean =>
  !d.name.trim() && !d.appId.trim() && !d.appSecret.trim() && d.domain === FEISHU_OPEN_DOMAIN &&
  !d.targetBot.trim() && !d.targetBotCustom && !d.webhookUrl.trim() && !d.copyOwnerFromBotId && resolveNeedsYouMode(d) === 'off'

export const isRouteDraftEmpty = (d: AddRouteDraft): boolean =>
  !d.botId || (!d.routeName.trim() && !d.routeNameCustom && !d.webhookUrl.trim())

export const formatImportSummary = (r: ConfigImportResult): string =>
  `导入完成：新增 ${r.added} 个，更新 ${r.updated} 个${
    r.needsAppSecret > 0 ? `；其中 ${r.needsAppSecret} 个待补填 App Secret 后连接` : '；已有机器人均保留本地 App Secret'
  }。`

export function formatBytesCompact(bytes: number): string {
  const b = Math.max(0, Math.round(Number.isFinite(bytes) ? bytes : 0))
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`
  if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`
  return `${b} B`
}

const buildEditDraftFromBot = (bot: BotProfileSnapshot): EditBotDraft => ({
  ...EMPTY_EDIT_DRAFT,
  name: bot.name, appId: bot.appId, domain: bot.domain, targetBot: bot.targetBot,
  allowedChatIds: bot.allowedChatIds.join('\n'),
  enableMemberAccess: bot.enableMemberAccess === true,
  groupAccess: structuredClone(bot.groupAccess ?? {}), memberRejectionText: bot.memberRejectionText ?? '',
  enableOutboundMessages: bot.enableOutboundMessages === true, allowedFileRoots: [...(bot.allowedFileRoots ?? [])],
  enableActiveMessaging: bot.enableActiveMessaging === true,
  ...needsYouSettings(resolveNeedsYouMode(bot)),
  enableAttachments: bot.enableAttachments === true, attachmentLookbackMinutes: bot.attachmentLookbackMinutes ?? 10,
  allowGroupPrefixWithoutMention: bot.allowGroupPrefixWithoutMention,
  groupReplyMode: bot.groupReplyMode,
  sessionMode: bot.sessionMode ?? DEFAULT_SESSION_MODE,
  autoConnect: bot.autoConnect
})

function buildDraftPayload(): PanelDraftState {
  const d = read(draftsAtom)
  return {
    activeTab: migratePanelTab(read(activeTabAtom)) ?? 'bots',
    selectedBotId: read(selectedBotIdAtom),
    addMode: d.addMode,
    ...(!isAddDraftEmpty(d.add) ? { addDraft: d.add } : {}),
    ...(d.editingBotId ? { editingBotId: d.editingBotId, editDraft: d.edit } : {}),
    ...(!isRouteDraftEmpty(d.route) ? { routeDraft: d.route } : {}),
    ...(d.ownerName ? { ownerNameDraft: d.ownerName } : {}),
    ...(d.copyOwnerSource ? { copyOwnerSource: d.copyOwnerSource } : {}),
    ...(d.importJson ? { importJsonDraft: d.importJson } : {}),
    updatedAt: Date.now()
  }
}

const runDraftRpc = (fn: () => Promise<unknown>): Promise<void> =>
  enqueueDraft(() => fn().then(() => undefined, () => undefined))

function flushDraftSync(): void {
  if (!active || inFlight) return
  dirty = false
  inFlight = true
  void runDraftRpc(() => (active ? plugin.request('draft.save', buildDraftPayload()) : Promise.resolve())).finally(() => {
    inFlight = false
    if (active && dirty) flushDraftSync()
  })
}

function scheduleDraftSync(): void {
  touched = true
  if (!active) return
  if (inFlight) { dirty = true; return }
  if (scheduled) return
  scheduled = true
  queueMicrotask(() => { scheduled = false; flushDraftSync() })
}

function patchDrafts(updater: Partial<PanelDrafts> | ((prev: PanelDrafts) => PanelDrafts), sync = true): void {
  update(draftsAtom, (prev) => (typeof updater === 'function' ? updater(prev) : { ...prev, ...updater }))
  if (sync) scheduleDraftSync()
}

async function clearDraftScope(scope: DraftClearScope): Promise<void> {
  touched = true
  if (scope === 'all') {
    dirty = false
    patchDrafts({ restored: { ...EMPTY_RESTORED } }, false)
  } else if (scope === 'add' || scope === 'edit' || scope === 'import') {
    patchDrafts((d) => ({ ...d, restored: { ...d.restored, [scope]: false } }), false)
  }
  if (active) await runDraftRpc(() => (active ? plugin.request('draft.clear', { scope }) : Promise.resolve()))
}

function hydrateDraft(draft: PanelDraftState, snap: BridgeSnapshot): void {
  const hasAdd = Boolean(draft.addDraft && !isAddDraftEmpty(draft.addDraft))
  const hasEdit = Boolean(draft.editingBotId && draft.editDraft && snap.bots.some((b) => b.id === draft.editingBotId))
  const hasImport = Boolean(draft.importJsonDraft?.trim())
  const hasRoute = Boolean(draft.routeDraft && snap.bots.some((b) => b.id === draft.routeDraft!.botId))
  const migratedTab = migratePanelTab(draft.activeTab)
  if (migratedTab) set(activeTabAtom, migratedTab)
  if (draft.selectedBotId !== undefined) set(selectedBotIdAtom, draft.selectedBotId)
  if (hasEdit && draft.editingBotId) {
    set(selectedBotIdAtom, draft.editingBotId)
    set(routeAtom, 'edit')
  } else if (hasAdd) {
    set(routeAtom, 'add')
  } else if (hasImport) {
    set(routeAtom, 'tools')
  } else if (hasRoute && draft.routeDraft) {
    set(selectedBotIdAtom, draft.routeDraft.botId)
    set(routeAtom, 'detail')
  }
  patchDrafts(
    (p) => ({
      ...p,
      addMode: draft.addMode ?? p.addMode,
      add: draft.addDraft ? { ...EMPTY_ADD_DRAFT, ...draft.addDraft } : p.add,
      editingBotId: hasEdit ? draft.editingBotId! : p.editingBotId,
      edit: hasEdit && draft.editDraft ? { ...EMPTY_EDIT_DRAFT, ...draft.editDraft } : p.edit,
      route: draft.routeDraft && snap.bots.some((b) => b.id === draft.routeDraft!.botId) ? { ...EMPTY_ROUTE_DRAFT, ...draft.routeDraft } : p.route,
      ownerName: draft.ownerNameDraft ?? p.ownerName,
      copyOwnerSource: draft.copyOwnerSource ?? p.copyOwnerSource,
      importJson: draft.importJsonDraft ?? p.importJson,
      restored: { add: hasAdd, edit: hasEdit, import: hasImport }
    }),
    false
  )
}

function fallbackFilterSnapshotRequests(snap: BridgeSnapshot, filter: RequestFilterState): RequestQueryResult {
  const kw = filter.keyword.trim().toLowerCase()
  const now = Date.now()
  let cutoff = 0
  if (filter.timeRange === 'today') {
    const d = new Date(now)
    d.setHours(0, 0, 0, 0)
    cutoff = d.getTime()
  } else if (filter.timeRange === '7d') {
    cutoff = now - 7 * 86_400_000
  } else if (filter.timeRange === '30d') {
    cutoff = now - 30 * 86_400_000
  }

  const matched = snap.recentRequests.filter((r) => {
    if (filter.botId !== 'all' && r.botId !== filter.botId) return false
    if (filter.targetBot !== 'all' && r.targetBot.toLowerCase() !== filter.targetBot.toLowerCase()) return false
    if (cutoff > 0 && r.createdAt < cutoff) return false
    const isNotify = r.kind === 'notify'
    if (filter.scene !== 'all') {
      if (filter.scene === 'notify' && !isNotify) return false
      if (filter.scene === 'p2p' && (isNotify || r.chatType !== 'p2p')) return false
      if (filter.scene === 'group' && (isNotify || r.chatType !== 'group' || Boolean(r.repliedToOwnerDm))) return false
      if (filter.scene === 'group-owner-dm' && (isNotify || r.chatType !== 'group' || !r.repliedToOwnerDm)) return false
    }
    if (filter.status !== 'all') {
      if (filter.status === 'notify' && !isNotify) return false
      if (filter.status === 'in_flight' && (isNotify || (r.status !== 'received' && r.status !== 'dispatched'))) return false
      if (filter.status === 'completed' && (isNotify || r.outcome !== 'completed')) return false
      if (filter.status === 'failed' && (isNotify || (r.outcome !== 'failed' && r.status !== 'failed'))) return false
      if (filter.status === 'timeout' && (isNotify || (r.outcome !== 'timeout' && r.status !== 'timeout'))) return false
      if (
        filter.status === 'failed_or_timeout' &&
        (isNotify || (r.outcome !== 'failed' && r.outcome !== 'timeout' && r.status !== 'failed' && r.status !== 'timeout'))
      ) {
        return false
      }
    }
    if (kw) {
      const hay = `${r.promptSummary} ${r.answerPreview ?? ''} ${r.errorMessage ?? ''} ${r.chatId} ${r.senderName} ${r.botName} ${r.targetBot} ${r.rootRequestId ?? ''} ${(r.relayChain ?? []).join(' ')} ${r.relayToBotName ?? ''} ${r.relayError ?? ''}`.toLowerCase()
      if (!hay.includes(kw)) return false
    }
    return true
  })

  let totalTokens = 0, primaryTokens = 0, downstreamTokens = 0, costUsd = 0, hasUnpricedModels = false, unattributedCount = 0
  for (const r of matched) {
    if (!r.usage) continue
    totalTokens += r.usage.total.total
    primaryTokens += r.usage.primary.total
    downstreamTokens += r.usage.downstream.total
    if (typeof r.usage.costUsd === 'number') costUsd += r.usage.costUsd
    if (r.usage.hasUnpricedModels || (r.usage.costUsd === null && r.usage.total.total > 0)) hasUnpricedModels = true
    if (r.usage.unattributedCount) unattributedCount += r.usage.unattributedCount
  }

  return {
    items: matched,
    total: matched.length,
    hasMore: false,
    summary: { count: matched.length, totalTokens, primaryTokens, downstreamTokens, costUsd, hasUnpricedModels, unattributedCount }
  }
}

export function applySnapshot(snap: BridgeSnapshot): void {
  set(snapshotAtom, snap)
  const cur = read(selectedBotIdAtom)
  if (snap.bots.length === 0) {
    if (cur !== null) set(selectedBotIdAtom, null)
    const curRoute = read(routeAtom)
    if (curRoute === 'detail' || curRoute === 'edit') set(routeAtom, 'root')
  } else if (!cur || !snap.bots.some((b) => b.id === cur)) {
    set(selectedBotIdAtom, snap.bots[0].id)
    const curRoute = read(routeAtom)
    if (curRoute === 'detail' || curRoute === 'edit') set(routeAtom, 'root')
  }
  const d = read(draftsAtom)
  const clearEdit = Boolean(d.editingBotId && !snap.bots.some((b) => b.id === d.editingBotId))
  const clearRoute = Boolean(d.route.botId && !snap.bots.some((b) => b.id === d.route.botId))
  if (clearEdit || clearRoute) {
    patchDrafts(
      (p) => ({
        ...p,
        ...(clearEdit ? { editingBotId: null, restored: { ...p.restored, edit: false } } : {}),
        ...(clearRoute ? { route: { ...EMPTY_ROUTE_DRAFT } } : {})
      }),
      false
    )
  }
}

export function setupPanelState(ctx: PanelContext): void {
  active = true; touched = false; scheduled = false; inFlight = false; dirty = false
  enqueueDraft = createSerialQueue()
  set(routeAtom, 'root')
  set(activitySubViewAtom, 'feed')
  set(confirmDeleteBotIdAtom, null)
  set(confirmHistoryActionAtom, null)
  set(requestQueryResultAtom, null)
  set(usageReportAtom, null)
  set(storageStatsAtom, null)

  // Migrate any legacy persisted activeTab value (`requests` -> `activity`, `add`/`backup` -> `bots`).
  const migrated = migratePanelTab(read(activeTabAtom)) ?? 'bots'
  if (migrated !== read(activeTabAtom)) set(activeTabAtom, migrated)

  ctx.subscriptions.push(
    plugin.on('bridge.snapshot', (snap) => {
      applySnapshot(snap)
      if (active && read(activeTabAtom) === 'activity' && read(routeAtom) === 'root') {
        if (read(activitySubViewAtom) === 'feed') void queryRequestsPage({ append: false })
        else void loadUsageReport()
      }
    }),
    {
      dispose: () => {
        const payload = scheduled || dirty || inFlight ? buildDraftPayload() : null
        active = false; scheduled = false; dirty = false
        if (payload) {
          const p = plugin.request('draft.save', payload).then(() => undefined, () => undefined)
          void enqueueDraft(() => p)
        }
      }
    }
  )

  void Promise.all([plugin.request('bridge.getSnapshot'), plugin.request('draft.get').catch(() => null)])
    .then(([snap, draft]) => {
      if (!active) return
      if (draft && !touched) hydrateDraft(draft, snap)
      applySnapshot(snap)
      if (read(activeTabAtom) === 'activity' && read(routeAtom) === 'root') {
        void queryRequestsPage({ append: false })
      } else if (read(routeAtom) === 'tools') {
        void loadStorageStats()
      }
    })
    .catch((err) => set(noticeAtom, { tone: 'danger', text: errText(err) }))
}

export const refreshSnapshot = async (): Promise<void> => {
  try { applySnapshot(await plugin.request('bridge.getSnapshot')) }
  catch (err) { set(noticeAtom, { tone: 'danger', text: errText(err) }) }
}

export async function refreshOrcaBots(): Promise<void> {
  if (read(refreshingOrcaBotsAtom)) return
  set(refreshingOrcaBotsAtom, true)
  try { applySnapshot(await plugin.request('orcaBots.refresh')) }
  catch (err) { set(noticeAtom, { tone: 'danger', text: errText(err) }) }
  finally { set(refreshingOrcaBotsAtom, false) }
}

async function rpcAction<T>(
  call: () => Promise<T>,
  opts?: { success?: string; applySnap?: (res: T) => BridgeSnapshot; after?: (res: T) => Promise<void> | void }
): Promise<T | undefined> {
  set(busyAtom, true)
  set(noticeAtom, null)
  try {
    const res = await call()
    if (opts?.applySnap) applySnapshot(opts.applySnap(res))
    await opts?.after?.(res)
    if (opts?.success) set(noticeAtom, { tone: 'success', text: opts.success })
    return res
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: errText(err) })
    return undefined
  } finally {
    set(busyAtom, false)
  }
}

const snapRpc = (call: () => Promise<BridgeSnapshot>, success?: string, after?: (s: BridgeSnapshot) => Promise<void> | void) =>
  rpcAction(call, { success, applySnap: (s) => s, after })

const reuseArgs = (typedUrl: string, targetBot: string, allowReuse = true) => {
  if (typedUrl) return { webhookUrl: typedUrl }
  const known = allowReuse && targetBot ? lookupKnownWebhookBot(read(snapshotAtom)?.knownWebhookBots, targetBot) : undefined
  return known ? { reuseWebhookFromBot: known.botName } : {}
}

// --- Navigation & Push/Pop Stack Helpers ---

export function setActiveTab(tab: PanelTab): void {
  set(activeTabAtom, tab)
  set(routeAtom, 'root')
  set(confirmDeleteBotIdAtom, null)
  set(confirmHistoryActionAtom, null)
  scheduleDraftSync()
  if (tab === 'activity') {
    if (read(activitySubViewAtom) === 'feed') void queryRequestsPage({ append: false })
    else void loadUsageReport()
  }
}

export function setActivitySubView(view: ActivitySubView): void {
  set(activitySubViewAtom, view)
  if (view === 'feed') void queryRequestsPage({ append: false })
  else void loadUsageReport()
}

export function goBackToRoot(): void {
  set(routeAtom, 'root')
  set(confirmDeleteBotIdAtom, null)
  set(confirmHistoryActionAtom, null)
  set(noticeAtom, null)
  scheduleDraftSync()
}

export async function openConversation(req: RequestSummary): Promise<void> {
  set(conversationRequestAtom, req)
  set(conversationDetailAtom, null)
  set(localContextAtom, null)
  set(noticeAtom, null)
  set(routeAtom, 'conversation')
  if (read(snapshotAtom)?.settings.enableUsageAttribution !== false && req.kind !== 'notify') {
    void loadLocalContext()
  }
  try {
    const detail = await plugin.request('conversation.get', { requestId: req.requestId })
    if (read(conversationRequestAtom)?.requestId === req.requestId) set(conversationDetailAtom, detail)
  } catch {
    // Older worker or evicted record: fall back to what the snapshot already holds.
    const items = (read(snapshotAtom)?.recentRequests ?? [])
      .filter((r) => r.conversationKey === req.conversationKey)
      .sort((a, b) => a.createdAt - b.createdAt)
    if (read(conversationRequestAtom)?.requestId === req.requestId) {
      set(conversationDetailAtom, { conversationKey: req.conversationKey, items: items.length ? items : [req], relayHops: [] })
    }
  }
}

export async function loadLocalContext(): Promise<void> {
  const req = read(conversationRequestAtom)
  if (!req || read(localContextLoadingAtom)) return
  set(localContextLoadingAtom, true)
  try {
    const ctx = await plugin.request('conversation.localContext', { requestId: req.requestId })
    if (read(conversationRequestAtom)?.requestId === req.requestId) set(localContextAtom, ctx)
  } catch (err) {
    if (read(conversationRequestAtom)?.requestId === req.requestId) {
      set(localContextAtom, { source: 'none', messages: [], reason: errText(err) })
    }
  } finally {
    set(localContextLoadingAtom, false)
  }
}

export async function openBotWorkspace(targetBot: string): Promise<void> {
  try {
    const res = await plugin.request('bot.openWorkspace', { targetBot })
    if (!res.opened) set(noticeAtom, { tone: 'warning', text: res.reason ?? '无法打开 Bot 工作区' })
  } catch (err) {
    set(noticeAtom, { tone: 'warning', text: `无法打开 Bot 工作区：${errText(err)}` })
  }
}

export function openToolsView(): void {
  set(routeAtom, 'tools')
  set(confirmDeleteBotIdAtom, null)
  set(confirmHistoryActionAtom, null)
  set(noticeAtom, null)
  void loadStorageStats()
}

export const setAddMode = (addMode: AddMode): void => patchDrafts({ addMode })

export function openAddView(addMode?: AddMode): void {
  if (addMode) patchDrafts({ addMode })
  set(routeAtom, 'add')
  set(confirmDeleteBotIdAtom, null)
  set(noticeAtom, null)
}

export const updateAddDraft = (fn: (p: AddBotDraft) => AddBotDraft): void => patchDrafts((d) => ({ ...d, add: fn(d.add) }))
export const resetAddDraft = (): void => { patchDrafts({ add: { ...EMPTY_ADD_DRAFT } }, false); void clearDraftScope('add') }

export const cancelAddFlow = (): void => {
  patchDrafts({ add: { ...EMPTY_ADD_DRAFT } }, false)
  set(routeAtom, 'root')
  void clearDraftScope('add').then(() => scheduleDraftSync())
}

export const updateEditDraft = (fn: (p: EditBotDraft) => EditBotDraft): void => patchDrafts((d) => ({ ...d, edit: fn(d.edit) }))
export const resetEditDraft = (bot: BotProfileSnapshot): void =>
  patchDrafts((d) => ({ ...d, edit: buildEditDraftFromBot(bot), restored: { ...d.restored, edit: false } }))
export const updateRouteDraft = (botId: string, fn: (p: AddRouteDraft) => AddRouteDraft): void =>
  patchDrafts((d) => ({ ...d, route: { ...fn(d.route.botId === botId ? d.route : { ...EMPTY_ROUTE_DRAFT, botId }), botId } }))
export const updateOwnerNameDraft = (ownerName: string): void => patchDrafts({ ownerName })
export const setCopyOwnerSource = (copyOwnerSource: string): void => patchDrafts({ copyOwnerSource })
export const updateImportJsonDraft = (importJson: string): void => {
  set(importErrorAtom, null); set(importResultAtom, null); patchDrafts({ importJson })
}
export const clearImportDraft = (): void => {
  set(importErrorAtom, null); set(importResultAtom, null)
  patchDrafts({ importJson: '' }, false); void clearDraftScope('import')
}
export const clearExportedBackup = (): void => set(exportedBackupJsonAtom, '')

export function selectBot(botId: string, opts?: { openDetail?: boolean }): void {
  const botChanged = botId !== read(selectedBotIdAtom)
  const wasEditing = Boolean(read(draftsAtom).editingBotId)
  set(selectedBotIdAtom, botId)
  set(confirmDeleteBotIdAtom, null)
  set(noticeAtom, null)
  if (opts?.openDetail !== false) {
    set(activeTabAtom, 'bots')
    set(routeAtom, 'detail')
  }
  patchDrafts((d) => ({
    ...d, editingBotId: null,
    ...(wasEditing ? { edit: { ...EMPTY_EDIT_DRAFT } } : {}),
    ...(botChanged ? { ownerName: '', copyOwnerSource: '', route: { ...EMPTY_ROUTE_DRAFT } } : {})
  }), false)
  const clears: Promise<void>[] = []
  if (wasEditing) clears.push(clearDraftScope('edit'))
  if (botChanged) clears.push(clearDraftScope('owner'), clearDraftScope('route'))
  if (clears.length > 0) void Promise.all(clears).then(() => scheduleDraftSync())
  else scheduleDraftSync()
}

export const openBotDetail = (botId: string): void => selectBot(botId, { openDetail: true })

export function enterEditMode(bot: BotProfileSnapshot): void {
  set(selectedBotIdAtom, bot.id)
  set(confirmDeleteBotIdAtom, null)
  set(noticeAtom, null)
  set(routeAtom, 'edit')
  patchDrafts((d) => ({ ...d, editingBotId: bot.id, edit: buildEditDraftFromBot(bot), restored: { ...d.restored, edit: false } }))
}

export function cancelEditMode(): void {
  set(noticeAtom, null)
  patchDrafts({ editingBotId: null, edit: { ...EMPTY_EDIT_DRAFT } }, false)
  void clearDraftScope('edit')
  const hasSelected = Boolean(read(selectedBotIdAtom) && read(snapshotAtom)?.bots.some((b) => b.id === read(selectedBotIdAtom)))
  set(routeAtom, hasSelected ? 'detail' : 'root')
}

// --- Activity Feed Query, Usage Report & Storage Maintenance Actions ---

let requestQuerySeq = 0

export async function queryRequestsPage(opts: { append?: boolean } = {}): Promise<void> {
  const seq = ++requestQuerySeq
  const filter = read(requestFilterAtom)
  const prev = read(requestQueryResultAtom)
  const offset = opts.append && prev ? prev.items.length : 0
  set(requestQueryLoadingAtom, true)
  try {
    const res = await plugin.request('requests.query', {
      botId: filter.botId,
      targetBot: filter.targetBot,
      scene: filter.scene,
      status: filter.status,
      timeRange: filter.timeRange,
      keyword: filter.keyword,
      offset,
      limit: PAGE_SIZE
    })
    if (seq !== requestQuerySeq) return
    if (opts.append && prev) {
      set(requestQueryResultAtom, {
        ...res,
        items: [...prev.items, ...res.items]
      })
    } else {
      set(requestQueryResultAtom, res)
    }
  } catch {
    if (seq !== requestQuerySeq) return
    const snap = read(snapshotAtom)
    if (snap) set(requestQueryResultAtom, fallbackFilterSnapshotRequests(snap, filter))
  } finally {
    if (seq === requestQuerySeq) set(requestQueryLoadingAtom, false)
  }
}

export function updateRequestFilter(patch: Partial<RequestFilterState>): void {
  update(requestFilterAtom, (prev) => ({ ...prev, ...patch }))
  void queryRequestsPage({ append: false })
}

export function resetRequestFilter(): void {
  set(requestFilterAtom, { ...DEFAULT_REQUEST_FILTER })
  void queryRequestsPage({ append: false })
}

export async function loadUsageReport(): Promise<void> {
  const filter = read(usageFilterAtom)
  set(usageLoadingAtom, true)
  try {
    const report = await plugin.request('usage.report', {
      timeRange: filter.timeRange,
      botId: filter.botId,
      scene: filter.scene
    })
    set(usageReportAtom, report)
    set(storageStatsAtom, report.storage)
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: errText(err) })
  } finally {
    set(usageLoadingAtom, false)
  }
}

export function updateUsageFilter(patch: Partial<UsageFilterState>): void {
  update(usageFilterAtom, (prev) => ({ ...prev, ...patch }))
  void loadUsageReport()
}

export async function refreshUsageAttribution(): Promise<void> {
  if (read(usageRefreshingAtom)) return
  if (read(snapshotAtom)?.settings.enableUsageAttribution === false) {
    set(noticeAtom, { tone: 'warning', text: '本地用量归因已关闭，可在「数据与连接工具」或插件设置中重新开启' })
    return
  }
  set(usageRefreshingAtom, true)
  set(noticeAtom, null)
  try {
    const res = await plugin.request('usage.refresh', { windowHours: 24 })
    applySnapshot(res.snapshot)
    set(storageStatsAtom, res.report.storage)
    // Reload active view with current filters
    if (read(activeTabAtom) === 'activity') {
      if (read(activitySubViewAtom) === 'usage') await loadUsageReport()
      else await queryRequestsPage({ append: false })
    }
    set(
      noticeAtom,
      res.disabled
        ? { tone: 'warning', text: '本地用量归因已关闭，未扫描本地库与日志' }
        : {
            tone: 'success',
            text: res.updated > 0 ? `已刷新补算：更新 ${res.updated}/${res.scanned} 条近 24h 请求用量` : `已检查近 24h 共 ${res.scanned} 条请求，当前用量均为最新`
          }
    )
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: errText(err) })
  } finally {
    set(usageRefreshingAtom, false)
  }
}

export const setUsageAttributionEnabled = (enabled: boolean) =>
  snapRpc(
    () => plugin.request('settings.setUsageAttribution', { enabled }),
    enabled ? '已开启本地 Token 用量归因' : '已关闭本地 Token 用量归因（不再扫描本地库与日志）'
  )

export const changeRelay = (input: import('../types').RelayChange) =>
  snapRpc(() => plugin.request('settings.changeRelay', input), 'retry' in input ? '已核对处理，请查看交接状态' : 'topicSessions' in input ? '已更新话题会话设置' : '已更新交接设置')

export const setGroupRelaySettings = (input: { enabled?: boolean; maxRounds?: number }) => {
  const success =
    typeof input.enabled === 'boolean'
      ? input.enabled
        ? '已开启群聊多机器人接力'
        : '已关闭群聊多机器人接力'
      : typeof input.maxRounds === 'number'
        ? `群聊接力最大轮次已设为 ${input.maxRounds} 轮`
        : '已更新群聊接力设置'
  return snapRpc(() => plugin.request('settings.setGroupRelay', input), success)
}

export async function loadStorageStats(): Promise<void> {
  try {
    const stats = await plugin.request('history.stats')
    set(storageStatsAtom, stats)
  } catch {
    // Ignore when worker mock doesn't provide history.stats
  }
}

function formatMaintenanceNotice(label: string, res: HistoryMaintenanceResult, extra?: string): string {
  const countPart = res.beforeCount !== res.afterCount ? `明细 ${res.beforeCount} → ${res.afterCount} 条` : `处理 ${res.affectedCount} 条明细`
  const freedPart = `释放 ${formatBytesCompact(res.freedBytes)}`
  return `${label}完成：${countPart}，${freedPart}${extra ? `（${extra}）` : ''}`
}

export async function runCompactHistory(): Promise<void> {
  await rpcAction(
    () => plugin.request('history.compact'),
    {
      applySnap: (r) => r.snapshot,
      after: async (r) => {
        set(confirmHistoryActionAtom, null)
        set(storageStatsAtom, r.storage)
        set(noticeAtom, { tone: 'success', text: formatMaintenanceNotice('压缩历史明细', r, '保留筛选维度与累计用量') })
      }
    }
  )
}

export async function runPruneHistory(retention: HistoryPruneRetention): Promise<void> {
  const label = retention === '7d' ? '清理 7 天前明细' : retention === '30d' ? '清理 30 天前明细' : '清理已结束明细'
  await rpcAction(
    () => plugin.request('history.prune', { retention }),
    {
      applySnap: (r) => r.snapshot,
      after: async (r) => {
        set(confirmHistoryActionAtom, null)
        set(storageStatsAtom, r.storage)
        set(requestQueryResultAtom, null)
        set(noticeAtom, { tone: 'success', text: formatMaintenanceNotice(label, r, '按天统计账本已保留') })
      }
    }
  )
}

export async function runClearHistory(): Promise<void> {
  await rpcAction(
    () => plugin.request('history.clear'),
    {
      applySnap: (r) => r.snapshot,
      after: async (r) => {
        set(confirmHistoryActionAtom, null)
        set(storageStatsAtom, r.storage)
        set(requestQueryResultAtom, null)
        set(usageReportAtom, null)
        set(noticeAtom, { tone: 'success', text: formatMaintenanceNotice('清空历史与统计', r, '机器人配置与 Owner 认主不受影响') })
      }
    }
  )
}

export async function runClearMemberRejections(): Promise<void> {
  await snapRpc(() => plugin.request('memberRejections.clear'), '已清空全部被拒记录')
}

// --- Bot CRUD, Owner, Registration & Backup Actions ---

export async function submitUpdateBot(botId: string): Promise<void> {
  const d = read(draftsAtom).edit
  const existing = read(snapshotAtom)?.bots.find((b) => b.id === botId)
  const targetBot = d.targetBot.trim()
  const targetChanged = Boolean(existing && targetBot && targetBot.toLowerCase() !== existing.targetBot.trim().toLowerCase())
  const webhookField = d.clearWebhook
    ? { webhookUrl: '' }
    : reuseArgs(d.webhookUrl.trim(), targetBot, targetChanged || !Boolean(existing?.webhookUrlPreview))

  await snapRpc(
    () =>
      plugin.request('bot.update', {
        botId, name: d.name.trim(), appId: d.appId.trim(),
        ...(d.appSecret.trim() ? { appSecret: d.appSecret.trim() } : {}),
        domain: d.domain, targetBot, ...webhookField,
        ...(d.clearGroupWebhook ? { groupWebhookUrl: '' } : d.groupWebhookUrl?.trim() ? { groupWebhookUrl: d.groupWebhookUrl.trim() } : {}),
        ...(d.clearFastWebhook ? { fastWebhookUrl: '' } : d.fastWebhookUrl?.trim() ? { fastWebhookUrl: d.fastWebhookUrl.trim() } : {}),
        ...(d.clearBotRoutes ? { botRoutes: '' } : d.botRoutes.trim() ? { botRoutes: d.botRoutes.trim() } : {}),
        allowedChatIds: d.allowedChatIds, allowGroupPrefixWithoutMention: d.allowGroupPrefixWithoutMention,
        enableOutboundMessages: d.enableOutboundMessages === true, allowedFileRoots: d.allowedFileRoots ?? [],
        enableActiveMessaging: d.enableActiveMessaging === true,
        ...needsYouSettings(resolveNeedsYouMode(d)),
        enableAttachments: d.enableAttachments === true, attachmentLookbackMinutes: d.attachmentLookbackMinutes ?? 10,
        enableMemberAccess: d.enableMemberAccess === true, groupAccess: d.groupAccess ?? {}, memberRejectionText: d.memberRejectionText ?? '',
        groupReplyMode: d.groupReplyMode, sessionMode: d.sessionMode ?? DEFAULT_SESSION_MODE, autoConnect: d.autoConnect
      }),
    undefined,
    async (snap) => {
      const saved = snap.bots.find(b => b.id === botId)
      const warnings: string[] = []
      if (d.enableActiveMessaging && !saved?.enableActiveMessaging) {
        warnings.push('变更应用、区域、主 Bot、Webhook 或重填 App Secret 会关闭主动收发。请核对绑定后重新开启并更新任务引用。')
      }
      if (saved && resolveNeedsYouMode(d) !== 'off' && resolveNeedsYouMode(saved) === 'off') {
        warnings.push('Needs you 决定卡片已关闭。请核对主 Bot 绑定和自动连接后重新开启。')
      }
      set(noticeAtom, warnings.length
        ? { tone: 'warning', text: '已保存配置。' + warnings.join('') }
        : { tone: 'success', text: '已保存配置' })
      patchDrafts({ editingBotId: null, edit: { ...EMPTY_EDIT_DRAFT } }, false)
      await clearDraftScope('edit')
      set(routeAtom, 'detail')
    }
  )
}

export async function submitCreateBot(): Promise<void> {
  const d = read(draftsAtom).add
  const explicitTarget = d.targetBot.trim()
  await snapRpc(
    () =>
      plugin.request('bot.create', {
        name: d.name.trim() || explicitTarget, appId: d.appId.trim(), appSecret: d.appSecret.trim(),
        domain: d.domain, targetBot: explicitTarget || d.name.trim() || 'MyBot',
        ...reuseArgs(d.webhookUrl.trim(), explicitTarget),
        ...needsYouSettings(resolveNeedsYouMode(d)),
        ...(d.copyOwnerFromBotId ? { copyOwnerFromBotId: d.copyOwnerFromBotId } : {})
      }),
    '已创建机器人',
    async (snap) => {
      const created = snap.bots[snap.bots.length - 1]
      if (created) set(selectedBotIdAtom, created.id)
      patchDrafts({ add: { ...EMPTY_ADD_DRAFT } }, false)
      set(activeTabAtom, 'bots')
      set(routeAtom, created ? 'detail' : 'root')
      await clearDraftScope('add')
      scheduleDraftSync()
    }
  )
}

export async function submitAddSecondaryRoute(botId: string): Promise<void> {
  const d = read(draftsAtom).route
  if (d.botId !== botId) return
  const routeName = d.routeName.trim()
  await snapRpc(
    () => plugin.request('bot.addRoute', { botId, routeName, ...reuseArgs(d.webhookUrl.trim(), routeName) }),
    `已添加次要路由 /${routeName}`,
    async () => { patchDrafts({ route: { ...EMPTY_ROUTE_DRAFT } }, false); await clearDraftScope('route') }
  )
}

export const removeSecondaryRoute = (botId: string, routeName: string) =>
  snapRpc(() => plugin.request('bot.removeRoute', { botId, routeName }), `已删除次要路由 /${routeName}`)
export const deleteBot = (botId: string) =>
  snapRpc(() => plugin.request('bot.delete', { botId }), '已删除机器人', async () => {
    set(confirmDeleteBotIdAtom, null)
    set(routeAtom, 'root')
    patchDrafts({ editingBotId: null, edit: { ...EMPTY_EDIT_DRAFT } }, false)
    await clearDraftScope('edit')
  })
export const reconnectBot = (botId?: string) => snapRpc(() => plugin.request('bot.reconnect', botId ? { botId } : {}), botId ? undefined : '已触发重连全部机器人')
export const disconnectBot = (botId: string) => snapRpc(() => plugin.request('bot.disconnect', { botId }))
export const refreshBotInfo = (botId: string) => snapRpc(() => plugin.request('bot.refreshInfo', { botId }), '已刷新 Bot Open ID')
export const generatePairingCode = (botId: string) => rpcAction(() => plugin.request('owner.generateCode', { botId }), { applySnap: (r) => r.snapshot })
export const revokeOwner = (botId: string) => snapRpc(() => plugin.request('owner.revoke', { botId }), '已撤销 Owner 认主')
export const copyOwnerFrom = async (fromBotId: string, toBotId: string): Promise<void> => {
  if (!fromBotId) return
  await snapRpc(() => plugin.request('owner.copyFrom', { fromBotId, toBotId }), '已配置同租户 Owner 复用，首次私聊后生效', async () => {
    patchDrafts({ copyOwnerSource: '' }, false); await clearDraftScope('owner')
  })
}
export const saveOwnerName = (botId: string) =>
  snapRpc(() => plugin.request('owner.updateName', { botId, ownerName: read(draftsAtom).ownerName }), '已更新 Owner 称呼', async () => {
    patchDrafts({ ownerName: '' }, false); await clearDraftScope('owner')
  })

export async function startOneClickRegistration(targetBotId?: string): Promise<void> {
  const d = read(draftsAtom).add
  const targetBot = d.targetBot.trim()
  await rpcAction(
    () =>
      plugin.request('registration.start', {
        ...(targetBotId ? { botId: targetBotId } : needsYouSettings(resolveNeedsYouMode(d))),
        ...(d.name.trim() ? { name: d.name.trim() } : {}),
        ...(targetBot ? { targetBot } : {}),
        ...reuseArgs(d.webhookUrl.trim(), targetBot),
        ...(d.copyOwnerFromBotId ? { copyOwnerFromBotId: d.copyOwnerFromBotId } : {})
      }),
    { after: refreshSnapshot }
  )
}

export const cancelOneClickRegistration = () =>
  rpcAction(() => plugin.request('registration.cancel'), {
    after: async () => { patchDrafts({ add: { ...EMPTY_ADD_DRAFT } }, false); await clearDraftScope('add'); await refreshSnapshot() }
  })

export const generateConfigBackup = () =>
  rpcAction(() => plugin.request('config.export'), { after: (res) => set(exportedBackupJsonAtom, res.json) })

export async function saveConfigBackupFile(): Promise<void> {
  const data = read(exportedBackupJsonAtom)
  if (!data) return
  await rpcAction(async () => {
    const res = await files.saveAs({ suggestedName: 'feishu-bots-backup.json', mimeType: 'application/json', data })
    if (res.status === 'saved') set(noticeAtom, { tone: 'success', text: '已保存配置备份文件' })
  })
}

export async function submitImportConfig(): Promise<void> {
  set(busyAtom, true); set(importErrorAtom, null); set(importResultAtom, null); set(noticeAtom, null)
  try {
    const res = await plugin.request('config.import', { json: read(draftsAtom).importJson })
    applySnapshot(res.snapshot); set(importResultAtom, res)
    patchDrafts({ importJson: '' }, false); await clearDraftScope('import')
  } catch (err) {
    set(importErrorAtom, errText(err))
  } finally {
    set(busyAtom, false)
  }
}

export const openExternalUrl = async (url: string): Promise<void> => {
  try { await shell.openExternal(url) }
  catch (err) { set(noticeAtom, { tone: 'danger', text: errText(err) }) }
}
