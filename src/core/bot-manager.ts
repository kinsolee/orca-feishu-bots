// Multi-bot concurrent runtime manager: owns per-bot WebSocket clients, secrets, CRUD,
// owner pairing management, and delegates incoming/callback execution to RequestEngine.
import { randomUUID } from 'node:crypto'
import { normalizeAttachmentLookback } from '../feishu/attachments'
import { normalizeGroupAccess, normalizeMemberRejection, pruneGroupAccess } from './member-access'
import type { CallbackOutcome } from '../bridge/callback-server'
import type { FeishuClient, FeishuIncomingMessage } from '../feishu/types'
import { FeishuWsClient } from '../feishu/ws-client'
import type { AddBotRouteInput, CreateBotInput, RemoveBotRouteInput, UpdateBotInput } from '../protocol'
import {
  DEFAULT_SESSION_MODE,
  FEISHU_OPEN_DOMAIN,
  secretKeyForBot,
  assertValidNeedsYouMode,
  needsYouSettings,
  resolveNeedsYouMode,
  type BotConnectionSnapshot,
  type BotCoreFields,
  type BotProfile,
  type BridgeSnapshot,
  type ConfigExportResult,
  type ConfigImportResult,
  type ConversationDetail,
  type GlobalSettings,
  type HistoryMaintenanceResult,
  type HistoryPruneRetention,
  type LocalOrcaBot,
  type LocalSessionContext,
  type RegistrationSnapshot,
  type RequestQueryInput,
  type RequestQueryResult,
  type SetupSnapshot,
  type StorageStats,
  type UsageRefreshResult,
  type UsageReportInput,
  type UsageReportResult
} from '../types'
import { buildConfigBackup, parseAndValidateConfigBackup, serializeConfigBackup, type ValidatedImportBot } from './config-backup'
import { handleActive } from './active-messaging'
import { buildBotScope, generatePairingCode, parseAllowedChatIds } from './guard'
import { normalizeFileRoots, type OutboundMessageInput } from './outbound-message'
import { discoverLocalOrcaBots } from './orca-bots'
import { repriceUsage } from './pricing'
import { NeedsYou, type QuestionOptions } from './needs-you'
import { RequestEngine, type IncomingResult } from './request-engine'
import { findSavedWebhookUrlForOrcaBot, isValidBotName, parseExtraBotRoutes, serializeExtraBotRoutes } from './routes'
import { buildBridgeSnapshot, offlineStatus } from './snapshot'
import type { BridgeStore } from './store'
import { buildUsageReport, queryRequests, toRequestSummary } from './usage-rollup'
import type { UsageTracker } from './usage-tracker'
import { createKeyedSerialQueue, errText, unrefTimer } from './utils'
import type { BotDispatcher } from './webhook'

export type { IncomingResult } from './request-engine'

const IDLE_REGISTRATION: RegistrationSnapshot = { state: 'idle' }
const UNRESOLVED_SETUP: SetupSnapshot = { pluginDir: null, mcpBridgePath: null, pluginDirSource: 'unresolved' }
const INVALID_TARGET_BOT_MSG = '绑定 Orca Bot 名称格式无效（不能为空、不能以 # 开头、不能包含 = 或换行符）'
const STARTUP_USAGE_REFRESH_DELAY_MS = 1_500
const CONVERSATION_MAX_ITEMS = 50
const STALE_FAILED_RETRY_SKIP_MS = 15 * 60_000
const STALE_PENDING_RETRY_SKIP_MS = 30 * 60_000
const PENDING_RECHECK_GRACE_MS = 2 * 60_000

export interface SecretStore {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}
export type FeishuClientFactory = (bot: BotProfile, appSecret: string) => FeishuClient
export interface BotManagerOptions {
  store: BridgeStore; secrets: SecretStore; dispatcher: BotDispatcher; getSettings: () => GlobalSettings
  clientFactory?: FeishuClientFactory; discoverLocalOrcaBots?: () => Promise<LocalOrcaBot[]>
  usageTracker?: UsageTracker | null; startupUsageRefreshDelayMs?: number
  getRegistrationSnapshot?: () => RegistrationSnapshot; getSetupSnapshot?: () => SetupSnapshot
  onSnapshotChanged?: (snapshot: BridgeSnapshot) => void; onNotify?: (title: string, body: string) => void
  now?: () => number; log?: (msg: string) => void
  questions?: QuestionOptions
  attachmentDirectory?: string
}
interface BotRuntime { scope: string; client: FeishuClient; status: BotConnectionSnapshot }

const normalizeDomain = (raw: string | undefined, fb = FEISHU_OPEN_DOMAIN): string =>
  (raw?.trim() || fb).replace(/\/+$/, '') || fb

const assertValidTargetBot = (name: string, msg = INVALID_TARGET_BOT_MSG): void => {
  if (!name || name.length > 80 || !isValidBotName(name)) throw new Error(msg)
}

const normalizeOptionalWebhookUrl = (raw: string | undefined, label: string): string => {
  const clean = raw?.trim() ?? ''
  if (!clean) return ''
  if (/[\r\n]/.test(clean) || clean.length > 2048) throw new Error(`${label} Webhook URL 格式无效`)
  let parsed: URL
  try { parsed = new URL(clean) } catch { throw new Error(`${label} Webhook URL 格式无效（必须为 http:// 或 https:// 链接）`) }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.host) {
    throw new Error(`${label} Webhook URL 协议无效（仅支持 http:// 或 https://）`)
  }
  return clean
}

export class BotManager {
  private readonly store: BridgeStore
  private readonly secrets: SecretStore
  private readonly getSettings: () => GlobalSettings
  private readonly clientFactory: FeishuClientFactory
  private readonly discoverOrcaBotsImpl: () => Promise<LocalOrcaBot[]>
  private readonly usageTracker: UsageTracker | null
  private readonly startupUsageRefreshDelayMs: number
  private readonly getRegistrationSnapshot: () => RegistrationSnapshot
  private readonly getSetupSnapshot: () => SetupSnapshot
  private readonly onSnapshotChanged?: (snapshot: BridgeSnapshot) => void
  private readonly now: () => number
  private readonly log: (msg: string) => void

