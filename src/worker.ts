// Thin trusted-worker assembly layer for Orca Feishu Bots (`feishu-bots`).
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { defaultRuntimeDescriptorPath, LocalCallbackServer } from './bridge/callback-server'
import { BotManager, type FeishuClientFactory } from './core/bot-manager'
import { PanelDraftStore } from './core/draft-store'
import { currentModuleUrl, resolvePluginDir, UNRESOLVED_PLUGIN_DIR, type PluginDirInfo } from './core/setup-guide'
import { BridgeStore } from './core/store'
import { OrcaWebhookDispatcher, type BotDispatcher } from './core/webhook'
import {
  AppRegistrationClient,
  AppRegistrationError,
  buildMinimalAddons,
  openBaseForBrand
} from './feishu/registration'
import './protocol'
import type { StartRegistrationInput } from './protocol'
import {
  DEFAULT_GLOBAL_SETTINGS,
  type BridgeSnapshot,
  type GlobalSettings,
  type LocalOrcaBot,
  type RegistrationSnapshot
} from './types'

export interface WorkerTestOverrides {
  clientFactory?: FeishuClientFactory
  dispatcher?: BotDispatcher
  registrationClient?: AppRegistrationClient
  discoverLocalOrcaBots?: () => Promise<LocalOrcaBot[]>
  runtimeFilePath?: string | null
  now?: () => number
}

const TIMEOUT_SWEEP_INTERVAL_MS = 60_000

let activeDispose: (() => Promise<void>) | null = null
let testOverrides: WorkerTestOverrides | null = null

export function setWorkerTestOverrides(overrides: WorkerTestOverrides | null): void {
  testOverrides = overrides
}

function parseGlobalSettings(raw: Record<string, unknown>): GlobalSettings {
  const port = typeof raw.callbackPort === 'number' && Number.isInteger(raw.callbackPort)
    ? Math.max(0, Math.min(65535, raw.callbackPort))
    : DEFAULT_GLOBAL_SETTINGS.callbackPort
  const timeoutSec = typeof raw.requestTimeoutSec === 'number' && Number.isFinite(raw.requestTimeoutSec)
    ? Math.max(5, Math.min(3600, Math.round(raw.requestTimeoutSec)))
    : DEFAULT_GLOBAL_SETTINGS.requestTimeoutSec
  const autoConnect = typeof raw.autoConnect === 'boolean' ? raw.autoConnect : DEFAULT_GLOBAL_SETTINGS.autoConnect
  return { callbackPort: port, requestTimeoutSec: timeoutSec, autoConnect }
}

