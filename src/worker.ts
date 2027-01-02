// Thin trusted-worker assembly layer for Orca Feishu Bots (`feishu-bots`).
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { defaultRuntimeDescriptorPath, LocalCallbackServer } from './bridge/callback-server'
import { BotManager, type FeishuClientFactory } from './core/bot-manager'
import { orcaCallerIdentity, type CallerIdentity } from './core/caller-identity'
import { PanelDraftStore } from './core/draft-store'
import { findBotHomeWorkspace } from './core/orca-bots'
import {
  currentModuleUrl,
  defaultStableMcpBridgePath,
  resolvePluginDir,
  syncStableMcpBridge,
  UNRESOLVED_PLUGIN_DIR,
  type PluginDirInfo
} from './core/setup-guide'
import { localItems } from './core/needs-you-items'
import { BridgeStore, toStrictJson, type KeyValueStorage } from './core/store'
import { UsageTracker } from './core/usage-tracker'
import { errText, unrefTimer } from './core/utils'
import { OrcaWebhookDispatcher, type BotDispatcher } from './core/webhook'
import { AppRegistrationClient, AppRegistrationError, buildMinimalAddons, openBaseForBrand } from './feishu/registration'
import './protocol'
import type { StartRegistrationInput } from './protocol'
import {
  DEFAULT_GLOBAL_SETTINGS,
  DEFAULT_GROUP_RELAY_MAX_ROUNDS,
  HARD_MAX_GROUP_RELAY_ROUNDS,
  MIN_GROUP_RELAY_MAX_ROUNDS,
  type BridgeSnapshot,
  type GlobalSettings,
  type LocalOrcaBot,
  type RegistrationSnapshot
} from './types'

export interface WorkerTestOverrides {
  clientFactory?: FeishuClientFactory; dispatcher?: BotDispatcher; registrationClient?: AppRegistrationClient
  discoverLocalOrcaBots?: () => Promise<LocalOrcaBot[]>; usageTracker?: UsageTracker | null
  startupUsageRefreshDelayMs?: number
  identity?: CallerIdentity; attachmentDirectory?: string
  runtimeFilePath?: string | null; mcpBridgeTargetPath?: string | null; now?: () => number
}

const TIMEOUT_SWEEP_INTERVAL_MS = 60_000
let activeDispose: (() => Promise<void>) | null = null
let testOverrides: WorkerTestOverrides | null = null
export const setWorkerTestOverrides = (overrides: WorkerTestOverrides | null): void => { testOverrides = overrides }

export function parseGlobalSettings(raw: Record<string, unknown>): GlobalSettings {
  const clamp = (v: unknown, lo: number, hi: number, fb: number, round = false): number =>
    typeof v === 'number' && Number.isFinite(v) && (round || Number.isInteger(v)) ? Math.max(lo, Math.min(hi, round ? Math.round(v) : v)) : fb
  return {
    callbackPort: clamp(raw.callbackPort, 0, 65535, DEFAULT_GLOBAL_SETTINGS.callbackPort),
    requestTimeoutSec: clamp(raw.requestTimeoutSec, 5, 3600, DEFAULT_GLOBAL_SETTINGS.requestTimeoutSec, true),
    autoConnect: typeof raw.autoConnect === 'boolean' ? raw.autoConnect : DEFAULT_GLOBAL_SETTINGS.autoConnect,
    enableUsageAttribution:
      typeof raw.enableUsageAttribution === 'boolean'
        ? raw.enableUsageAttribution
        : DEFAULT_GLOBAL_SETTINGS.enableUsageAttribution,
    enableGroupRelay:
      typeof raw.enableGroupRelay === 'boolean'
        ? raw.enableGroupRelay
        : DEFAULT_GLOBAL_SETTINGS.enableGroupRelay,
    groupRelayMaxRounds: clamp(
      raw.groupRelayMaxRounds,
      MIN_GROUP_RELAY_MAX_ROUNDS,
      HARD_MAX_GROUP_RELAY_ROUNDS,
      DEFAULT_GROUP_RELAY_MAX_ROUNDS,
      true
    )
  }
}

