// Panel state atoms, lightweight Worker draft sync, and Worker RPC actions. Zero Node built-ins.
import { atom, files, plugin, read, set, shell, update, type PanelContext } from 'orca'
import { lookupKnownWebhookBot } from '../core/routes'
import '../protocol'
import {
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

export interface PanelNotice {
  tone: 'success' | 'danger' | 'warning'
  text: string
}

export interface RestoredDraftScopes {
  add: boolean
  edit: boolean
  import: boolean
}

export const EMPTY_ADD_DRAFT: AddBotDraft = {
  name: '',
  appId: '',
  appSecret: '',
  domain: FEISHU_OPEN_DOMAIN,
  targetBot: '',
  targetBotCustom: false,
  webhookUrl: '',
  copyOwnerFromBotId: ''
}

export const EMPTY_EDIT_DRAFT: EditBotDraft = {
  name: '',
  appId: '',
  appSecret: '',
  domain: FEISHU_OPEN_DOMAIN,
  targetBot: '',
  targetBotCustom: false,
  webhookUrl: '',
  clearWebhook: false,
  botRoutes: '',
  clearBotRoutes: false,
  allowedChatIds: '',
  allowGroupPrefixWithoutMention: false,
  groupReplyMode: 'in-place',
  autoConnect: true
}

export const EMPTY_ROUTE_DRAFT: AddRouteDraft = {
  botId: '',
  routeName: '',
  routeNameCustom: false,
  webhookUrl: ''
}

const EMPTY_RESTORED_SCOPES: RestoredDraftScopes = { add: false, edit: false, import: false }

export const snapshotAtom = atom<BridgeSnapshot | null>(null)
export const selectedBotIdAtom = atom<string | null>('selectedBotId', null, { persist: 'plugin' })
export const activeTabAtom = atom<PanelTab>('activeTab', 'bots', { persist: 'plugin' })
export const addModeAtom = atom<AddMode>('addMode', 'one-click')
export const editingBotIdAtom = atom<string | null>(null)
export const editDraftAtom = atom<EditBotDraft>({ ...EMPTY_EDIT_DRAFT })
export const addDraftAtom = atom<AddBotDraft>({ ...EMPTY_ADD_DRAFT })
export const addRouteDraftAtom = atom<AddRouteDraft>({ ...EMPTY_ROUTE_DRAFT })
export const ownerNameDraftAtom = atom<string>('')
export const copyOwnerSourceAtom = atom<string>('')
export const importJsonDraftAtom = atom<string>('')
export const exportedBackupJsonAtom = atom<string>('')
export const importResultAtom = atom<ConfigImportResult | null>(null)
export const importErrorAtom = atom<string | null>(null)
export const restoredDraftScopesAtom = atom<RestoredDraftScopes>({ ...EMPTY_RESTORED_SCOPES })
export const confirmDeleteBotIdAtom = atom<string | null>(null)
export const refreshingOrcaBotsAtom = atom<boolean>(false)
export const busyAtom = atom<boolean>(false)
export const noticeAtom = atom<PanelNotice | null>(null)

// Per-mount draft sync controller (reset on every panel setup/unmount).
let panelActive = false
let userTouched = false
let syncScheduled = false
let syncInFlight = false
let syncDirty = false
let draftChain: Promise<void> = Promise.resolve()

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function isAddDraftEmpty(draft: AddBotDraft): boolean {
  return (
    !draft.name.trim() &&
    !draft.appId.trim() &&
    !draft.appSecret.trim() &&
    draft.domain === FEISHU_OPEN_DOMAIN &&
    !draft.targetBot.trim() &&
    !draft.targetBotCustom &&
    !draft.webhookUrl.trim() &&
    !draft.copyOwnerFromBotId
  )
}

export function isRouteDraftEmpty(draft: AddRouteDraft): boolean {
  return !draft.botId || (!draft.routeName.trim() && !draft.routeNameCustom && !draft.webhookUrl.trim())
}

export function formatImportSummary(result: ConfigImportResult): string {
  const parts = [`新增 ${result.added} 个`, `更新 ${result.updated} 个`]
  const secretNote =
    result.needsAppSecret > 0
      ? `；其中 ${result.needsAppSecret} 个待补填 App Secret 后连接`
      : '；已有机器人均保留本地 App Secret'
  return `导入完成：${parts.join('，')}${secretNote}。`
}

function buildEditDraftFromBot(bot: BotProfileSnapshot): EditBotDraft {
  return {
    name: bot.name,
    appId: bot.appId,
    appSecret: '',
    domain: bot.domain,
    targetBot: bot.targetBot,
    targetBotCustom: false,
    webhookUrl: '',
    clearWebhook: false,
    botRoutes: '',
    clearBotRoutes: false,
    allowedChatIds: bot.allowedChatIds.join('\n'),
    allowGroupPrefixWithoutMention: bot.allowGroupPrefixWithoutMention,
    groupReplyMode: bot.groupReplyMode,
    autoConnect: bot.autoConnect
  }
}

function buildCurrentDraftPayload(): PanelDraftState {
  const editingBotId = read(editingBotIdAtom)
  const addDraft = read(addDraftAtom)
  const editDraft = read(editDraftAtom)
  const routeDraft = read(addRouteDraftAtom)
  const ownerNameDraft = read(ownerNameDraftAtom)
  const copyOwnerSource = read(copyOwnerSourceAtom)
  const importJsonDraft = read(importJsonDraftAtom)
  return {
    activeTab: read(activeTabAtom),
    selectedBotId: read(selectedBotIdAtom),
    addMode: read(addModeAtom),
    ...(!isAddDraftEmpty(addDraft) ? { addDraft } : {}),
    ...(editingBotId ? { editingBotId, editDraft } : {}),
    ...(!isRouteDraftEmpty(routeDraft) ? { routeDraft } : {}),
    ...(ownerNameDraft ? { ownerNameDraft } : {}),
    ...(copyOwnerSource ? { copyOwnerSource } : {}),
    ...(importJsonDraft ? { importJsonDraft } : {}),
    updatedAt: Date.now()
  }
}

function enqueueDraftRpc(fn: () => Promise<unknown>): Promise<void> {
  const next = draftChain.then(
    () => fn().then(() => undefined, () => undefined),
    () => fn().then(() => undefined, () => undefined)
  )
  draftChain = next
  return next
}

function flushDraftSync(): void {
  if (!panelActive || syncInFlight) return
  syncDirty = false
  syncInFlight = true
  void enqueueDraftRpc(() => {
    if (!panelActive) return Promise.resolve()
    return plugin.request('draft.save', buildCurrentDraftPayload())
  }).finally(() => {
    syncInFlight = false
    if (panelActive && syncDirty) {
      flushDraftSync()
    }
  })
}

/** Coalesces rapid edits into single-flight silent worker draft saves (zero snapshot broadcasts). */
function scheduleDraftSync(): void {
  userTouched = true
  if (!panelActive) return
  if (syncInFlight) {
    syncDirty = true
    return
  }
  if (syncScheduled) return
  syncScheduled = true
  queueMicrotask(() => {
    syncScheduled = false
    flushDraftSync()
  })
}

async function clearDraftScope(scope: DraftClearScope): Promise<void> {
  userTouched = true
  if (scope === 'all') {
    syncDirty = false
    set(restoredDraftScopesAtom, { ...EMPTY_RESTORED_SCOPES })
  } else if (scope === 'add' || scope === 'edit' || scope === 'import') {
    update(restoredDraftScopesAtom, (prev) => ({ ...prev, [scope]: false }))
  }
  if (!panelActive) return
  await enqueueDraftRpc(() => {
    if (!panelActive) return Promise.resolve()
    return plugin.request('draft.clear', { scope })
  })
}

function applyDraftHydration(draft: PanelDraftState, snap: BridgeSnapshot): void {
  const hasAddDraft = Boolean(draft.addDraft && !isAddDraftEmpty(draft.addDraft))
  const hasEditDraft = Boolean(
    draft.editingBotId && draft.editDraft && snap.bots.some((b) => b.id === draft.editingBotId)
  )
  const hasImportDraft = Boolean(draft.importJsonDraft && draft.importJsonDraft.trim().length > 0)

  if (draft.activeTab) {
    set(activeTabAtom, draft.activeTab)
  }
  if (draft.selectedBotId !== undefined) {
    set(selectedBotIdAtom, draft.selectedBotId)
  }
  if (draft.addMode) {
    set(addModeAtom, draft.addMode)
  }
  if (draft.addDraft) {
    set(addDraftAtom, { ...EMPTY_ADD_DRAFT, ...draft.addDraft })
  }
  if (hasEditDraft && draft.editingBotId && draft.editDraft) {
    set(selectedBotIdAtom, draft.editingBotId)
    set(editDraftAtom, { ...EMPTY_EDIT_DRAFT, ...draft.editDraft })
    set(editingBotIdAtom, draft.editingBotId)
  }
  if (draft.routeDraft && snap.bots.some((b) => b.id === draft.routeDraft!.botId)) {
    set(addRouteDraftAtom, { ...EMPTY_ROUTE_DRAFT, ...draft.routeDraft })
  }
  if (draft.ownerNameDraft !== undefined) {
    set(ownerNameDraftAtom, draft.ownerNameDraft)
  }
  if (draft.copyOwnerSource !== undefined) {
    set(copyOwnerSourceAtom, draft.copyOwnerSource)
  }
  if (draft.importJsonDraft !== undefined) {
    set(importJsonDraftAtom, draft.importJsonDraft)
  }
  set(restoredDraftScopesAtom, {
    add: hasAddDraft,
    edit: hasEditDraft,
    import: hasImportDraft
  })
}

export function applySnapshot(snap: BridgeSnapshot): void {
  set(snapshotAtom, snap)
  const currentSelected = read(selectedBotIdAtom)
  if (snap.bots.length === 0) {
    if (currentSelected !== null) set(selectedBotIdAtom, null)
  } else if (!currentSelected || !snap.bots.some((b) => b.id === currentSelected)) {
    set(selectedBotIdAtom, snap.bots[0].id)
  }
  const editing = read(editingBotIdAtom)
  if (editing && !snap.bots.some((b) => b.id === editing)) {
    set(editingBotIdAtom, null)
    update(restoredDraftScopesAtom, (prev) => ({ ...prev, edit: false }))
  }
  const routeDraft = read(addRouteDraftAtom)
  if (routeDraft.botId && !snap.bots.some((b) => b.id === routeDraft.botId)) {
    set(addRouteDraftAtom, { ...EMPTY_ROUTE_DRAFT })
  }
}

export function setupPanelState(ctx: PanelContext): void {
  panelActive = true
  userTouched = false
  syncScheduled = false
  syncInFlight = false
  syncDirty = false
  draftChain = Promise.resolve()

  ctx.subscriptions.push(
    plugin.on('bridge.snapshot', (snap) => applySnapshot(snap)),
    {
      dispose: () => {
        const finalPayload = syncScheduled || syncDirty || syncInFlight ? buildCurrentDraftPayload() : null
        panelActive = false
        syncScheduled = false
        syncDirty = false
        if (finalPayload) {
          // Dispatch immediately before the panel bridge tears down so trailing edits are not dropped.
          const flushPromise = plugin.request('draft.save', finalPayload).then(
            () => undefined,
            () => undefined
          )
          draftChain = draftChain.then(
            () => flushPromise,
            () => flushPromise
          )
        }
      }
    }
  )

  void hydrateInitialState()
}

async function hydrateInitialState(): Promise<void> {
  try {
    const [snap, draft] = await Promise.all([
      plugin.request('bridge.getSnapshot'),
      plugin.request('draft.get').catch(() => null)
    ])
    if (!panelActive) return
    if (draft && !userTouched) {
      applyDraftHydration(draft, snap)
    }
    applySnapshot(snap)
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: errText(err) })
  }
}