function resolveRuntimeFilePath(): string | null {
  if (testOverrides && 'runtimeFilePath' in testOverrides) {
    return testOverrides.runtimeFilePath ?? null
  }
  const envPath = process.env.ORCA_FEISHU_BOTS_RUNTIME
  if (envPath === 'none') return null
  return envPath?.trim() || defaultRuntimeDescriptorPath()
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  if (activeDispose) {
    await activeDispose().catch(() => undefined)
    activeDispose = null
  }

  const disposables: Disposable[] = []
  const now = testOverrides?.now ?? (() => Date.now())
  let settings = parseGlobalSettings((await orca.settings.get()) as Record<string, unknown>)
  let pluginDirInfo: PluginDirInfo = UNRESOLVED_PLUGIN_DIR
  let registrationState: RegistrationSnapshot = { state: 'idle' }
  let registrationAbort: AbortController | null = null
  let callbackServer: LocalCallbackServer | null = null

  const store = new BridgeStore(orca.storage)
  const draftStore = new PanelDraftStore(orca.storage, { now, log: (m) => orca.log(m) })
  const dispatcher = testOverrides?.dispatcher ?? new OrcaWebhookDispatcher({ log: (m) => orca.log(m) })
  const registrationClient =
    testOverrides?.registrationClient ?? new AppRegistrationClient({ log: (m) => orca.log(m), now })

  const updateStatusBar = (snap: BridgeSnapshot): void => {
    const total = snap.stats.totalBots
    const connected = snap.stats.connectedBots
    const hasError = snap.bots.some((b) => b.connection.state === 'error')
    const hasConnecting = snap.bots.some((b) => b.connection.state === 'connecting')
    const text =
      total === 0
        ? 'Feishu: No Bots'
        : connected === total
          ? `Feishu: ${connected}/${total}`
          : connected > 0
            ? `Feishu: ${connected}/${total}`
            : hasConnecting
              ? 'Feishu: Connecting'
              : hasError
                ? 'Feishu: Error'
                : 'Feishu: Offline'
    const tone: 'neutral' | 'success' | 'warning' | 'danger' =
      total === 0
        ? 'neutral'
        : connected === total
          ? 'success'
          : connected > 0 || hasConnecting
            ? 'warning'
            : hasError
              ? 'danger'
              : 'neutral'
    void orca.host
      .call('statusBar.update', {
        id: 'feishu-bots-status',
        text,
        icon: 'bot',
        tone,
        tooltip: `${connected}/${total} Feishu bots online (click to reconnect)`
      })
      .catch(() => undefined)
  }

  const manager = new BotManager({
    store,
    secrets: orca.secrets,
    dispatcher,
    getSettings: () => settings,
    clientFactory: testOverrides?.clientFactory,
    discoverLocalOrcaBots: testOverrides?.discoverLocalOrcaBots,
    getRegistrationSnapshot: () => ({ ...registrationState }),
    getSetupSnapshot: () => ({
      ...pluginDirInfo,
      callbackUrl: callbackServer?.getCallbackUrl() ?? undefined
    }),
    onSnapshotChanged: (snap) => {
      orca.panels.post('bridge.snapshot', snap)
      updateStatusBar(snap)
    },
    onNotify: (title, body) => {
      void orca.host.call('notifications.show', { title, body }).catch(() => undefined)
    },
    now,
    log: (m) => orca.log(m)
  })

  const startCallbackServer = async (port: number): Promise<void> => {
    if (callbackServer) {
      await callbackServer.stop().catch(() => undefined)
      callbackServer = null
    }
    const server = new LocalCallbackServer({
      port,
      runtimeFilePath: resolveRuntimeFilePath(),
      handlers: {
        onProgress: (input) => manager.handleBotProgress(input),
        onComplete: (input) => manager.handleBotComplete(input),
        onFail: (input) => manager.handleBotFail(input),
        onNotify: (input) => manager.handleBotNotify(input)
      },
      onActivity: () => {
        void store
          .recordMcpSeen(now())
          .then(() => manager.emitSnapshot())
          .catch(() => undefined)
      },
      log: (m) => orca.log(m)
    })
    await server.start()
    callbackServer = server
  }

  const cancelRegistration = (): RegistrationSnapshot => {
    if (registrationAbort) {
      registrationAbort.abort()
      registrationAbort = null
    }
    if (registrationState.state === 'starting' || registrationState.state === 'waiting') {
      registrationState = { state: 'cancelled' }
      manager.emitSnapshot()
    }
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
        addons: buildMinimalAddons(),
        appName: input?.name?.trim() || `${targetBotName} (Orca)`,
        appDescription: 'Orca Feishu Bots bridge assistant',
        source: 'orca-feishu-bots',
        signal: ctrl.signal,
        onStatus: (status) => {
          if (registrationAbort !== ctrl) return
          if (status.status === 'domain_switched') {
            registrationState = { ...registrationState, brand: status.brand }
            manager.emitSnapshot()
          } else if (status.status === 'slow_down') {
            registrationState = { ...registrationState, intervalMs: status.intervalMs }
            manager.emitSnapshot()
          }
        }
      })

      registrationState = {
        state: 'waiting',
        targetBotId: input?.botId,
        verificationUrl: pending.verificationUrl,
        expiresAt: pending.expiresAt,
        intervalMs: pending.intervalMs,
        brand: 'feishu'
      }
      manager.emitSnapshot()

      void pending
        .waitForResult()
        .then(async (result) => {
          if (registrationAbort !== ctrl) return
          registrationAbort = null
          const domain = openBaseForBrand(result.brand)
          let botId: string
          let shouldConnect = false
          if (input?.botId && store.getBot(input.botId)) {
            const updated = await manager.updateBot(
              {
                botId: input.botId,
                appId: result.appId,
                appSecret: result.appSecret,
                domain
              },
              { deferConnect: true }
            )
            botId = input.botId
            shouldConnect = updated.autoConnect && settings.autoConnect
          } else {
            const created = await manager.createBot(
              {
                name: input?.name?.trim() || targetBotName,
                appId: result.appId,
                appSecret: result.appSecret,
                domain,
                targetBot: targetBotName,
                webhookUrl: input?.webhookUrl?.trim() ?? '',
                ...(input?.reuseWebhookFromBot?.trim()
                  ? { reuseWebhookFromBot: input.reuseWebhookFromBot.trim() }
                  : {}),
                autoConnect: true
              },
              { deferConnect: true }
            )
            botId = created.id
            shouldConnect = created.autoConnect && settings.autoConnect
          }
          await manager.prebindOwner(botId, result.appId, result.openId, input?.copyOwnerFromBotId)
          if (shouldConnect) {
            await manager.connectBot(botId)
          }
          registrationState = {
            state: 'succeeded',
            brand: result.brand,
            createdBotId: botId,
            createdAppId: result.appId
          }
          await draftStore.clear('add').catch(() => undefined)
          manager.emitSnapshot()
        })
        .catch((err) => {
          if (registrationAbort !== ctrl) return
          registrationAbort = null
          if (err instanceof AppRegistrationError && err.code === 'cancelled') {
            registrationState = { state: 'cancelled' }
          } else {
            registrationState = {
              state: 'failed',
              error: err instanceof Error ? err.message : String(err)
            }
          }
          manager.emitSnapshot()
        })

      return { ...registrationState }
    } catch (err) {
      if (registrationAbort === ctrl) registrationAbort = null
      registrationState =
        err instanceof AppRegistrationError && err.code === 'cancelled'
          ? { state: 'cancelled' }
          : { state: 'failed', error: err instanceof Error ? err.message : String(err) }
      manager.emitSnapshot()
      return { ...registrationState }
    }
  }

  // Register panel RPC handlers.
  disposables.push(
    orca.panels.handle('bridge.getSnapshot', () => manager.getSnapshot()),
    orca.panels.handle('orcaBots.refresh', async () => {
      await manager.refreshLocalOrcaBots({ emit: true })
      return manager.getSnapshot()
    }),
    orca.panels.handle('bot.create', async (input) => {
      await manager.createBot(input)
      return manager.getSnapshot()
    }),
    orca.panels.handle('bot.update', async (input) => {
      await manager.updateBot(input)
      return manager.getSnapshot()
    }),
    orca.panels.handle('bot.addRoute', async (input) => {
      await manager.addBotRoute(input)
      return manager.getSnapshot()
    }),
    orca.panels.handle('bot.removeRoute', async (input) => {
      await manager.removeBotRoute(input)
      return manager.getSnapshot()
    }),
    orca.panels.handle('bot.delete', async ({ botId }) => {
      await manager.deleteBot(botId)
      return manager.getSnapshot()
    }),
    orca.panels.handle('bot.reconnect', async (input) => {
      await manager.reconnectAll(input?.botId)
      return manager.getSnapshot()
    }),
    orca.panels.handle('bot.disconnect', async ({ botId }) => {
      await manager.disconnectBot(botId)
      return manager.getSnapshot()
    }),
    orca.panels.handle('bot.refreshInfo', async ({ botId }) => {
      await manager.refreshBotInfo(botId)
      return manager.getSnapshot()
    }),
    orca.panels.handle('owner.generateCode', async ({ botId }) => {
      const { code, expiresAt } = await manager.createPairingCode(botId)
      return { code, expiresAt, snapshot: manager.getSnapshot() }
    }),
    orca.panels.handle('owner.revoke', async ({ botId }) => {
      await manager.revokeOwnerPairing(botId)
      return manager.getSnapshot()
    }),
    orca.panels.handle('owner.copyFrom', async ({ fromBotId, toBotId }) => {
      await manager.copyOwnerFromBot(fromBotId, toBotId)
      return manager.getSnapshot()
    }),
    orca.panels.handle('owner.updateName', async ({ botId, ownerName }) => {
      await manager.updateOwnerName(botId, ownerName)
      return manager.getSnapshot()
    }),
    orca.panels.handle('registration.start', (input) => startRegistration(input)),
    orca.panels.handle('registration.cancel', () => cancelRegistration()),
    orca.panels.handle('config.export', () => manager.exportConfig()),
    orca.panels.handle('config.import', ({ json }) => manager.importConfig(json)),
    orca.panels.handle('draft.get', () => draftStore.get()),
    orca.panels.handle('draft.save', async (input) => {
      await draftStore.save(input)
      return { ok: true as const }
    }),
    orca.panels.handle('draft.clear', async (input) => {
      await draftStore.clear(input?.scope)
      return { ok: true as const }
    })
  )

  // Register palette & status-bar commands.
  disposables.push(
    orca.commands.register('feishu-bots.reconnect', async () => {
      await manager.reconnectAll()
      const snap = manager.getSnapshot()
      return `Feishu Bots: ${snap.stats.connectedBots}/${snap.stats.totalBots} online`
    }),
    orca.commands.register('feishu-bots.generate-pairing-code', async (args) => {
      const botIdArg =
        typeof args === 'object' && args !== null && 'botId' in args && typeof (args as { botId?: unknown }).botId === 'string'
          ? (args as { botId: string }).botId
          : store.listBots()[0]?.id
      if (!botIdArg) return 'No Feishu bots configured yet.'
      const { code } = await manager.createPairingCode(botIdArg)
      return `Pairing code (valid 10m): /pair ${code}`
    }),
    orca.commands.register('feishu-bots.status', () => {
      const snap = manager.getSnapshot()
      return `${snap.stats.connectedBots}/${snap.stats.totalBots} bots online · ${snap.stats.inFlight} in-flight · ${snap.stats.completed} completed`
    })
  )

  // React to global settings changes.
  disposables.push(
    orca.settings.onDidChange(async () => {
      const next = parseGlobalSettings((await orca.settings.get()) as Record<string, unknown>)
      const portChanged = next.callbackPort !== settings.callbackPort
      settings = next
      if (portChanged) {
        await startCallbackServer(settings.callbackPort).catch((err) => {
          orca.log(`callback server restart failed: ${err instanceof Error ? err.message : String(err)}`)
        })
      }
      manager.emitSnapshot()
    })
  )

  pluginDirInfo = await resolvePluginDir({ moduleUrl: currentModuleUrl(), cwd: process.cwd() })
  await startCallbackServer(settings.callbackPort).catch((err) => {
    orca.log(`callback server start failed: ${err instanceof Error ? err.message : String(err)}`)
  })
  await draftStore.load()
  await manager.initialize()

  const timeoutSweepTimer = setInterval(() => {
    void manager.sweepTimeouts().catch((err) => {
      orca.log(`periodic timeout sweep failed: ${err instanceof Error ? err.message : String(err)}`)
    })
  }, TIMEOUT_SWEEP_INTERVAL_MS)
  const maybeUnrefSweep = timeoutSweepTimer as unknown as { unref?: () => void }
  maybeUnrefSweep.unref?.()

  activeDispose = async () => {
    clearInterval(timeoutSweepTimer)
    cancelRegistration()
    for (const d of disposables) d.dispose()
    if (callbackServer) {
      await callbackServer.stop().catch(() => undefined)
      callbackServer = null
    }
    await manager.dispose()
  }
}

export async function deactivate(): Promise<void> {
  if (activeDispose) {
    const fn = activeDispose
    activeDispose = null
    await fn()
  }
}