  private readonly runtimes = new Map<string, BotRuntime>()
  private readonly secretPresence = new Map<string, boolean>()
  private readonly connectGeneration = new Map<string, number>()
  private readonly serializeGuard = createKeyedSerialQueue()
  private readonly withBotLifecycleLock = createKeyedSerialQueue()
  private readonly startupConnectPromises = new Set<Promise<void>>()
  private readonly attributingIds = new Set<string>()
  private localOrcaBots: LocalOrcaBot[] = []
  private readonly questions?: NeedsYou
  private readonly engine: RequestEngine
  private disposed = false
  private usageGeneration = 0
  private snapshotTimer: ReturnType<typeof setTimeout> | null = null
  private startupUsageTimer: ReturnType<typeof setTimeout> | null = null
  private lastSnapshotEmitAt = 0
  private readonly snapshotThrottleMs = 40

  constructor(opts: BotManagerOptions) {
    this.store = opts.store; this.secrets = opts.secrets; this.getSettings = opts.getSettings
    this.discoverOrcaBotsImpl = opts.discoverLocalOrcaBots ?? (() => discoverLocalOrcaBots())
    this.usageTracker = opts.usageTracker ?? null
    this.startupUsageRefreshDelayMs = Math.max(0, opts.startupUsageRefreshDelayMs ?? STARTUP_USAGE_REFRESH_DELAY_MS)
    this.getRegistrationSnapshot = opts.getRegistrationSnapshot ?? (() => IDLE_REGISTRATION)
    this.getSetupSnapshot = opts.getSetupSnapshot ?? (() => UNRESOLVED_SETUP)
    this.onSnapshotChanged = opts.onSnapshotChanged; this.now = opts.now ?? Date.now; this.log = opts.log ?? (() => undefined)
    this.clientFactory = opts.clientFactory ?? ((bot, appSecret) => new FeishuWsClient({ appId: bot.appId, appSecret, domain: bot.domain, log: this.log }))
    this.engine = new RequestEngine({
      decisionCards: () => this.questions,
      checkDecision: (id, ref) => this.questions?.verify(id, ref) ?? Promise.resolve(false),
      store: this.store, dispatcher: opts.dispatcher, getSettings: this.getSettings,
      getClient: (id) => this.runtimes.get(id)?.client ?? null,
      updateClientStatus: (id, status) => { const rt = this.runtimes.get(id); if (rt) rt.status = status },
      serializeGuard: (botId, fn) => this.serializeGuard(botId, fn), emitSnapshot: () => this.emitSnapshot(),
      onRequestSettled: (requestId) => this.scheduleUsageAttribution(requestId),
      onNotify: opts.onNotify, now: this.now, log: this.log, attachmentDirectory: opts.attachmentDirectory
    })
    if (opts.questions) this.questions = new NeedsYou({
      relay: this.engine.reliable,
      now: this.now, ...opts.questions, store: this.store, log: this.log,
      client: id => this.getSettings().autoConnect ? this.scopedClient(this.store.getBot(id)) : undefined
    })
  }

  async initialize(): Promise<void> {
    await this.store.load()
    const bots = this.store.listBots()
    await Promise.all(bots.map((bot) => this.refreshSecretPresence(bot.id)))
    await this.engine.reliable.ledger.load()
    this.questions?.start()
    await this.engine.reconcileTimers()
    await this.refreshLocalOrcaBots({ emit: false })
    if (this.disposed) return
    this.emitSnapshot({ immediate: true })
    if (this.getSettings().autoConnect) {
      for (const b of bots) {
        if (!b.autoConnect || !this.secretPresence.get(b.id)) continue
        const task = this.connectBot(b.id)
          .catch((err) => this.log(`startup connectBot(${b.id}) failed: ${errText(err)}`))
          .finally(() => { this.startupConnectPromises.delete(task) })
        this.startupConnectPromises.add(task)
      }
    }
    if (this.usageTracker && this.isUsageAttributionEnabled()) {
      // Defer background attribution slightly so startup WS connect & panel paint stay responsive.
      this.scheduleStartupUsageRefresh()
    }
  }

  // Called before exposing the new global setting, so no scan can use the old cutoff.
  async resetNeedsYouSince(): Promise<void> {
    if (!this.questions) return
    const since = this.now()
    for (const { id } of this.store.listBots()) {
      await this.withBotLifecycleLock(id, async () => {
        const bot = this.store.getBot(id)
        if (bot?.autoConnect && bot.enableNeedsYou) await this.store.saveBot({ ...bot, needsYouSince: since })
      })
    }
  }

  async waitForStartupConnects(): Promise<void> {
    if (this.startupConnectPromises.size === 0) return
    await Promise.allSettled(Array.from(this.startupConnectPromises))
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.usageGeneration++
    if (this.snapshotTimer) { clearTimeout(this.snapshotTimer); this.snapshotTimer = null }
    this.cancelStartupUsageTimer()
    for (const id of new Set([...this.runtimes.keys(), ...this.connectGeneration.keys(), ...this.store.listBots().map((b) => b.id)])) {
      this.bumpBotGeneration(id)
    }
    this.engine.dispose()
    await this.questions?.stop()
    const stops = Array.from(this.runtimes.values()).map((rt) => rt.client.stop().catch(() => undefined))
    this.runtimes.clear()
    await Promise.allSettled(stops)
    await this.store.flush().catch(() => undefined)
  }

  hasActiveTimer = (requestId: string): boolean => this.engine.hasActiveTimer(requestId)
  hasLazyContext = (requestId: string): boolean => this.engine.hasLazyContext(requestId)
  lazyContextCount = (): number => this.engine.lazyContextCount()
  hasRuntime = (botId: string): boolean => this.runtimes.has(botId)
  hasPendingStartupUsageTimer = (): boolean => this.startupUsageTimer !== null

  private scopedClient(bot: BotProfile | undefined): FeishuClient | undefined {
    if (!bot) return
    const runtime = this.runtimes.get(bot.id)
    return runtime?.scope === buildBotScope(bot.domain, bot.id, bot.appId) ? runtime.client : undefined
  }

  /** Reacts to runtime `enableUsageAttribution` setting changes by cancelling pending timers and invalidating in-flight scans. */
  syncUsageAttributionSetting(): void {
    this.usageGeneration++
    if (!this.isUsageAttributionEnabled()) {
      this.cancelStartupUsageTimer()
      this.usageTracker?.clearCache()
    }
  }

  private isUsageAttributionEnabled(): boolean {
    return this.getSettings().enableUsageAttribution !== false
  }

  private cancelStartupUsageTimer(): void {
    if (this.startupUsageTimer) {
      clearTimeout(this.startupUsageTimer)
      this.startupUsageTimer = null
    }
  }