export async function refreshSnapshot(): Promise<void> {
  try {
    const snap = await plugin.request('bridge.getSnapshot')
    applySnapshot(snap)
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: errText(err) })
  }
}

export async function refreshOrcaBots(): Promise<void> {
  if (read(refreshingOrcaBotsAtom)) return
  set(refreshingOrcaBotsAtom, true)
  try {
    const snap = await plugin.request('orcaBots.refresh')
    applySnapshot(snap)
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: errText(err) })
  } finally {
    set(refreshingOrcaBotsAtom, false)
  }
}

async function runAction<T>(fn: () => Promise<T>, successMessage?: string): Promise<T | undefined> {
  set(busyAtom, true)
  set(noticeAtom, null)
  try {
    const res = await fn()
    if (successMessage) set(noticeAtom, { tone: 'success', text: successMessage })
    return res
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: errText(err) })
    return undefined
  } finally {
    set(busyAtom, false)
  }
}

// --- Navigation & Draft-Synced Form Helpers ---

export function setActiveTab(tab: PanelTab): void {
  set(activeTabAtom, tab)
  scheduleDraftSync()
}

export function setAddMode(mode: AddMode): void {
  set(addModeAtom, mode)
  scheduleDraftSync()
}

export function openAddView(mode: AddMode): void {
  set(addModeAtom, mode)
  set(activeTabAtom, 'add')
  scheduleDraftSync()
}

