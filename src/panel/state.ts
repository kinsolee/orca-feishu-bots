// Panel state atoms and Worker RPC actions. Zero Node built-ins.
import { atom, plugin, read, set, shell, type PanelContext } from 'orca'
import '../protocol'
import {
  FEISHU_OPEN_DOMAIN,
  type BotProfileSnapshot,
  type BridgeSnapshot,
  type GroupReplyMode
} from '../types'

export type PanelTab = 'bots' | 'add' | 'requests'
export type AddMode = 'one-click' | 'manual'

export interface EditBotDraft {
  name: string
  appId: string
  appSecret: string
  domain: string
  targetBot: string
  webhookUrl: string
  clearWebhook: boolean
  botRoutes: string
  clearBotRoutes: boolean
  allowedChatIds: string
  allowGroupPrefixWithoutMention: boolean
  groupReplyMode: GroupReplyMode
  autoConnect: boolean
}

export interface AddBotDraft {
  name: string
  appId: string
  appSecret: string
  domain: string
  targetBot: string
  webhookUrl: string
  copyOwnerFromBotId: string
}

export interface PanelNotice {
  tone: 'success' | 'danger' | 'warning'
  text: string
}

export const EMPTY_ADD_DRAFT: AddBotDraft = {
  name: '',
  appId: '',
  appSecret: '',
  domain: FEISHU_OPEN_DOMAIN,
  targetBot: 'MyBot',
  webhookUrl: '',
  copyOwnerFromBotId: ''
}

export const EMPTY_EDIT_DRAFT: EditBotDraft = {
  name: '',
  appId: '',
  appSecret: '',
  domain: FEISHU_OPEN_DOMAIN,
  targetBot: 'MyBot',
  webhookUrl: '',
  clearWebhook: false,
  botRoutes: '',
  clearBotRoutes: false,
  allowedChatIds: '',
  allowGroupPrefixWithoutMention: false,
  groupReplyMode: 'in-place',
  autoConnect: true
}

export const snapshotAtom = atom<BridgeSnapshot | null>(null)
export const selectedBotIdAtom = atom<string | null>('selectedBotId', null, { persist: 'plugin' })
export const activeTabAtom = atom<PanelTab>('activeTab', 'bots', { persist: 'plugin' })
export const addModeAtom = atom<AddMode>('addMode', 'one-click')
export const editingBotIdAtom = atom<string | null>(null)
export const editDraftAtom = atom<EditBotDraft>({ ...EMPTY_EDIT_DRAFT })
export const addDraftAtom = atom<AddBotDraft>({ ...EMPTY_ADD_DRAFT })
export const ownerNameDraftAtom = atom<string>('')
export const copyOwnerSourceAtom = atom<string>('')
export const confirmDeleteBotIdAtom = atom<string | null>(null)
export const busyAtom = atom<boolean>(false)
export const noticeAtom = atom<PanelNotice | null>(null)

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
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
  }
}

export function setupPanelState(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('bridge.snapshot', (snap) => applySnapshot(snap)))
  void refreshSnapshot()
}

export async function refreshSnapshot(): Promise<void> {
  try {
    const snap = await plugin.request('bridge.getSnapshot')
    applySnapshot(snap)
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: errText(err) })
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

export function selectBot(botId: string): void {
  set(selectedBotIdAtom, botId)
  set(editingBotIdAtom, null)
  set(confirmDeleteBotIdAtom, null)
  set(noticeAtom, null)
}

export function enterEditMode(bot: BotProfileSnapshot): void {
  set(confirmDeleteBotIdAtom, null)
  set(noticeAtom, null)
  set(editDraftAtom, {
    name: bot.name,
    appId: bot.appId,
    appSecret: '',
    domain: bot.domain,
    targetBot: bot.targetBot,
    webhookUrl: '',
    clearWebhook: false,
    botRoutes: '',
    clearBotRoutes: false,
    allowedChatIds: bot.allowedChatIds.join('\n'),
    allowGroupPrefixWithoutMention: bot.allowGroupPrefixWithoutMention,
    groupReplyMode: bot.groupReplyMode,
    autoConnect: bot.autoConnect
  })
  set(editingBotIdAtom, bot.id)
}

export function cancelEditMode(): void {
  set(editingBotIdAtom, null)
  set(noticeAtom, null)
}

export async function submitUpdateBot(botId: string): Promise<void> {
  const draft = read(editDraftAtom)
  await runAction(async () => {
    const snap = await plugin.request('bot.update', {
      botId,
      name: draft.name.trim(),
      appId: draft.appId.trim(),
      ...(draft.appSecret.trim() ? { appSecret: draft.appSecret.trim() } : {}),
      domain: draft.domain,
      targetBot: draft.targetBot.trim(),
      ...(draft.clearWebhook
        ? { webhookUrl: '' }
        : draft.webhookUrl.trim()
          ? { webhookUrl: draft.webhookUrl.trim() }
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
  }, '已保存配置')
}

export async function submitCreateBot(): Promise<void> {
  const draft = read(addDraftAtom)
  await runAction(async () => {
    const snap = await plugin.request('bot.create', {
      name: draft.name.trim() || draft.targetBot.trim(),
      appId: draft.appId.trim(),
      appSecret: draft.appSecret.trim(),
      domain: draft.domain,
      targetBot: draft.targetBot.trim() || draft.name.trim() || 'MyBot',
      webhookUrl: draft.webhookUrl.trim(),
      ...(draft.copyOwnerFromBotId ? { copyOwnerFromBotId: draft.copyOwnerFromBotId } : {})
    })
    applySnapshot(snap)
    const created = snap.bots[snap.bots.length - 1]
    if (created) set(selectedBotIdAtom, created.id)
    set(addDraftAtom, { ...EMPTY_ADD_DRAFT })
    set(activeTabAtom, 'bots')
  }, '已创建机器人')
}

export async function deleteBot(botId: string): Promise<void> {
  await runAction(async () => {
    const snap = await plugin.request('bot.delete', { botId })
    set(confirmDeleteBotIdAtom, null)
    set(editingBotIdAtom, null)
    applySnapshot(snap)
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
  }, '已配置同租户 Owner 复用，首次私聊后生效')
}

export async function saveOwnerName(botId: string): Promise<void> {
  const name = read(ownerNameDraftAtom)
  await runAction(async () => {
    const snap = await plugin.request('owner.updateName', { botId, ownerName: name })
    applySnapshot(snap)
    set(ownerNameDraftAtom, '')
  }, '已更新 Owner 称呼')
}

export async function startOneClickRegistration(targetBotId?: string): Promise<void> {
  const draft = read(addDraftAtom)
  await runAction(async () => {
    await plugin.request('registration.start', {
      ...(targetBotId ? { botId: targetBotId } : {}),
      name: draft.name.trim() || undefined,
      targetBot: draft.targetBot.trim() || undefined,
      webhookUrl: draft.webhookUrl.trim() || undefined,
      copyOwnerFromBotId: draft.copyOwnerFromBotId || undefined
    })
    await refreshSnapshot()
  })
}

export async function cancelOneClickRegistration(): Promise<void> {
  await runAction(async () => {
    await plugin.request('registration.cancel')
    await refreshSnapshot()
  })
}

export async function openExternalUrl(url: string): Promise<void> {
  try {
    await shell.openExternal(url)
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: errText(err) })
  }
}