  private scheduleStartupUsageRefresh(): void {
    this.cancelStartupUsageTimer()
    if (!this.usageTracker || this.disposed || !this.isUsageAttributionEnabled()) return
    const gen = this.usageGeneration
    this.startupUsageTimer = unrefTimer(setTimeout(() => {
      this.startupUsageTimer = null
      if (this.disposed || !this.isUsageAttributionEnabled() || this.usageGeneration !== gen) return
      void this.refreshUsageInternal({ windowHours: 24, isStartup: true })
        .catch((err) => this.log(`startup usage refresh skipped: ${errText(err)}`))
    }, this.startupUsageRefreshDelayMs))
  }

  async refreshLocalOrcaBots(options?: { emit?: boolean }): Promise<LocalOrcaBot[]> {
    try { this.localOrcaBots = await this.discoverOrcaBotsImpl() }
    catch (err) { this.log(`local Orca bots discovery skipped: ${errText(err)}`) }
    if (options?.emit !== false) this.emitSnapshot({ immediate: true })
    return [...this.localOrcaBots]
  }

  private requireBot(botId: string): BotProfile {
    const bot = this.store.getBot(botId)
    if (!bot) throw new Error(`机器人不存在: ${botId}`)
    return bot
  }

  private async refreshSecretPresence(botId: string): Promise<string | undefined> {
    const secret = (await this.secrets.get(secretKeyForBot(botId)))?.trim() || undefined
    this.secretPresence.set(botId, Boolean(secret))
    return secret
  }

  private resolveSavedWebhook(reuseName: string, required: boolean): string {
    const clean = reuseName.trim()
    if (!clean) return ''
    const saved = findSavedWebhookUrlForOrcaBot(this.store.listBots(), clean)
    if (!saved && required) throw new Error(`未找到「${clean}」已保存的 Webhook URL，请手动填写`)
    return saved ?? ''
  }

  private configureNeedsYou(profile: BotProfile, input: Pick<BotCoreFields, 'needsYouMode' | 'enableNeedsYou'>, existing?: BotProfile) {
    if (input.needsYouMode === undefined && input.enableNeedsYou === undefined) return
    const mode = profile.autoConnect ? resolveNeedsYouMode(input) : 'off'
    Object.assign(profile, needsYouSettings(mode))
    if (mode !== 'off') {
      profile.needsYouSince = existing?.autoConnect && resolveNeedsYouMode(existing) !== 'off' && existing.needsYouSince || profile.updatedAt
    }
  }

  private makeProfile = (fields: BotCoreFields, now: number, existing?: BotProfile): BotProfile => ({
    id: existing?.id ?? `bot_${randomUUID().slice(0, 8)}`, ...fields, createdAt: existing?.createdAt ?? now, updatedAt: now
  })

  async createBot(input: CreateBotInput, options?: { deferConnect?: boolean }): Promise<BotProfile> {
    assertValidNeedsYouMode(input.needsYouMode)
    await this.store.load()
    const name = input.name.trim(), appId = input.appId.trim(), appSecret = input.appSecret.trim()
    const targetBot = input.targetBot.trim() || name || 'MyBot'
    if (!name) throw new Error('机器人名称不能为空')
    if (!appId) throw new Error('Feishu App ID 不能为空')
    if (!appSecret) throw new Error('Feishu App Secret 不能为空')
    assertValidTargetBot(targetBot)

    const groupWebhookUrl = normalizeOptionalWebhookUrl(input.groupWebhookUrl, '群聊路由')
    const fastWebhookUrl = normalizeOptionalWebhookUrl(input.fastWebhookUrl, '轻量路由')
    const allowedChatIds = input.allowedChatIds?.trim() ?? ''
    const profile = this.makeProfile({
      name, appId, domain: normalizeDomain(input.domain), targetBot,
      webhookUrl: input.webhookUrl?.trim() || this.resolveSavedWebhook(input.reuseWebhookFromBot ?? '', false),
      ...(groupWebhookUrl ? { groupWebhookUrl } : {}),
      ...(fastWebhookUrl ? { fastWebhookUrl } : {}),
      botRoutes: input.botRoutes?.trim() ?? '', allowedChatIds,
      enableOutboundMessages: input.enableOutboundMessages === true,
      enableAttachments: input.enableAttachments === true,
      attachmentLookbackMinutes: normalizeAttachmentLookback(input.attachmentLookbackMinutes),
      enableMemberAccess: input.enableMemberAccess === true,
      groupAccess: pruneGroupAccess(normalizeGroupAccess(input.groupAccess), parseAllowedChatIds(allowedChatIds)),
      memberRejectionText: normalizeMemberRejection(input.memberRejectionText),
      allowedFileRoots: normalizeFileRoots(input.allowedFileRoots ?? []),
      allowGroupPrefixWithoutMention: Boolean(input.allowGroupPrefixWithoutMention),
      groupReplyMode: input.groupReplyMode === 'owner-dm' ? 'owner-dm' : 'in-place',
      sessionMode: input.sessionMode === 'new' ? 'new' : DEFAULT_SESSION_MODE,
      autoConnect: input.autoConnect !== false
    }, this.now())

    if (input.enableActiveMessaging === true) {
      profile.enableActiveMessaging = true
      profile.activeNonce = randomUUID()
    }
    this.configureNeedsYou(profile, input)
    await this.secrets.set(secretKeyForBot(profile.id), appSecret)
    this.secretPresence.set(profile.id, true)
    await this.store.saveBot(profile)
    if (input.copyOwnerFromBotId) {
      await this.copyOwnerFromBot(input.copyOwnerFromBotId, profile.id).catch((err) => this.log(`copyOwnerFromBot skipped for ${profile.id}: ${errText(err)}`))
    }
    if (!options?.deferConnect && profile.autoConnect && this.getSettings().autoConnect) await this.connectBot(profile.id)
    this.emitSnapshot({ immediate: true })
    return profile
  }