export function updateAddDraft(updater: (prev: AddBotDraft) => AddBotDraft): void {
  update(addDraftAtom, updater)
  scheduleDraftSync()
}

export function resetAddDraft(): void {
  set(addDraftAtom, { ...EMPTY_ADD_DRAFT })
  void clearDraftScope('add')
}

export function cancelAddFlow(): void {
  set(addDraftAtom, { ...EMPTY_ADD_DRAFT })
  set(activeTabAtom, 'bots')
  void clearDraftScope('add').then(() => scheduleDraftSync())
}

export function updateEditDraft(updater: (prev: EditBotDraft) => EditBotDraft): void {
  update(editDraftAtom, updater)
  scheduleDraftSync()
}

export function resetEditDraft(bot: BotProfileSnapshot): void {
  set(editDraftAtom, buildEditDraftFromBot(bot))
  update(restoredDraftScopesAtom, (prev) => ({ ...prev, edit: false }))
  scheduleDraftSync()
}

export function updateRouteDraft(botId: string, updater: (prev: AddRouteDraft) => AddRouteDraft): void {
  update(addRouteDraftAtom, (prev) => {
    const base = prev.botId === botId ? prev : { ...EMPTY_ROUTE_DRAFT, botId }
    return { ...updater(base), botId }
  })
  scheduleDraftSync()
}

