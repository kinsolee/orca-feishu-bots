// Panel state atoms, unified draft state & sync, and Worker RPC actions. Zero Node built-ins.
import { atom, files, plugin, read, set, shell, update, type PanelContext } from 'orca'
import { lookupKnownWebhookBot } from '../core/routes'
import { createSerialQueue, errText } from '../core/utils'
import '../protocol'
import {
  DEFAULT_SESSION_MODE,
  FEISHU_OPEN_DOMAIN,
  type AddBotDraft,
  type AddMode,
  type AddRouteDraft,
  type BotProfileSnapshot,
  type BridgeSnapshot,
  type ConfigImportResult,
  type DraftClearScope,
  type EditBotDraft,
  type PanelDraftState,
  type PanelTab
} from '../types'

export type { AddBotDraft, AddMode, AddRouteDraft, EditBotDraft, PanelTab }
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

export const EMPTY_ADD_DRAFT: AddBotDraft = {
  name: '', appId: '', appSecret: '', domain: FEISHU_OPEN_DOMAIN,
  targetBot: '', targetBotCustom: false, webhookUrl: '', copyOwnerFromBotId: ''
}
export const EMPTY_EDIT_DRAFT: EditBotDraft = {
  ...EMPTY_ADD_DRAFT,
  clearWebhook: false, fastWebhookUrl: '', clearFastWebhook: false, botRoutes: '', clearBotRoutes: false, allowedChatIds: '',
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
export const draftsAtom = atom<PanelDrafts>(emptyDrafts())
export const exportedBackupJsonAtom = atom<string>('')
export const importResultAtom = atom<ConfigImportResult | null>(null)
export const importErrorAtom = atom<string | null>(null)
export const confirmDeleteBotIdAtom = atom<string | null>(null)
export const refreshingOrcaBotsAtom = atom<boolean>(false)
export const busyAtom = atom<boolean>(false)
export const noticeAtom = atom<PanelNotice | null>(null)

// Per-mount draft sync controller (reset on every panel setup/unmount).
let active = false, touched = false, scheduled = false, inFlight = false, dirty = false
let enqueueDraft = createSerialQueue()

export const isAddDraftEmpty = (d: AddBotDraft): boolean =>
  !d.name.trim() && !d.appId.trim() && !d.appSecret.trim() && d.domain === FEISHU_OPEN_DOMAIN &&
  !d.targetBot.trim() && !d.targetBotCustom && !d.webhookUrl.trim() && !d.copyOwnerFromBotId

export const isRouteDraftEmpty = (d: AddRouteDraft): boolean =>
  !d.botId || (!d.routeName.trim() && !d.routeNameCustom && !d.webhookUrl.trim())

export const formatImportSummary = (r: ConfigImportResult): string =>
  `导入完成：新增 ${r.added} 个，更新 ${r.updated} 个${
    r.needsAppSecret > 0 ? `；其中 ${r.needsAppSecret} 个待补填 App Secret 后连接` : '；已有机器人均保留本地 App Secret'
  }。`

const buildEditDraftFromBot = (bot: BotProfileSnapshot): EditBotDraft => ({
  ...EMPTY_EDIT_DRAFT,
  name: bot.name, appId: bot.appId, domain: bot.domain, targetBot: bot.targetBot,
  allowedChatIds: bot.allowedChatIds.join('\n'),
  allowGroupPrefixWithoutMention: bot.allowGroupPrefixWithoutMention,
  groupReplyMode: bot.groupReplyMode,
  sessionMode: bot.sessionMode ?? DEFAULT_SESSION_MODE,
  autoConnect: bot.autoConnect
})

function buildDraftPayload(): PanelDraftState {
  const d = read(draftsAtom)
  return {
    activeTab: read(activeTabAtom),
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
  if (draft.activeTab) set(activeTabAtom, draft.activeTab)
  if (draft.selectedBotId !== undefined) set(selectedBotIdAtom, draft.selectedBotId)
  if (hasEdit && draft.editingBotId) set(selectedBotIdAtom, draft.editingBotId)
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
      restored: { add: hasAdd, edit: hasEdit, import: Boolean(draft.importJsonDraft?.trim()) }
    }),
    false
  )
}