  async updateBot(input: UpdateBotInput, options?: { deferConnect?: boolean }): Promise<BotProfile> {
    assertValidNeedsYouMode(input.needsYouMode)
    if (input.appId !== undefined || input.domain !== undefined || Boolean(input.appSecret?.trim()) || Boolean(options?.deferConnect) || input.autoConnect === false) {
      this.bumpBotGeneration(input.botId)
    }
    return this.withBotLifecycleLock(input.botId, async () => {
      const entryGen = this.connectGeneration.get(input.botId) ?? 0
      await this.store.load()
      const existing = this.requireBot(input.botId)
      const nextAppId = input.appId !== undefined ? input.appId.trim() : existing.appId
      const nextDomain = input.domain !== undefined ? normalizeDomain(input.domain) : existing.domain
      const nextSecret = input.appSecret?.trim()
      const credsChanged = nextAppId !== existing.appId || nextDomain !== existing.domain || Boolean(nextSecret)
      const nextWebhookUrl =
        input.webhookUrl !== undefined ? input.webhookUrl.trim()
          : input.reuseWebhookFromBot?.trim() ? this.resolveSavedWebhook(input.reuseWebhookFromBot, true)
            : existing.webhookUrl
      let nextTargetBot = existing.targetBot
      if (input.targetBot !== undefined && input.targetBot.trim()) {
        nextTargetBot = input.targetBot.trim()
        assertValidTargetBot(nextTargetBot)
      }

      const nextGroupWebhookUrl = input.groupWebhookUrl !== undefined
        ? normalizeOptionalWebhookUrl(input.groupWebhookUrl, '群聊路由')
        : existing.groupWebhookUrl?.trim()
      const nextFastWebhookUrl =
        input.fastWebhookUrl !== undefined
          ? normalizeOptionalWebhookUrl(input.fastWebhookUrl, '轻量路由')
          : existing.fastWebhookUrl
      const nextAllowedChatIds = input.allowedChatIds !== undefined ? input.allowedChatIds.trim() : existing.allowedChatIds
      const nextSessionMode =
        input.sessionMode === 'chat' || input.sessionMode === 'new'
          ? input.sessionMode
          : existing.sessionMode ?? DEFAULT_SESSION_MODE

      const updated = this.makeProfile({
        name: input.name !== undefined ? input.name.trim() || existing.name : existing.name,
        appId: nextAppId || existing.appId, domain: nextDomain, targetBot: nextTargetBot, webhookUrl: nextWebhookUrl,
        ...(nextGroupWebhookUrl ? { groupWebhookUrl: nextGroupWebhookUrl } : {}),
        ...(nextFastWebhookUrl ? { fastWebhookUrl: nextFastWebhookUrl } : {}),
        botRoutes: input.botRoutes !== undefined ? input.botRoutes.trim() : existing.botRoutes,
        allowedChatIds: nextAllowedChatIds,
        enableOutboundMessages: input.enableOutboundMessages === undefined ? existing.enableOutboundMessages === true : input.enableOutboundMessages === true,
        enableAttachments: input.enableAttachments ?? existing.enableAttachments ?? false,
        attachmentLookbackMinutes: normalizeAttachmentLookback(input.attachmentLookbackMinutes ?? existing.attachmentLookbackMinutes),
        enableMemberAccess: nextAppId !== existing.appId || nextDomain !== existing.domain ? false : input.enableMemberAccess ?? existing.enableMemberAccess ?? false,
        groupAccess: nextAppId !== existing.appId || nextDomain !== existing.domain ? {} : pruneGroupAccess(normalizeGroupAccess(input.groupAccess ?? existing.groupAccess), parseAllowedChatIds(nextAllowedChatIds)),
        memberRejectionText: normalizeMemberRejection(input.memberRejectionText ?? existing.memberRejectionText),
        allowedFileRoots: normalizeFileRoots(input.allowedFileRoots ?? existing.allowedFileRoots ?? []),
        allowGroupPrefixWithoutMention: input.allowGroupPrefixWithoutMention ?? existing.allowGroupPrefixWithoutMention,
        groupReplyMode: input.groupReplyMode === 'owner-dm' || input.groupReplyMode === 'in-place' ? input.groupReplyMode : existing.groupReplyMode,
        sessionMode: nextSessionMode,
        autoConnect: input.autoConnect ?? existing.autoConnect
      }, this.now(), existing)

      const sameBinding = nextAppId === existing.appId && nextDomain === existing.domain &&
        nextTargetBot === existing.targetBot && nextWebhookUrl === existing.webhookUrl &&
        (nextGroupWebhookUrl ?? '') === (existing.groupWebhookUrl?.trim() ?? '')
      if (sameBinding && !nextSecret && (input.enableActiveMessaging ?? existing.enableActiveMessaging) === true) {
        updated.enableActiveMessaging = true
        updated.activeNonce = existing.activeNonce ?? randomUUID()
      }
      const requested = input.needsYouMode !== undefined || input.enableNeedsYou !== undefined ? input : existing
      if (sameBinding && updated.autoConnect) this.configureNeedsYou(updated, requested, existing)
      else if (input.needsYouMode !== undefined) Object.assign(updated, needsYouSettings('off'))
      if (nextSecret) { await this.secrets.set(secretKeyForBot(updated.id), nextSecret); this.secretPresence.set(updated.id, true) }
      await this.store.saveBot(updated)
      if (nextAppId !== existing.appId || nextDomain !== existing.domain) {
        await this.store.clearMemberRejections(updated.id)
        await this.serializeGuard(updated.id, () => this.store.saveOwnerState(updated.id, {}))
      }

      const superseded = this.disposed || (this.connectGeneration.get(updated.id) ?? 0) !== entryGen
      const hasRuntime = this.runtimes.has(updated.id)
      const replaceClient = hasRuntime && (credsChanged || !this.scopedClient(updated))
      if (existing.autoConnect && !updated.autoConnect && hasRuntime) {
        await this.disconnectBotInternal(updated.id, false)
      } else if (options?.deferConnect) {
        if (replaceClient) await this.disconnectBotInternal(updated.id, false)
      } else if (!superseded && (replaceClient || (updated.autoConnect && this.getSettings().autoConnect && !hasRuntime && this.secretPresence.get(updated.id)))) {
        await this.connectBotInternal(updated.id, this.bumpBotGeneration(updated.id))
      }
      this.emitSnapshot({ immediate: true })
      if (updated.enableNeedsYou) void this.questions?.poll()
      return updated
    })
  }

  async addBotRoute(input: AddBotRouteInput): Promise<BotProfile> {
    await this.store.load()
    const existing = this.requireBot(input.botId), routeName = input.routeName.trim()
    assertValidTargetBot(routeName, '次要路由的 Orca Bot 名称格式无效')
    if (routeName.toLowerCase() === existing.targetBot.trim().toLowerCase()) {
      throw new Error(`「${routeName}」已是当前机器人的默认主 Bot，无需重复添加为次要路由`)
    }
    const explicitUrl = input.webhookUrl?.trim() ?? ''
    if (explicitUrl && /[\r\n]/.test(explicitUrl)) throw new Error('Webhook URL 不能包含换行符')
    const resolvedUrl = explicitUrl || (input.reuseWebhookFromBot?.trim() ? this.resolveSavedWebhook(input.reuseWebhookFromBot, true) : (() => { throw new Error('请填写次要路由的 Webhook URL') })())
    const nextRoutes = parseExtraBotRoutes(existing.botRoutes).filter((r) => r.name.toLowerCase() !== routeName.toLowerCase())
    nextRoutes.push({ name: routeName, webhookUrl: resolvedUrl })
    const updated: BotProfile = { ...existing, botRoutes: serializeExtraBotRoutes(nextRoutes), updatedAt: this.now() }
    await this.store.saveBot(updated)
    this.emitSnapshot({ immediate: true })
    return updated
  }