export function resetRouteDraft(): void {
  set(addRouteDraftAtom, { ...EMPTY_ROUTE_DRAFT })
  void clearDraftScope('route')
}

export function updateOwnerNameDraft(value: string): void {
  set(ownerNameDraftAtom, value)
  scheduleDraftSync()
}

export function setCopyOwnerSource(value: string): void {
  set(copyOwnerSourceAtom, value)
  scheduleDraftSync()
}

export function updateImportJsonDraft(value: string): void {
  set(importJsonDraftAtom, value)
  set(importErrorAtom, null)
  set(importResultAtom, null)
  scheduleDraftSync()
}

export function clearImportDraft(): void {
  set(importJsonDraftAtom, '')
  set(importErrorAtom, null)
  set(importResultAtom, null)
  void clearDraftScope('import')
}

export function clearExportedBackup(): void {
  set(exportedBackupJsonAtom, '')
}

export function selectBot(botId: string): void {
  const botChanged = botId !== read(selectedBotIdAtom)
  const wasEditing = Boolean(read(editingBotIdAtom))
  set(selectedBotIdAtom, botId)
  set(editingBotIdAtom, null)
  set(confirmDeleteBotIdAtom, null)
  set(noticeAtom, null)

  const clears: Promise<void>[] = []
  if (wasEditing) {
    set(editDraftAtom, { ...EMPTY_EDIT_DRAFT })
    clears.push(clearDraftScope('edit'))
  }
  if (botChanged) {
    set(ownerNameDraftAtom, '')
    set(copyOwnerSourceAtom, '')
    set(addRouteDraftAtom, { ...EMPTY_ROUTE_DRAFT })
    clears.push(clearDraftScope('owner'), clearDraftScope('route'))
  }

  if (clears.length > 0) {
    void Promise.all(clears).then(() => scheduleDraftSync())
  } else {
    scheduleDraftSync()
  }
}