export function applySnapshot(snap: BridgeSnapshot): void {
  set(snapshotAtom, snap)
  const cur = read(selectedBotIdAtom)
  if (snap.bots.length === 0) { if (cur !== null) set(selectedBotIdAtom, null) }
  else if (!cur || !snap.bots.some((b) => b.id === cur)) set(selectedBotIdAtom, snap.bots[0].id)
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
  ctx.subscriptions.push(plugin.on('bridge.snapshot', applySnapshot), {
    dispose: () => {
      const payload = scheduled || dirty || inFlight ? buildDraftPayload() : null
      active = false; scheduled = false; dirty = false
      if (payload) {
        const p = plugin.request('draft.save', payload).then(() => undefined, () => undefined)
        void enqueueDraft(() => p)
      }
    }
  })
  void Promise.all([plugin.request('bridge.getSnapshot'), plugin.request('draft.get').catch(() => null)])
    .then(([snap, draft]) => {
      if (!active) return
      if (draft && !touched) hydrateDraft(draft, snap)
      applySnapshot(snap)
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

// --- Navigation & Draft Helpers ---

export const setActiveTab = (tab: PanelTab): void => { set(activeTabAtom, tab); scheduleDraftSync() }
export const setAddMode = (addMode: AddMode): void => patchDrafts({ addMode })
export const openAddView = (addMode: AddMode): void => { set(activeTabAtom, 'add'); patchDrafts({ addMode }) }
export const updateAddDraft = (fn: (p: AddBotDraft) => AddBotDraft): void => patchDrafts((d) => ({ ...d, add: fn(d.add) }))
export const resetAddDraft = (): void => { patchDrafts({ add: { ...EMPTY_ADD_DRAFT } }, false); void clearDraftScope('add') }
export const cancelAddFlow = (): void => {
  patchDrafts({ add: { ...EMPTY_ADD_DRAFT } }, false)
  set(activeTabAtom, 'bots')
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

export function selectBot(botId: string): void {
  const botChanged = botId !== read(selectedBotIdAtom)
  const wasEditing = Boolean(read(draftsAtom).editingBotId)
  set(selectedBotIdAtom, botId); set(confirmDeleteBotIdAtom, null); set(noticeAtom, null)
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

export function enterEditMode(bot: BotProfileSnapshot): void {
  set(confirmDeleteBotIdAtom, null); set(noticeAtom, null)
  patchDrafts((d) => ({ ...d, editingBotId: bot.id, edit: buildEditDraftFromBot(bot), restored: { ...d.restored, edit: false } }))
}

export function cancelEditMode(): void {
  set(noticeAtom, null); patchDrafts({ editingBotId: null, edit: { ...EMPTY_EDIT_DRAFT } }, false); void clearDraftScope('edit')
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
        ...(d.clearFastWebhook ? { fastWebhookUrl: '' } : d.fastWebhookUrl?.trim() ? { fastWebhookUrl: d.fastWebhookUrl.trim() } : {}),
        ...(d.clearBotRoutes ? { botRoutes: '' } : d.botRoutes.trim() ? { botRoutes: d.botRoutes.trim() } : {}),
        allowedChatIds: d.allowedChatIds, allowGroupPrefixWithoutMention: d.allowGroupPrefixWithoutMention,
        groupReplyMode: d.groupReplyMode, sessionMode: d.sessionMode ?? DEFAULT_SESSION_MODE, autoConnect: d.autoConnect
      }),
    '已保存配置',
    async () => { patchDrafts({ editingBotId: null, edit: { ...EMPTY_EDIT_DRAFT } }, false); await clearDraftScope('edit') }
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
        ...(d.copyOwnerFromBotId ? { copyOwnerFromBotId: d.copyOwnerFromBotId } : {})
      }),
    '已创建机器人',
    async (snap) => {
      const created = snap.bots[snap.bots.length - 1]
      if (created) set(selectedBotIdAtom, created.id)
      patchDrafts({ add: { ...EMPTY_ADD_DRAFT } }, false)
      set(activeTabAtom, 'bots')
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
    set(confirmDeleteBotIdAtom, null); patchDrafts({ editingBotId: null, edit: { ...EMPTY_EDIT_DRAFT } }, false); await clearDraftScope('edit')
  })
export const reconnectBot = (botId?: string) => snapRpc(() => plugin.request('bot.reconnect', botId ? { botId } : {}))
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
        ...(targetBotId ? { botId: targetBotId } : {}),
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