  async removeBotRoute(input: RemoveBotRouteInput): Promise<BotProfile> {
    await this.store.load()
    const existing = this.requireBot(input.botId)
    const cur = parseExtraBotRoutes(existing.botRoutes)
    const next = cur.filter((r) => r.name.toLowerCase() !== input.routeName.trim().toLowerCase())
    if (next.length === cur.length) return existing
    const updated: BotProfile = { ...existing, botRoutes: serializeExtraBotRoutes(next), updatedAt: this.now() }
    await this.store.saveBot(updated)
    this.emitSnapshot({ immediate: true })
    return updated
  }

  async deleteBot(botId: string): Promise<void> {
    this.bumpBotGeneration(botId)
    await this.withBotLifecycleLock(botId, async () => {
      await this.store.load()
      await this.disconnectBotInternal(botId, false)
      await this.secrets.delete(secretKeyForBot(botId)).catch(() => undefined)
      this.secretPresence.delete(botId)
      await this.store.deleteBot(botId)
      this.emitSnapshot({ immediate: true })
    })
  }

  async connectBot(botId: string): Promise<void> {
    const gen = this.bumpBotGeneration(botId)
    await this.withBotLifecycleLock(botId, () => this.connectBotInternal(botId, gen))
  }

  private async connectBotInternal(botId: string, gen: number): Promise<void> {
    await this.store.load()
    if (this.disposed || this.connectGeneration.get(botId) !== gen) return
    const bot = this.requireBot(botId)
    const secret = await this.refreshSecretPresence(bot.id)
    if (this.isStaleConnect(bot.id, gen)) return
    if (!secret || !bot.appId) return this.disconnectBotInternal(bot.id, true)
    await this.disconnectBotInternal(bot.id, false)
    if (this.isStaleConnect(bot.id, gen)) return

    if (bot.autoConnect && bot.enableNeedsYou && this.getSettings().autoConnect) {
      await this.questions?.preload()
      if (this.isStaleConnect(bot.id, gen)) return
    }
    const client = this.clientFactory(bot, secret)
    const runtime: BotRuntime = { scope: buildBotScope(bot.domain, bot.id, bot.appId), client, status: client.getStatus() }
    this.runtimes.set(bot.id, runtime)
    const cleanup = async () => {
      if (this.runtimes.get(bot.id)?.client === client) this.runtimes.delete(bot.id)
      await client.stop().catch(() => undefined)
    }
    let wasConnected = false
    try {
      await client.start(
        (msg) => this.engine.acceptIncomingMessage(bot.id, msg),
        (status) => {
          if (this.runtimes.get(bot.id)?.client !== client) return
          runtime.status = status
          this.emitSnapshot()
          if (status.state === 'connected' && !wasConnected) {
            wasConnected = true
            void this.questions?.poll()
            void this.engine.flushPendingDeliveries(bot.id).catch((err) => this.log(`flushPendingDeliveries(${bot.id}) error: ${errText(err)}`))
          } else if (status.state !== 'connected') {
            wasConnected = false
            this.engine.pruneFollowups(bot.id)
          }
        },
        this.questions ? action => this.questions!.click(bot.id, client, action) : undefined
      )
    } catch (err) { await cleanup(); throw err }
    if (this.isStaleConnect(bot.id, gen)) return cleanup()
    runtime.status = client.getStatus()
    this.emitSnapshot({ immediate: true })
  }

  async disconnectBot(botId: string, emit = true): Promise<void> {
    this.bumpBotGeneration(botId)
    await this.withBotLifecycleLock(botId, () => this.disconnectBotInternal(botId, emit))
  }

  private async disconnectBotInternal(botId: string, emit: boolean): Promise<void> {
    const rt = this.runtimes.get(botId)
    this.runtimes.delete(botId)
    this.engine.pruneFollowups(botId)
    if (rt) await rt.client.stop().catch(() => undefined)
    if (emit) this.emitSnapshot({ immediate: true })
  }

  private bumpBotGeneration(botId: string): number {
    const next = (this.connectGeneration.get(botId) ?? 0) + 1
    this.connectGeneration.set(botId, next)
    return next
  }

  private isStaleConnect = (botId: string, gen: number): boolean =>
    this.disposed || this.connectGeneration.get(botId) !== gen || !this.store.getBot(botId)

  async reconnectAll(botId?: string): Promise<void> {
    await this.store.load()
    if (botId) {
      const bot = this.requireBot(botId)
      if (!(await this.refreshSecretPresence(bot.id))) throw new Error('该机器人尚未补填 App Secret，请先点击「编辑」补填后再连接')
      return this.connectBot(botId)
    }
    await Promise.allSettled(this.store.listBots().filter(b => b.autoConnect).map(async (b) => { if (await this.refreshSecretPresence(b.id)) await this.connectBot(b.id) }))
    this.emitSnapshot({ immediate: true })
  }

  async exportConfig(): Promise<ConfigExportResult> {
    await this.store.load()
    const backup = buildConfigBackup(this.store.listBots(), (id) => this.store.getOwnerState(id), this.now())
    return { backup, json: serializeConfigBackup(backup) }
  }