export function enterEditMode(bot: BotProfileSnapshot): void {
  set(confirmDeleteBotIdAtom, null)
  set(noticeAtom, null)
  set(editDraftAtom, buildEditDraftFromBot(bot))
  set(editingBotIdAtom, bot.id)
  update(restoredDraftScopesAtom, (prev) => ({ ...prev, edit: false }))
  scheduleDraftSync()
}

export function cancelEditMode(): void {
  set(editingBotIdAtom, null)
  set(editDraftAtom, { ...EMPTY_EDIT_DRAFT })
  set(noticeAtom, null)
  void clearDraftScope('edit')
}

// --- Bot CRUD & Lifecycle Actions ---

export async function submitUpdateBot(botId: string): Promise<void> {
  const draft = read(editDraftAtom)
  const currentSnap = read(snapshotAtom)
  const existingBot = currentSnap?.bots.find((b) => b.id === botId)
  const typedUrl = draft.webhookUrl.trim()
  const targetBot = draft.targetBot.trim()
  const primaryRouteConfigured = Boolean(existingBot?.webhookUrlPreview)
  const targetBotChanged = Boolean(
    existingBot && targetBot && targetBot.toLowerCase() !== existingBot.targetBot.trim().toLowerCase()
  )
  const knownWebhook =
    !draft.clearWebhook && !typedUrl && (targetBotChanged || !primaryRouteConfigured)
      ? lookupKnownWebhookBot(currentSnap?.knownWebhookBots, targetBot)
      : undefined

  await runAction(async () => {
    const snap = await plugin.request('bot.update', {
      botId,
      name: draft.name.trim(),
      appId: draft.appId.trim(),
      ...(draft.appSecret.trim() ? { appSecret: draft.appSecret.trim() } : {}),
      domain: draft.domain,
      targetBot,
      ...(draft.clearWebhook
        ? { webhookUrl: '' }
        : typedUrl
          ? { webhookUrl: typedUrl }
          : knownWebhook
            ? { reuseWebhookFromBot: knownWebhook.botName }
            : {}),
      ...(draft.clearBotRoutes
        ? { botRoutes: '' }
        : draft.botRoutes.trim()
          ? { botRoutes: draft.botRoutes.trim() }
          : {}),
      allowedChatIds: draft.allowedChatIds,
      allowGroupPrefixWithoutMention: draft.allowGroupPrefixWithoutMention,
      groupReplyMode: draft.groupReplyMode,
      autoConnect: draft.autoConnect
    })
    applySnapshot(snap)
    set(editingBotIdAtom, null)
    set(editDraftAtom, { ...EMPTY_EDIT_DRAFT })
    await clearDraftScope('edit')
  }, '已保存配置')
}