const resolveRuntimeFilePath = (): string | null => {
  if (testOverrides && 'runtimeFilePath' in testOverrides) return testOverrides.runtimeFilePath ?? null
  const env = process.env.ORCA_FEISHU_BOTS_RUNTIME
  return env === 'none' ? null : env?.trim() || defaultRuntimeDescriptorPath()
}

const resolveMcpBridgeTargetPath = (): string | null => {
  if (testOverrides && 'mcpBridgeTargetPath' in testOverrides) return testOverrides.mcpBridgeTargetPath ?? null
  if (testOverrides && 'runtimeFilePath' in testOverrides && testOverrides.runtimeFilePath === null) return null
  const env = process.env.ORCA_FEISHU_BOTS_MCP_BRIDGE
  if (env === 'none') return null
  if (env?.trim()) return env.trim()
  if (process.env.ORCA_FEISHU_BOTS_RUNTIME === 'none') return null
  return defaultStableMcpBridgePath()
}

function cloneJsonProperty(value: unknown, key: string): unknown {
  if (value === null) return null
  let v: unknown = value
  if (typeof v === 'object') {
    const toJson = (v as { toJSON?: unknown }).toJSON
    if (typeof toJson === 'function') {
      v = (toJson as (k: string) => unknown).call(v, key)
      if (v === null) return null
    }
  }
  const t = typeof v
  if (t === 'string' || t === 'boolean') return v
  if (t === 'number') return Number.isFinite(v as number) ? ((v as number) === 0 ? 0 : v) : null
  if (t === 'undefined' || t === 'function' || t === 'symbol') return undefined
  if (t === 'bigint') throw new TypeError('Do not know how to serialize a BigInt')

  if (v instanceof Number) {
    const n = v.valueOf()
    return Number.isFinite(n) ? (n === 0 ? 0 : n) : null
  }
  if (v instanceof String) return v.valueOf()
  if (v instanceof Boolean) return v.valueOf()

  if (Array.isArray(v)) {
    const len = v.length
    const out = new Array<unknown>(len)
    for (let i = 0; i < len; i++) {
      const item = v[i]
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
        out[i] = null
      } else {
        const cloned = cloneJsonProperty(item, String(i))
        out[i] = cloned === undefined ? null : cloned
      }
    }
    return out
  }

  const keys = Object.keys(v as object)
  const out: Record<string, unknown> = {}
  const rec = v as Record<string, unknown>
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]
    const prop = rec[k]
    if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') continue
    const cloned = cloneJsonProperty(prop, k)
    if (cloned === undefined) continue
    if (k === '__proto__') {
      Object.defineProperty(out, k, { value: cloned, enumerable: true, writable: true, configurable: true })
    } else {
      out[k] = cloned
    }
  }
  return out
}

/**
 * Zero-serialization recursive clone matching `JSON.parse(JSON.stringify(v))` edge semantics
 * (`[undefined] -> [null]`, `NaN/Infinity -> null`, `-0 -> 0`, `Date`/`.toJSON`, omitting `undefined` object props)
 * so Orca `zod z.json()` IPC succeeds without string round-tripping.
 */