  private async importProfile({ owner, ...fields }: ValidatedImportBot, existing?: BotProfile) {
    const domainChanged = Boolean(existing && existing.domain !== fields.domain)
    const profile = this.makeProfile(domainChanged
      ? { ...fields, enableMemberAccess: false, groupAccess: {} }
      : { ...fields, groupAccess: pruneGroupAccess(fields.groupAccess, parseAllowedChatIds(fields.allowedChatIds)) }, this.now(), existing)
    const reconnect = this.runtimes.has(profile.id) && (domainChanged || !this.scopedClient(profile))
    await this.serializeGuard(profile.id, async () => {
      const previous = this.store.getOwnerState(profile.id)
      const sameOwner = (previous.ownerOpenId?.trim() || undefined) === owner?.ownerOpenId &&
        (previous.ownerDmChatId?.trim() || undefined) === owner?.ownerDmChatId &&
        previous.pairedAt === owner?.pairedAt
      const sameBinding = existing && !domainChanged && sameOwner && existing.targetBot === profile.targetBot &&
        existing.webhookUrl === profile.webhookUrl && (existing.groupWebhookUrl?.trim() ?? '') === (profile.groupWebhookUrl?.trim() ?? '')
      // An unpaired backup retains the local pairing, but cannot opt that owner into delivery.
      if (!owner && previous.ownerOpenId && !domainChanged) Object.assign(profile, needsYouSettings('off'))
      else this.configureNeedsYou(profile, fields, sameBinding ? existing : undefined)

      if (!existing) this.secretPresence.set(profile.id, false)
      // Profile and owner writes can fail independently. Disable delivery before touching either binding.
      if (existing && (domainChanged || owner) && resolveNeedsYouMode(existing) !== 'off') {
        await this.store.saveBot({ ...existing, ...needsYouSettings('off') })
      }
      // A failed update can leave a stale client even when the stored domain already matches.
      if (reconnect) await this.disconnectBotInternal(profile.id, false)
      if (domainChanged) {
        await this.store.clearMemberRejections(profile.id)
        await this.store.saveOwnerState(profile.id, {})
      }
      if (owner) {
        if (!existing || domainChanged) await this.store.saveBot({ ...profile, ...needsYouSettings('off') })
        await this.store.saveOwnerState(profile.id, owner)
      }
      await this.store.saveBot(profile)
    })
    return { profile, reconnect }
  }

  async importConfig(rawJson: string): Promise<ConfigImportResult> {
    const validated = parseAndValidateConfigBackup(rawJson)
    await this.store.load()
    const byAppId = new Map<string, BotProfile>()
    for (const b of this.store.listBots()) if (b.appId.trim() && !byAppId.has(b.appId.trim())) byAppId.set(b.appId.trim(), b)

    let added = 0, updated = 0, needsAppSecret = 0
    for (const bot of validated.bots) {
      const existing = byAppId.get(bot.appId)
      const { profile, reconnect } = existing
        ? await this.withBotLifecycleLock(existing.id, () => {
            const current = this.requireBot(existing.id)
            if (current.appId.trim() !== bot.appId) throw new Error('机器人 App ID 已变更，请重新导入')
            return this.importProfile(bot, current)
          })
        : await this.importProfile(bot)

      this.engine.pruneFollowups()
      if (existing) {
        const hasSecret = Boolean(await this.refreshSecretPresence(existing.id))
        if (!hasSecret) { needsAppSecret++; await this.disconnectBot(existing.id, false) }
        else if (!profile.autoConnect) await this.disconnectBot(existing.id, false)
        else if ((reconnect || this.getSettings().autoConnect) && !this.scopedClient(this.store.getBot(existing.id))) {
          await this.connectBot(existing.id)
        }
        updated++
      } else {
        byAppId.set(profile.appId, profile); added++; needsAppSecret++
      }
    }
    const snapshot = this.getSnapshot()
    this.onSnapshotChanged?.(snapshot)
    return { added, updated, needsAppSecret, totalImported: validated.bots.length, snapshot }
  }

  async refreshBotInfo(botId: string): Promise<void> {
    const rt = this.runtimes.get(botId)
    if (!rt) throw new Error('机器人未连接')
    await rt.client.refreshBotInfo({ force: true })
    rt.status = rt.client.getStatus()
    this.emitSnapshot({ immediate: true })
  }

  async createPairingCode(botId: string): Promise<{ code: string; expiresAt: number }> {
    const pendingCode = await this.serializeGuard(botId, async () => {
      await this.store.load(); this.requireBot(botId)
      const code = generatePairingCode(this.now())
      await this.store.saveOwnerState(botId, { ...this.store.getOwnerState(botId), pendingCode: code })
      return code
    })
    this.emitSnapshot({ immediate: true })
    return { code: pendingCode.code, expiresAt: pendingCode.expiresAt }
  }

  async revokeOwnerPairing(botId: string): Promise<void> {
    await this.serializeGuard(botId, async () => { await this.store.load(); this.requireBot(botId); await this.store.saveOwnerState(botId, {}) })
    this.emitSnapshot({ immediate: true })
  }

  async prebindOwner(botId: string, appId: string, openId: string | undefined, copyOwnerFromBotId?: string): Promise<void> {
    await this.store.load()
    await this.serializeGuard(botId, async () => {
      const target = this.store.getBot(botId), src = copyOwnerFromBotId ? this.store.getBot(copyOwnerFromBotId) : undefined
      const srcOwner = src && target && src.domain === target.domain ? this.store.getOwnerState(copyOwnerFromBotId!) : undefined
      const validSrc = srcOwner?.ownerOpenId && srcOwner.ownerUnionId ? srcOwner : undefined
      await this.store.saveOwnerState(botId, openId || validSrc ? {
        ...(openId ? { expectedOwnerOpenId: openId } : {}),
        ...(validSrc?.ownerUnionId ? { expectedOwnerUnionId: validSrc.ownerUnionId } : {}),
        ...(validSrc?.ownerName ? { ownerName: validSrc.ownerName } : {}),
        ...(!openId && validSrc && copyOwnerFromBotId ? { copiedFromBotId: copyOwnerFromBotId } : {}),
        expectedOwnerAppId: appId, expectedOwnerSetAt: this.now()
      } : {})
    })
    this.emitSnapshot({ immediate: true })
  }

  async copyOwnerFromBot(fromBotId: string, toBotId: string): Promise<void> {
    await this.store.load()
    await this.serializeGuard(toBotId, async () => {
      if (fromBotId === toBotId) throw new Error('不能从当前机器人自身复用 Owner')
      const fromBot = this.store.getBot(fromBotId), toBot = this.store.getBot(toBotId)
      if (!fromBot || !toBot) throw new Error('指定的机器人不存在')
      if (fromBot.domain !== toBot.domain) throw new Error('跨区域（Feishu / Lark）机器人不能复用 Owner 身份')
      const src = this.store.getOwnerState(fromBotId)
      if (!src.ownerOpenId) throw new Error('源机器人尚未完成 Owner 认主')
      if (!src.ownerUnionId) throw new Error(`源机器人（${fromBot.name}）尚未同步 union_id，请先私聊源机器人一条消息后再复用。`)
      await this.store.saveOwnerState(toBotId, {
        expectedOwnerUnionId: src.ownerUnionId, ...(src.ownerName ? { ownerName: src.ownerName } : {}),
        expectedOwnerAppId: toBot.appId, expectedOwnerSetAt: this.now(), copiedFromBotId: fromBotId
      })
    })
    this.emitSnapshot({ immediate: true })
  }