export async function submitCreateBot(): Promise<void> {
  const draft = read(addDraftAtom)
  const currentSnap = read(snapshotAtom)
  const explicitTargetBot = draft.targetBot.trim()
  const targetBot = explicitTargetBot || draft.name.trim() || 'MyBot'
  const typedUrl = draft.webhookUrl.trim()
  const knownWebhook =
    !typedUrl && explicitTargetBot
      ? lookupKnownWebhookBot(currentSnap?.knownWebhookBots, explicitTargetBot)
      : undefined

  await runAction(async () => {
    const snap = await plugin.request('bot.create', {
      name: draft.name.trim() || draft.targetBot.trim(),
      appId: draft.appId.trim(),
      appSecret: draft.appSecret.trim(),
      domain: draft.domain,
      targetBot,
      ...(typedUrl ? { webhookUrl: typedUrl } : {}),
      ...(knownWebhook ? { reuseWebhookFromBot: knownWebhook.botName } : {}),
      ...(draft.copyOwnerFromBotId ? { copyOwnerFromBotId: draft.copyOwnerFromBotId } : {})
    })
    applySnapshot(snap)
    const created = snap.bots[snap.bots.length - 1]
    if (created) set(selectedBotIdAtom, created.id)
    set(addDraftAtom, { ...EMPTY_ADD_DRAFT })
    set(activeTabAtom, 'bots')
    await clearDraftScope('add')
    scheduleDraftSync()
  }, '已创建机器人')
}

export async function submitAddSecondaryRoute(botId: string): Promise<void> {
  const draft = read(addRouteDraftAtom)
  if (draft.botId !== botId) return
  const currentSnap = read(snapshotAtom)
  const routeName = draft.routeName.trim()
  const typedUrl = draft.webhookUrl.trim()
  const knownWebhook = !typedUrl ? lookupKnownWebhookBot(currentSnap?.knownWebhookBots, routeName) : undefined

  await runAction(async () => {
    const snap = await plugin.request('bot.addRoute', {
      botId,
      routeName,
      ...(typedUrl ? { webhookUrl: typedUrl } : {}),
      ...(knownWebhook ? { reuseWebhookFromBot: knownWebhook.botName } : {})
    })
    applySnapshot(snap)
    set(addRouteDraftAtom, { ...EMPTY_ROUTE_DRAFT })
    await clearDraftScope('route')
  }, `已添加次要路由 /${routeName}`)
}

export async function removeSecondaryRoute(botId: string, routeName: string): Promise<void> {
  await runAction(async () => {
    const snap = await plugin.request('bot.removeRoute', { botId, routeName })
    applySnapshot(snap)
  }, `已删除次要路由 /${routeName}`)
}

export async function deleteBot(botId: string): Promise<void> {
  await runAction(async () => {
    const snap = await plugin.request('bot.delete', { botId })
    set(confirmDeleteBotIdAtom, null)
    set(editingBotIdAtom, null)
    set(editDraftAtom, { ...EMPTY_EDIT_DRAFT })
    applySnapshot(snap)
    await clearDraftScope('edit')
  }, '已删除机器人')
}

export async function reconnectBot(botId?: string): Promise<void> {
  await runAction(async () => {
    const snap = await plugin.request('bot.reconnect', botId ? { botId } : {})
    applySnapshot(snap)
  })
}

export async function disconnectBot(botId: string): Promise<void> {
  await runAction(async () => {
    const snap = await plugin.request('bot.disconnect', { botId })
    applySnapshot(snap)
  })
}

export async function refreshBotInfo(botId: string): Promise<void> {
  await runAction(async () => {
    const snap = await plugin.request('bot.refreshInfo', { botId })
    applySnapshot(snap)
  }, '已刷新 Bot Open ID')
}