export function cloneJsonValue<T>(v: T): T {
  if (v === undefined) return v
  return cloneJsonProperty(v, '') as T
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  if (activeDispose) { await activeDispose().catch(() => undefined); activeDispose = null }

  // Orca validates panel answers and storage writes with zod `z.json()` over advanced-serialization IPC,
  // so an object holding `undefined` fails the call. Every panel-bound and storage-bound value crosses JSON sanitization.
  const panels = {
    handle: ((name: string, fn: (...a: unknown[]) => unknown) =>
      orca.panels.handle(name as never, (async (...a: unknown[]) => cloneJsonValue(await fn(...a))) as never)) as OrcaWorkerApi['panels']['handle'],
    post: ((event: string, payload?: unknown) =>
      orca.panels.post(event as never, cloneJsonValue(payload) as never)) as OrcaWorkerApi['panels']['post']
  }
  const storage: KeyValueStorage = {
    get: (key) => orca.storage.get(key),
    set: (key, value) => orca.storage.set(key, toStrictJson(value)),
    delete: (key) => orca.storage.delete(key),
    keys: () => orca.storage.keys()
  }

  const disposables: Disposable[] = []
  const now = testOverrides?.now ?? Date.now
  const log = (m: string): void => orca.log(m)
  let settings = parseGlobalSettings((await orca.settings.get()) as Record<string, unknown>)
  let pluginDirInfo: PluginDirInfo = UNRESOLVED_PLUGIN_DIR
  let registrationState: RegistrationSnapshot = { state: 'idle' }
  let registrationAbort: AbortController | null = null
  let callbackServer: LocalCallbackServer | null = null

  const store = new BridgeStore(storage)
  const draftStore = new PanelDraftStore(storage, { now, log })
  const dispatcher = testOverrides?.dispatcher ?? new OrcaWebhookDispatcher({ log })
  const registrationClient = testOverrides?.registrationClient ?? new AppRegistrationClient({ log, now })

  const updateStatusBar = (snap: BridgeSnapshot): void => {
    const { totalBots: total, connectedBots: connected } = snap.stats
    const hasErr = snap.bots.some((b) => b.connection.state === 'error')
    const hasConn = snap.bots.some((b) => b.connection.state === 'connecting')
    const text = total === 0 ? 'Feishu: No Bots' : connected > 0 ? `Feishu: ${connected}/${total}` : hasConn ? 'Feishu: Connecting' : hasErr ? 'Feishu: Error' : 'Feishu: Offline'
    const tone = total === 0 ? 'neutral' : connected === total ? 'success' : connected > 0 || hasConn ? 'warning' : hasErr ? 'danger' : 'neutral'
    void orca.host.call('statusBar.update', {
      id: 'feishu-bots-status', text, icon: 'bot', tone, tooltip: `${connected}/${total} Feishu bots online (click to reconnect)`
    }).catch(() => undefined)
  }

  const usageTracker =
    testOverrides && 'usageTracker' in testOverrides
      ? (testOverrides.usageTracker ?? null)
      : process.env.ORCA_FEISHU_BOTS_RUNTIME === 'none'
        ? null
        : new UsageTracker({ now, log })

  const manager = new BotManager({
    questions: process.env.ORCA_FEISHU_BOTS_RUNTIME === 'none' ? undefined : { reader: localItems(), storage,
      dispatcher: testOverrides?.dispatcher ?? new OrcaWebhookDispatcher({ retryDelaysMs: [0] }) },
    store, secrets: orca.secrets, dispatcher, getSettings: () => settings,
    clientFactory: testOverrides?.clientFactory, discoverLocalOrcaBots: testOverrides?.discoverLocalOrcaBots,
    usageTracker, identity: testOverrides?.identity ?? orcaCallerIdentity(), attachmentDirectory: testOverrides?.attachmentDirectory,
    startupUsageRefreshDelayMs: testOverrides?.startupUsageRefreshDelayMs,
    getRegistrationSnapshot: () => ({ ...registrationState }),
    getSetupSnapshot: () => ({ ...pluginDirInfo, callbackUrl: callbackServer?.getCallbackUrl() ?? undefined }),
    onSnapshotChanged: (snap) => { panels.post('bridge.snapshot', snap); updateStatusBar(snap) },
    onNotify: (title, body) => void orca.host.call('notifications.show', { title, body }).catch(() => undefined),
    now, log
  })

  const startCallbackServer = async (port: number): Promise<void> => {
    if (callbackServer) { await callbackServer.stop().catch(() => undefined); callbackServer = null }
    const server = new LocalCallbackServer({
      port, runtimeFilePath: resolveRuntimeFilePath(),
      activeEnabled: () => store.listBots().some((bot) => bot.enableActiveMessaging === true),
      outboundMessagesEnabled: () => store.listBots().some((bot) => bot.enableOutboundMessages === true),
      handlers: {
        onActive: (i) => manager.handleActive(i),
        onDecision: (id, ticket, data) => manager.registerDecision(id, ticket, data),
        onProgress: (i) => manager.handleBotProgress(i), onComplete: (i) => manager.handleBotComplete(i),
        onFail: (i) => manager.handleBotFail(i), onNotify: (i) => manager.handleBotNotify(i),
        onContext: (i) => manager.handleBotContext(i), onMessage: (i) => manager.handleBotMessage(i),
        onAttachments: (i) => manager.handleBotAttachments(i)
      },
      onActivity: () => void store.recordMcpSeen(now()).then(() => manager.emitSnapshot()).catch(() => undefined),
      log
    })
    await server.start()
    callbackServer = server
  }

  const cancelRegistration = (): RegistrationSnapshot => {
    if (registrationAbort) { registrationAbort.abort(); registrationAbort = null }
    if (registrationState.state === 'starting' || registrationState.state === 'waiting') {
      registrationState = { state: 'cancelled' }
      manager.emitSnapshot()
    }
    return { ...registrationState }
  }

  const setRegError = (err: unknown): RegistrationSnapshot => {
    registrationState = err instanceof AppRegistrationError && err.code === 'cancelled'
      ? { state: 'cancelled' } : { state: 'failed', error: errText(err) }
    manager.emitSnapshot()
    return { ...registrationState }
  }

  const startRegistration = async (input?: StartRegistrationInput): Promise<RegistrationSnapshot> => {
    cancelRegistration()
    const ctrl = new AbortController()
    registrationAbort = ctrl
    registrationState = { state: 'starting', targetBotId: input?.botId }
    manager.emitSnapshot()
    try {
      const targetBotName = input?.targetBot?.trim() || input?.name?.trim() || 'OrcaBot'
      const pending = await registrationClient.begin({
        addons: buildMinimalAddons(), appName: input?.name?.trim() || `${targetBotName} (Orca)`,
        appDescription: 'Orca Feishu Bots bridge assistant', source: 'orca-feishu-bots', signal: ctrl.signal,
        onStatus: (s) => {
          if (registrationAbort !== ctrl) return
          if (s.status === 'domain_switched') registrationState = { ...registrationState, brand: s.brand }
          else if (s.status === 'slow_down') registrationState = { ...registrationState, intervalMs: s.intervalMs }
          else return
          manager.emitSnapshot()
        }
      })
      registrationState = {
        state: 'waiting', targetBotId: input?.botId, verificationUrl: pending.verificationUrl,
        expiresAt: pending.expiresAt, intervalMs: pending.intervalMs, brand: 'feishu'
      }
      manager.emitSnapshot()

      void pending.waitForResult().then(async (result) => {
        if (registrationAbort !== ctrl) return
        registrationAbort = null
        const domain = openBaseForBrand(result.brand)
        const existing = input?.botId ? store.getBot(input.botId) : undefined
        const profile = existing
          ? await manager.updateBot({ botId: existing.id, appId: result.appId, appSecret: result.appSecret, domain }, { deferConnect: true })
          : await manager.createBot({
              name: input?.name?.trim() || targetBotName, appId: result.appId, appSecret: result.appSecret,
              domain, targetBot: targetBotName, webhookUrl: input?.webhookUrl?.trim() ?? '',
              ...(input?.reuseWebhookFromBot?.trim() ? { reuseWebhookFromBot: input.reuseWebhookFromBot.trim() } : {}),
              autoConnect: true
            }, { deferConnect: true })
        await manager.prebindOwner(profile.id, result.appId, result.openId, input?.copyOwnerFromBotId)
        if (profile.autoConnect && settings.autoConnect) await manager.connectBot(profile.id)
        registrationState = { state: 'succeeded', brand: result.brand, createdBotId: profile.id, createdAppId: result.appId }
        await draftStore.clear('add').catch(() => undefined)
        manager.emitSnapshot()
      }).catch((err) => { if (registrationAbort === ctrl) { registrationAbort = null; setRegError(err) } })
      return { ...registrationState }
    } catch (err) {
      if (registrationAbort === ctrl) registrationAbort = null
      return setRegError(err)
    }
  }

  const snapRpc = <K extends keyof import('orca').PluginRequests>(method: K, fn: (input: never) => Promise<unknown>): Disposable =>
    panels.handle(method, (async (input: never) => { await fn(input); return manager.getSnapshot() }) as never)

  disposables.push(
    panels.handle('bridge.getSnapshot', () => manager.getSnapshot()),
    snapRpc('orcaBots.refresh', () => manager.refreshLocalOrcaBots({ emit: true })),
    snapRpc('bot.create', (i) => manager.createBot(i)),
    snapRpc('bot.update', (i) => manager.updateBot(i)),
    snapRpc('bot.addRoute', (i) => manager.addBotRoute(i)),
    snapRpc('bot.removeRoute', (i) => manager.removeBotRoute(i)),
    snapRpc('bot.delete', ({ botId }: { botId: string }) => manager.deleteBot(botId)),
    snapRpc('bot.reconnect', (i?: { botId?: string }) => manager.reconnectAll(i?.botId)),
    snapRpc('bot.disconnect', ({ botId }: { botId: string }) => manager.disconnectBot(botId)),
    snapRpc('bot.refreshInfo', ({ botId }: { botId: string }) => manager.refreshBotInfo(botId)),
    snapRpc('owner.revoke', ({ botId }: { botId: string }) => manager.revokeOwnerPairing(botId)),
    snapRpc('owner.copyFrom', ({ fromBotId, toBotId }: { fromBotId: string; toBotId: string }) => manager.copyOwnerFromBot(fromBotId, toBotId)),
    snapRpc('owner.updateName', ({ botId, ownerName }: { botId: string; ownerName: string }) => manager.updateOwnerName(botId, ownerName)),
    panels.handle('owner.generateCode', async ({ botId }) => ({ ...(await manager.createPairingCode(botId)), snapshot: manager.getSnapshot() })),
    panels.handle('registration.start', (i) => startRegistration(i)),
    panels.handle('registration.cancel', () => cancelRegistration()),
    panels.handle('config.export', () => manager.exportConfig()),
    panels.handle('config.import', ({ json }) => manager.importConfig(json)),
    panels.handle('draft.get', () => draftStore.get()),
    panels.handle('draft.save', async (i) => { await draftStore.save(i); return { ok: true as const } }),
    panels.handle('draft.clear', async (i) => { await draftStore.clear(i?.scope); return { ok: true as const } }),
    panels.handle('requests.query', (i) => manager.queryRequests(i)),
    panels.handle('usage.report', (i) => manager.getUsageReport(i)),
    panels.handle('usage.refresh', (i) => manager.refreshUsage(i)),
    panels.handle('settings.setUsageAttribution', async ({ enabled }) => {
      const nextEnabled = Boolean(enabled)
      await orca.settings.set('enableUsageAttribution', nextEnabled)
      const changed = settings.enableUsageAttribution !== nextEnabled
      settings = { ...settings, enableUsageAttribution: nextEnabled }
      if (changed) manager.syncUsageAttributionSetting()
      manager.emitSnapshot({ immediate: true })
      return manager.getSnapshot()
    }),
    panels.handle('settings.changeRelay', input => manager.changeRelay(input)),
    panels.handle('settings.setGroupRelay', async (input) => {
      const next: GlobalSettings = { ...settings }
      if (typeof input.enabled === 'boolean') {
        await orca.settings.set('enableGroupRelay', input.enabled)
        next.enableGroupRelay = input.enabled
      }
      if (typeof input.maxRounds === 'number' && Number.isFinite(input.maxRounds)) {
        const clamped = Math.max(MIN_GROUP_RELAY_MAX_ROUNDS, Math.min(HARD_MAX_GROUP_RELAY_ROUNDS, Math.round(input.maxRounds)))
        await orca.settings.set('groupRelayMaxRounds', clamped)
        next.groupRelayMaxRounds = clamped
      }
      settings = next
      manager.emitSnapshot({ immediate: true })
      return manager.getSnapshot()
    }),
    panels.handle('conversation.get', ({ requestId }) => manager.getConversation(requestId)),
    panels.handle('conversation.localContext', ({ requestId }) => manager.getLocalContext(requestId)),
    panels.handle('bot.openWorkspace', async ({ targetBot }) => {
      const name = targetBot.trim().toLowerCase()
      const bot = manager.getSnapshot().localOrcaBots.find((b) => b.name.toLowerCase() === name)
      if (!bot) return { opened: false, reason: `本机 ~/.orca/bots 下没有「${targetBot}」` }
      try {
        const { workspaces } = (await orca.host.call('workspace.list')) as { workspaces: { id: string; kind: string; path: string }[] }
        const ws = findBotHomeWorkspace(workspaces, bot.dirName)
        if (!ws) return { opened: false, reason: `Orca 中未找到「${bot.name}」的工作区` }
        await orca.host.call('workspace.open', { workspaceId: ws.id })
        return { opened: true }
      } catch (err) {
        return { opened: false, reason: `无法打开工作区：${errText(err)}` }
      }
    }),
    panels.handle('history.stats', () => manager.getStorageStats()),
    panels.handle('history.compact', () => manager.compactHistory()),
    panels.handle('history.prune', ({ retention }) => manager.pruneHistory(retention)),
    panels.handle('history.clear', () => manager.clearHistoryAndStats()),
    snapRpc('memberRejections.clear', () => manager.clearMemberRejections()),
    orca.commands.register('feishu-bots.reconnect', async () => {
      await manager.reconnectAll()
      const s = manager.getSnapshot().stats
      return `Feishu Bots: ${s.connectedBots}/${s.totalBots} online`
    }),
    orca.commands.register('feishu-bots.generate-pairing-code', async (args) => {
      const botId = typeof args === 'object' && args !== null && 'botId' in args && typeof (args as { botId?: unknown }).botId === 'string'
        ? (args as { botId: string }).botId : store.listBots()[0]?.id
      return botId ? `Pairing code (valid 10m): /pair ${(await manager.createPairingCode(botId)).code}` : 'No Feishu bots configured yet.'
    }),
    orca.commands.register('feishu-bots.status', () => {
      const s = manager.getSnapshot().stats
      return `${s.connectedBots}/${s.totalBots} bots online · ${s.inFlight} in-flight · ${s.completed} completed`
    }),
    orca.commands.register('feishu-bots.migrate-attachments', async () => {
      const apply = (await orca.settings.get() as Record<string, unknown>).applyAttachmentMigration === true
      const r = await manager.migrateAttachments(apply)
      return `附件迁移${apply ? '' : '预演（未改动文件）'}：${apply ? '已迁移' : '可迁移'} ${r.owned}；原地保留：进行中 ${r.active}，归属不唯一 ${r.ambiguous}，无请求记录 ${r.unrecorded}，目标已存在 ${r.conflict}，失败 ${r.failed}。` +
        (apply ? '' : '要实际迁移，请在插件设置中开启 applyAttachmentMigration 后重新运行。') +
        '保留项的确认方法：在原机器人会话中对原请求重新调用 att，成功即归它；其余 7 天到期后自动清理。'
    }),
    orca.settings.onDidChange(async () => {
      const next = parseGlobalSettings((await orca.settings.get()) as Record<string, unknown>)
      const portChanged = next.callbackPort !== settings.callbackPort
      const usageChanged = next.enableUsageAttribution !== settings.enableUsageAttribution
      if (!settings.autoConnect && next.autoConnect) await manager.resetNeedsYouSince()
      settings = next
      if (portChanged) await startCallbackServer(settings.callbackPort).catch((err) => log(`callback server restart failed: ${errText(err)}`))
      if (usageChanged) manager.syncUsageAttributionSetting()
      manager.emitSnapshot()
    })
  )

  pluginDirInfo = await resolvePluginDir({ moduleUrl: currentModuleUrl(), cwd: process.cwd() })
  const stableMcpTarget = resolveMcpBridgeTargetPath()
  if (pluginDirInfo.mcpBridgePath && stableMcpTarget) {
    try {
      const syncedPath = await syncStableMcpBridge(pluginDirInfo.mcpBridgePath, stableMcpTarget)
      pluginDirInfo = { ...pluginDirInfo, mcpBridgePath: syncedPath }
    } catch (err) {
      log(`stable mcp-bridge sync skipped: ${errText(err)}`)
    }
  }
  await startCallbackServer(settings.callbackPort).catch((err) => log(`callback server start failed: ${errText(err)}`))
  await draftStore.load()
  await manager.initialize()

  const timeoutSweepTimer = unrefTimer(setInterval(() => {
    void manager.sweepTimeouts().catch((err) => log(`periodic timeout sweep failed: ${errText(err)}`))
  }, TIMEOUT_SWEEP_INTERVAL_MS))

  activeDispose = async () => {
    clearInterval(timeoutSweepTimer)
    cancelRegistration()
    for (const d of disposables) d.dispose()
    if (callbackServer) { await callbackServer.stop().catch(() => undefined); callbackServer = null }
    await manager.dispose()
  }
}

export async function deactivate(): Promise<void> {
  if (!activeDispose) return
  const fn = activeDispose
  activeDispose = null
  await fn()
}