  async updateOwnerName(botId: string, ownerName: string): Promise<void> {
    await this.store.load()
    const clean = ownerName.trim().slice(0, 40)
    await this.serializeGuard(botId, async () => {
      this.requireBot(botId)
      await this.store.saveOwnerState(botId, { ...this.store.getOwnerState(botId), ownerName: clean || undefined })
    })
    this.emitSnapshot({ immediate: true })
  }

  handleIncomingMessage = async (botId: string, msg: FeishuIncomingMessage): Promise<IncomingResult> =>
    (await this.engine.acceptIncomingMessage(botId, msg)).completion
  registerDecision = (id: string, ticket: string, data: string) => this.engine.reliable.registerDecision(id, ticket, data)
  handleBotProgress = (i: { requestId: string; text: string; stage?: string }) => this.engine.handleBotProgress(i)
  handleBotComplete = (i: { requestId: string; answer: string; type?: 'text'; relayTo?: unknown; relayPrompt?: string }) =>
    this.engine.handleBotComplete(i)
  handleBotFail = (i: { requestId: string; error: string }) => this.engine.handleBotFail(i)
  handleBotNotify = (i: { conversationKey: string; text: string }) => this.engine.handleBotNotify(i)
  handleActive = (input: Record<string, unknown>) => handleActive(this.store, bot => this.scopedClient(bot), input)
  handleBotMessage = (i: OutboundMessageInput) => this.engine.handleBotMessage(i)
  handleBotContext = (i: { requestId: string }) => this.engine.handleBotContext(i)
  handleBotAttachments = (i: { requestId: string }) => this.engine.handleBotAttachments(i)
  sweepTimeouts = (nowOverride?: number) => this.engine.sweepTimeouts(nowOverride)
  flushPendingDeliveries = (targetBotId?: string) => this.engine.flushPendingDeliveries(targetBotId)

  // --- Request Query, Usage Attribution & History Maintenance ---

  private scheduleUsageAttribution(requestId: string): void {
    if (!this.usageTracker || this.disposed || !this.isUsageAttributionEnabled() || this.attributingIds.has(requestId)) return
    this.attributingIds.add(requestId)
    void this.attributeSingleRequest(requestId)
      .catch((err) => this.log(`usage attribution skipped for ${requestId}: ${errText(err)}`))
      .finally(() => { this.attributingIds.delete(requestId) })
  }

  private async attributeSingleRequest(requestId: string, opts?: { skipFallbackScan?: boolean }): Promise<boolean> {
    if (!this.usageTracker || this.disposed || !this.isUsageAttributionEnabled()) return false
    const gen = this.usageGeneration
    const rec = this.store.peekRequest(requestId)
    if (!rec || rec.kind === 'notify') return false
    const nextUsage = await this.usageTracker.attributeRequest({
      requestId: rec.requestId,
      targetBot: rec.targetBot,
      createdAt: rec.createdAt,
      completedAt: rec.completedAt,
      postedAt: rec.postedAt,
      status: rec.status,
      previousAttributedAt: rec.usage?.attributedAt,
      skipFallbackScan: opts?.skipFallbackScan
    })
    if (this.disposed || !this.isUsageAttributionEnabled() || this.usageGeneration !== gen) return false
    const latestPrev = this.store.peekRequest(requestId)?.usage ?? rec.usage
    // Guard against regressing already-attributed non-zero usage back to pending/zero (e.g. log rotation/lock).
    if (latestPrev && latestPrev.total.total > 0 && (nextUsage.status === 'pending' || nextUsage.total.total === 0)) {
      return false
    }
    const changed =
      !latestPrev ||
      latestPrev.total.total !== nextUsage.total.total ||
      latestPrev.downstream.total !== nextUsage.downstream.total ||
      latestPrev.costUsd !== nextUsage.costUsd ||
      latestPrev.status !== nextUsage.status ||
      (latestPrev.unattributedCount ?? 0) !== (nextUsage.unattributedCount ?? 0)
    if (!changed && nextUsage.status === 'pending') return false
    let applied = false
    await this.store.updateRequest(requestId, (cur) => {
      const existing = cur.usage
      if (existing && existing.total.total > 0 && (nextUsage.status === 'pending' || nextUsage.total.total === 0)) {
        return cur
      }
      applied = true
      return { ...cur, usage: nextUsage }
    })
    if (!applied) return false
    if (changed) this.emitSnapshot()
    return changed
  }

  async queryRequests(input?: RequestQueryInput): Promise<RequestQueryResult> {
    await this.store.load()
    return queryRequests(this.store.peekAllRequests(), this.store.listBots(), input, this.now())
  }

  async getConversation(requestId: string): Promise<ConversationDetail> {
    await this.store.load()
    const rec = this.store.getRequest(requestId)
    if (!rec) throw new Error(`请求记录不存在: ${requestId}`)
    const botNameById = new Map(this.store.listBots().map((b) => [b.id, b.name]))
    const all = this.store.listAllRequests()
    const rootId = rec.rootRequestId ?? rec.requestId
    const relayHops = all.filter((r) => (r.rootRequestId ?? r.requestId) === rootId)
    return {
      conversationKey: rec.conversationKey,
      items: all
        .filter((r) => r.conversationKey === rec.conversationKey)
        .slice(-CONVERSATION_MAX_ITEMS)
        .map((r) => toRequestSummary(r, botNameById, { includeFullText: true })),
      relayHops: relayHops.length > 1 ? relayHops.map((r) => toRequestSummary(r, botNameById)) : []
    }
  }

  async getLocalContext(requestId: string): Promise<LocalSessionContext> {
    if (!this.usageTracker || !this.isUsageAttributionEnabled()) {
      return { source: 'none', messages: [], reason: '本地用量归因已关闭，未读取本地会话' }
    }
    await this.store.load()
    const sessionId = this.store.getRequest(requestId)?.usage?.nodes?.find((n) => n.role === 'primary')?.sessionId
    if (!sessionId) return { source: 'none', messages: [], reason: '尚未定位到对应的 Orca 会话，可先点「补算」' }
    return this.usageTracker.readSessionContext(sessionId, requestId)
  }