export async function generatePairingCode(botId: string): Promise<void> {
  await runAction(async () => {
    const res = await plugin.request('owner.generateCode', { botId })
    applySnapshot(res.snapshot)
  })
}

export async function revokeOwner(botId: string): Promise<void> {
  await runAction(async () => {
    const snap = await plugin.request('owner.revoke', { botId })
    applySnapshot(snap)
  }, '已撤销 Owner 认主')
}

export async function copyOwnerFrom(fromBotId: string, toBotId: string): Promise<void> {
  if (!fromBotId) return
  await runAction(async () => {
    const snap = await plugin.request('owner.copyFrom', { fromBotId, toBotId })
    applySnapshot(snap)
    set(copyOwnerSourceAtom, '')
    await clearDraftScope('owner')
  }, '已配置同租户 Owner 复用，首次私聊后生效')
}

export async function saveOwnerName(botId: string): Promise<void> {
  const name = read(ownerNameDraftAtom)
  await runAction(async () => {
    const snap = await plugin.request('owner.updateName', { botId, ownerName: name })
    applySnapshot(snap)
    set(ownerNameDraftAtom, '')
    await clearDraftScope('owner')
  }, '已更新 Owner 称呼')
}

export async function startOneClickRegistration(targetBotId?: string): Promise<void> {
  const draft = read(addDraftAtom)
  const currentSnap = read(snapshotAtom)
  const targetBot = draft.targetBot.trim()
  const typedUrl = draft.webhookUrl.trim()
  const knownWebhook =
    !typedUrl && targetBot ? lookupKnownWebhookBot(currentSnap?.knownWebhookBots, targetBot) : undefined

  await runAction(async () => {
    await plugin.request('registration.start', {
      ...(targetBotId ? { botId: targetBotId } : {}),
      ...(draft.name.trim() ? { name: draft.name.trim() } : {}),
      ...(targetBot ? { targetBot } : {}),
      ...(typedUrl ? { webhookUrl: typedUrl } : {}),
      ...(knownWebhook ? { reuseWebhookFromBot: knownWebhook.botName } : {}),
      ...(draft.copyOwnerFromBotId ? { copyOwnerFromBotId: draft.copyOwnerFromBotId } : {})
    })
    await refreshSnapshot()
  })
}

export async function cancelOneClickRegistration(): Promise<void> {
  await runAction(async () => {
    await plugin.request('registration.cancel')
    set(addDraftAtom, { ...EMPTY_ADD_DRAFT })
    await clearDraftScope('add')
    await refreshSnapshot()
  })
}

// --- Config Backup Export & Import Actions ---

export async function generateConfigBackup(): Promise<void> {
  await runAction(async () => {
    const res = await plugin.request('config.export')
    set(exportedBackupJsonAtom, res.json)
  })
}

export async function saveConfigBackupFile(): Promise<void> {
  const json = read(exportedBackupJsonAtom)
  if (!json) return
  await runAction(async () => {
    const res = await files.saveAs({
      suggestedName: 'feishu-bots-backup.json',
      mimeType: 'application/json',
      data: json
    })
    if (res.status === 'saved') {
      set(noticeAtom, { tone: 'success', text: '已保存配置备份文件' })
    }
  })
}

export async function submitImportConfig(): Promise<void> {
  const rawJson = read(importJsonDraftAtom)
  set(busyAtom, true)
  set(importErrorAtom, null)
  set(importResultAtom, null)
  set(noticeAtom, null)
  try {
    const res = await plugin.request('config.import', { json: rawJson })
    applySnapshot(res.snapshot)
    set(importResultAtom, res)
    set(importJsonDraftAtom, '')
    await clearDraftScope('import')
  } catch (err) {
    set(importErrorAtom, errText(err))
  } finally {
    set(busyAtom, false)
  }
}

export async function openExternalUrl(url: string): Promise<void> {
  try {
    await shell.openExternal(url)
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: errText(err) })
  }
}