  async getUsageReport(input?: UsageReportInput): Promise<UsageReportResult> {
    await this.store.load()
    return buildUsageReport(
      this.store.listUsageRollup(),
      this.store.listBots(),
      this.store.getStorageStats(),
      input,
      this.now()
    )
  }

  async refreshUsage(input?: { windowHours?: number }): Promise<UsageRefreshResult> {
    return this.refreshUsageInternal({ windowHours: input?.windowHours, isStartup: false })
  }

  private async refreshUsageInternal(input: { windowHours?: number; isStartup: boolean }): Promise<UsageRefreshResult> {
    await this.store.load()
    const enabled = this.isUsageAttributionEnabled()
    const windowHours = Math.max(1, Math.min(168, input.windowHours ?? 24))
    const now = this.now()
    const cutoff = now - windowHours * 3_600_000
    let scanned = 0
    let updated = 0

    // Pure re-pricing against the current table (no disk scan): picks up models priced since attribution.
    for (const r of this.store.peekAllRequests()) {
      if (!r.usage || !repriceUsage(r.usage)) continue
      await this.store.updateRequest(r.requestId, (cur) => (cur.usage ? { ...cur, usage: repriceUsage(cur.usage) ?? cur.usage } : cur))
      scanned++
      updated++
    }

    if (this.usageTracker && enabled) {
      this.usageTracker.clearCache()
      const candidates = this.store.peekAllRequests().filter((r) => {
        if (r.kind === 'notify' || r.createdAt < cutoff) return false
        const settledAt = r.postedAt ?? r.completedAt ?? r.updatedAt ?? r.createdAt
        const ageSinceSettled = now - settledAt
        const isFailed = r.status === 'failed' || r.status === 'timeout'
        const isEmptyPending = r.usage?.status === 'pending' && r.usage.total.total === 0

        if (input.isStartup) {
          // On startup, skip stale failed/timeout, already-checked unpersisted, or already-final requests to avoid repeated disk scans.
          if (r.usage?.status === 'final') return false
          if (isFailed && ageSinceSettled >= STALE_FAILED_RETRY_SKIP_MS && (!r.usage || isEmptyPending)) return false
          if (
            isEmptyPending &&
            (ageSinceSettled >= STALE_PENDING_RETRY_SKIP_MS || r.usage!.attributedAt >= settledAt + PENDING_RECHECK_GRACE_MS)
          ) {
            return false
          }
        }

        if (!r.usage) return true
        if (r.usage.status !== 'final') return true
        if ((r.usage.nodes?.length ?? 0) > 1 || r.usage.downstream.total > 0 || (r.usage.unattributedCount ?? 0) > 0) return true
        return false
      })
      scanned += candidates.length
      const results = await Promise.allSettled(
        candidates.map((c) => {
          const settledAt = c.postedAt ?? c.completedAt ?? c.updatedAt ?? c.createdAt
          const isFailed = c.status === 'failed' || c.status === 'timeout'
          const skipFallbackScan = input.isStartup && isFailed && now - settledAt >= STALE_FAILED_RETRY_SKIP_MS
          return this.attributeSingleRequest(c.requestId, { skipFallbackScan })
        })
      )
      for (const r of results) {
        if (r.status === 'fulfilled' && r.value) updated++
      }
      if (updated > 0) await this.store.flush()
    }

    const snapshot = this.getSnapshot()
    if (updated > 0) this.onSnapshotChanged?.(snapshot)
    const report = await this.getUsageReport()
    return { updated, scanned, ...(enabled ? {} : { disabled: true }), report, snapshot }
  }

  async getStorageStats(): Promise<StorageStats> {
    await this.store.load()
    return this.store.getStorageStats()
  }

  async compactHistory(): Promise<HistoryMaintenanceResult> {
    await this.store.load()
    const res = await this.store.compactHistory()
    const snapshot = this.getSnapshot()
    this.onSnapshotChanged?.(snapshot)
    return { ...res, snapshot }
  }

  async pruneHistory(retention: HistoryPruneRetention): Promise<HistoryMaintenanceResult> {
    await this.store.load()
    const res = await this.store.pruneHistory(retention, this.now())
    const snapshot = this.getSnapshot()
    this.onSnapshotChanged?.(snapshot)
    return { ...res, snapshot }
  }

  async clearHistoryAndStats(): Promise<HistoryMaintenanceResult> {
    await this.store.load()
    const res = await this.store.clearHistoryAndStats()
    const snapshot = this.getSnapshot()
    this.onSnapshotChanged?.(snapshot)
    return { ...res, snapshot }
  }

  async clearMemberRejections(): Promise<void> {
    await this.store.clearAllMemberRejections()
    this.emitSnapshot({ immediate: true })
  }

  async changeRelay(input: import('../types').RelayChange) {
    await this.engine.reliable.change(input)
    return this.getSnapshot()
  }

  getSnapshot(): BridgeSnapshot {
    return { relayControl: this.engine.reliable.ledger.snapshot(), ...buildBridgeSnapshot({
      store: this.store, bots: this.store.listBots(), localOrcaBots: this.localOrcaBots,
      getConnectionStatus: (bot) => this.runtimes.get(bot.id)?.status ?? offlineStatus(bot.updatedAt),
      hasAppSecret: (id) => Boolean(this.secretPresence.get(id)), settings: this.getSettings(),
      registration: this.getRegistrationSnapshot(), setup: this.getSetupSnapshot()
    }) }
  }

  emitSnapshot(options?: { immediate?: boolean }): void {
    if (options?.immediate) this.engine.pruneFollowups()
    if (!this.onSnapshotChanged || this.disposed) return
    if (options?.immediate) {
      if (this.snapshotTimer) { clearTimeout(this.snapshotTimer); this.snapshotTimer = null }
      this.lastSnapshotEmitAt = Date.now()
      this.onSnapshotChanged(this.getSnapshot())
      return
    }
    const elapsed = Date.now() - this.lastSnapshotEmitAt
    if (elapsed >= this.snapshotThrottleMs && !this.snapshotTimer) {
      this.lastSnapshotEmitAt = Date.now()
      this.onSnapshotChanged(this.getSnapshot())
      return
    }
    if (!this.snapshotTimer) {
      this.snapshotTimer = unrefTimer(setTimeout(() => {
        this.snapshotTimer = null
        if (this.disposed || !this.onSnapshotChanged) return
        this.lastSnapshotEmitAt = Date.now()
        this.onSnapshotChanged(this.getSnapshot())
      }, Math.max(1, this.snapshotThrottleMs - elapsed)))
    }
  }
}
