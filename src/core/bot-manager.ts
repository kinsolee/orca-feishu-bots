// Multi-bot concurrent runtime manager: owns per-bot WebSocket clients, secrets, CRUD,
// owner pairing management, and delegates incoming/callback execution to RequestEngine.
import { randomUUID } from 'node:crypto'
import type { CallbackOutcome } from '../bridge/callback-server'
import type { FeishuClient, FeishuIncomingMessage } from '../feishu/types'
import { FeishuWsClient } from '../feishu/ws-client'
import type { AddBotRouteInput, CreateBotInput, RemoveBotRouteInput, UpdateBotInput } from '../protocol'
import {
  FEISHU_OPEN_DOMAIN,
  secretKeyForBot,
  type BotConnectionSnapshot,
  type BotProfile,
  type BridgeSnapshot,
  type ConfigExportResult,
  type ConfigImportResult,
  type GlobalSettings,
  type LocalOrcaBot,
  type RegistrationSnapshot,
  type SetupSnapshot
} from '../types'
import { buildConfigBackup, parseAndValidateConfigBackup, serializeConfigBackup } from './config-backup'
import { generatePairingCode } from './guard'
import { discoverLocalOrcaBots } from './orca-bots'
import { RequestEngine, type IncomingResult } from './request-engine'
import { errText } from './request-flow'
import {
  findSavedWebhookUrlForOrcaBot,
  isValidBotName,
  parseExtraBotRoutes,
  serializeExtraBotRoutes
} from './routes'
import { buildBridgeSnapshot, offlineStatus } from './snapshot'
import type { BridgeStore } from './store'
import type { BotDispatcher } from './webhook'

export type { IncomingResult } from './request-engine'

const IDLE_REGISTRATION: RegistrationSnapshot = { state: 'idle' }
const UNRESOLVED_SETUP: SetupSnapshot = { pluginDir: null, mcpBridgePath: null, pluginDirSource: 'unresolved' }

export interface SecretStore {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}

export type FeishuClientFactory = (bot: BotProfile, appSecret: string) => FeishuClient

export interface BotManagerOptions {
  store: BridgeStore
  secrets: SecretStore
  dispatcher: BotDispatcher
  getSettings: () => GlobalSettings
  clientFactory?: FeishuClientFactory
  discoverLocalOrcaBots?: () => Promise<LocalOrcaBot[]>
  getRegistrationSnapshot?: () => RegistrationSnapshot
  getSetupSnapshot?: () => SetupSnapshot
  onSnapshotChanged?: (snapshot: BridgeSnapshot) => void
  onNotify?: (title: string, body: string) => void
  now?: () => number
  log?: (msg: string) => void
}

interface BotRuntime {
  client: FeishuClient
  status: BotConnectionSnapshot
}

export class BotManager {
  private readonly store: BridgeStore
  private readonly secrets: SecretStore
  private readonly getSettings: () => GlobalSettings
  private readonly clientFactory: FeishuClientFactory
  private readonly discoverOrcaBotsImpl: () => Promise<LocalOrcaBot[]>
  private readonly getRegistrationSnapshot: () => RegistrationSnapshot
  private readonly getSetupSnapshot: () => SetupSnapshot
  private readonly onSnapshotChanged?: (snapshot: BridgeSnapshot) => void
  private readonly now: () => number
  private readonly log: (msg: string) => void

  private readonly runtimes = new Map<string, BotRuntime>()
  private readonly secretPresence = new Map<string, boolean>()
  private localOrcaBots: LocalOrcaBot[] = []
  private readonly engine: RequestEngine
  private guardChain: Promise<unknown> = Promise.resolve()

  constructor(options: BotManagerOptions) {
    this.store = options.store
    this.secrets = options.secrets
    this.getSettings = options.getSettings
    this.discoverOrcaBotsImpl = options.discoverLocalOrcaBots ?? (() => discoverLocalOrcaBots())
    this.getRegistrationSnapshot = options.getRegistrationSnapshot ?? (() => IDLE_REGISTRATION)
    this.getSetupSnapshot = options.getSetupSnapshot ?? (() => UNRESOLVED_SETUP)
    this.onSnapshotChanged = options.onSnapshotChanged
    this.now = options.now ?? (() => Date.now())
    this.log = options.log ?? (() => undefined)
    this.clientFactory =
      options.clientFactory ??
      ((bot, appSecret) =>
        new FeishuWsClient({ appId: bot.appId, appSecret, domain: bot.domain, log: this.log }))

    this.engine = new RequestEngine({
      store: this.store,
      dispatcher: options.dispatcher,
      getSettings: this.getSettings,
      getClient: (botId) => this.runtimes.get(botId)?.client ?? null,
      updateClientStatus: (botId, status) => {
        const rt = this.runtimes.get(botId)
        if (rt) rt.status = status
      },
      serializeGuard: (fn) => this.serializeGuard(fn),
      emitSnapshot: () => this.emitSnapshot(),
      onNotify: options.onNotify,
      now: this.now,
      log: this.log
    })
  }

  async initialize(): Promise<void> {
    await this.store.load()
    const bots = this.store.listBots()
    await Promise.all(
      bots.map(async (bot) => {
        const secret = await this.secrets.get(secretKeyForBot(bot.id))
        this.secretPresence.set(bot.id, Boolean(secret?.trim()))
      })
    )

    await this.engine.reconcileTimers()
    await this.refreshLocalOrcaBots({ emit: false })

    if (this.getSettings().autoConnect) {
      await Promise.allSettled(
        bots
          .filter((bot) => bot.autoConnect && this.secretPresence.get(bot.id))
          .map((bot) => this.connectBot(bot.id))
      )
    }
    this.emitSnapshot()
  }

  async dispose(): Promise<void> {
    this.engine.dispose()
    const stops = Array.from(this.runtimes.values()).map((rt) => rt.client.stop().catch(() => undefined))
    this.runtimes.clear()
    await Promise.allSettled(stops)
  }

  async refreshLocalOrcaBots(options?: { emit?: boolean }): Promise<LocalOrcaBot[]> {
    try {
      this.localOrcaBots = await this.discoverOrcaBotsImpl()
    } catch (err) {
      this.log(`local Orca bots discovery skipped: ${errText(err)}`)
    }
    if (options?.emit !== false) {
      this.emitSnapshot()
    }
    return [...this.localOrcaBots]
  }

  // --- Bot Profile CRUD & Connection Lifecycle ---

  async createBot(input: CreateBotInput, options?: { deferConnect?: boolean }): Promise<BotProfile> {
    await this.store.load()
    const name = input.name.trim()
    const appId = input.appId.trim()
    const appSecret = input.appSecret.trim()
    const targetBot = input.targetBot.trim() || name || 'MyBot'
    if (!name) throw new Error('机器人名称不能为空')
    if (!appId) throw new Error('Feishu App ID 不能为空')
    if (!appSecret) throw new Error('Feishu App Secret 不能为空')
    if (targetBot.length > 80 || !isValidBotName(targetBot)) {
      throw new Error('绑定 Orca Bot 名称格式无效（不能为空、不能以 # 开头、不能包含 = 或换行符）')
    }

    const explicitWebhookUrl = input.webhookUrl?.trim() ?? ''
    const reuseFrom = input.reuseWebhookFromBot?.trim() ?? ''
    const resolvedWebhookUrl =
      explicitWebhookUrl ||
      (reuseFrom ? (findSavedWebhookUrlForOrcaBot(this.store.listBots(), reuseFrom) ?? '') : '')

    const now = this.now()
    const profile: BotProfile = {
      id: `bot_${randomUUID().slice(0, 8)}`,
      name,
      appId,
      domain: (input.domain?.trim() || FEISHU_OPEN_DOMAIN).replace(/\/+$/, ''),
      targetBot,
      webhookUrl: resolvedWebhookUrl,
      botRoutes: input.botRoutes?.trim() ?? '',
      allowedChatIds: input.allowedChatIds?.trim() ?? '',
      allowGroupPrefixWithoutMention: Boolean(input.allowGroupPrefixWithoutMention),
      groupReplyMode: input.groupReplyMode === 'owner-dm' ? 'owner-dm' : 'in-place',
      autoConnect: input.autoConnect !== false,
      createdAt: now,
      updatedAt: now
    }

    await this.secrets.set(secretKeyForBot(profile.id), appSecret)
    this.secretPresence.set(profile.id, true)
    await this.store.saveBot(profile)

    if (input.copyOwnerFromBotId) {
      await this.copyOwnerFromBot(input.copyOwnerFromBotId, profile.id).catch((err) => {
        this.log(`copyOwnerFromBot skipped for ${profile.id}: ${errText(err)}`)
      })
    }

    if (!options?.deferConnect && profile.autoConnect && this.getSettings().autoConnect) {
      await this.connectBot(profile.id)
    }
    this.emitSnapshot()
    return profile
  }

  async updateBot(input: UpdateBotInput, options?: { deferConnect?: boolean }): Promise<BotProfile> {
    await this.store.load()
    const existing = this.store.getBot(input.botId)
    if (!existing) throw new Error(`机器人不存在: ${input.botId}`)

    const nextAppId = input.appId !== undefined ? input.appId.trim() : existing.appId
    const nextDomain =
      input.domain !== undefined ? input.domain.trim().replace(/\/+$/, '') || FEISHU_OPEN_DOMAIN : existing.domain
    const nextSecret = input.appSecret?.trim()
    const credentialsChanged = nextAppId !== existing.appId || nextDomain !== existing.domain || Boolean(nextSecret)

    let nextWebhookUrl = existing.webhookUrl
    if (input.webhookUrl !== undefined) {
      nextWebhookUrl = input.webhookUrl.trim()
    } else if (input.reuseWebhookFromBot?.trim()) {
      const reuseName = input.reuseWebhookFromBot.trim()
      const savedUrl = findSavedWebhookUrlForOrcaBot(this.store.listBots(), reuseName)
      if (!savedUrl) {
        throw new Error(`未找到「${reuseName}」已保存的 Webhook URL，请手动填写`)
      }
      nextWebhookUrl = savedUrl
    }

    let nextTargetBot = existing.targetBot
    if (input.targetBot !== undefined) {
      const trimmedTargetBot = input.targetBot.trim()
      if (trimmedTargetBot) {
        if (trimmedTargetBot.length > 80 || !isValidBotName(trimmedTargetBot)) {
          throw new Error('绑定 Orca Bot 名称格式无效（不能为空、不能以 # 开头、不能包含 = 或换行符）')
        }
        nextTargetBot = trimmedTargetBot
      }
    }

    const updated: BotProfile = {
      ...existing,
      name: input.name !== undefined ? input.name.trim() || existing.name : existing.name,
      appId: nextAppId || existing.appId,
      domain: nextDomain,
      targetBot: nextTargetBot,
      webhookUrl: nextWebhookUrl,
      botRoutes: input.botRoutes !== undefined ? input.botRoutes.trim() : existing.botRoutes,
      allowedChatIds: input.allowedChatIds !== undefined ? input.allowedChatIds.trim() : existing.allowedChatIds,
      allowGroupPrefixWithoutMention:
        input.allowGroupPrefixWithoutMention !== undefined
          ? input.allowGroupPrefixWithoutMention
          : existing.allowGroupPrefixWithoutMention,
      groupReplyMode:
        input.groupReplyMode === 'owner-dm' || input.groupReplyMode === 'in-place'
          ? input.groupReplyMode
          : existing.groupReplyMode,
      autoConnect: input.autoConnect !== undefined ? input.autoConnect : existing.autoConnect,
      updatedAt: this.now()
    }

    if (nextSecret) {
      await this.secrets.set(secretKeyForBot(updated.id), nextSecret)
      this.secretPresence.set(updated.id, true)
    }
    await this.store.saveBot(updated)

    if (nextAppId !== existing.appId || nextDomain !== existing.domain) {
      await this.serializeGuard(async () => {
        await this.store.saveOwnerState(updated.id, {})
      })
    }

    if (options?.deferConnect) {
      if (credentialsChanged && this.runtimes.has(updated.id)) {
        await this.disconnectBot(updated.id, false)
      }
    } else if (credentialsChanged && this.runtimes.has(updated.id)) {
      await this.connectBot(updated.id)
    } else if (updated.autoConnect && !this.runtimes.has(updated.id) && this.secretPresence.get(updated.id)) {
      await this.connectBot(updated.id)
    }

    this.emitSnapshot()
    return updated
  }

  async addBotRoute(input: AddBotRouteInput): Promise<BotProfile> {
    await this.store.load()
    const existing = this.store.getBot(input.botId)
    if (!existing) throw new Error(`机器人不存在: ${input.botId}`)

    const routeName = input.routeName.trim()
    if (!routeName || routeName.length > 80 || !isValidBotName(routeName)) {
      throw new Error('次要路由的 Orca Bot 名称格式无效')
    }
    if (routeName.toLowerCase() === existing.targetBot.trim().toLowerCase()) {
      throw new Error(`「${routeName}」已是当前机器人的默认主 Bot，无需重复添加为次要路由`)
    }

    const explicitUrl = input.webhookUrl?.trim() ?? ''
    let resolvedUrl = explicitUrl
    if (explicitUrl) {
      if (/[\r\n]/.test(explicitUrl)) {
        throw new Error('Webhook URL 不能包含换行符')
      }
    } else if (input.reuseWebhookFromBot?.trim()) {
      const reuseName = input.reuseWebhookFromBot.trim()
      const savedUrl = findSavedWebhookUrlForOrcaBot(this.store.listBots(), reuseName)
      if (!savedUrl) {
        throw new Error(`未找到「${reuseName}」已保存的 Webhook URL，请手动填写`)
      }
      resolvedUrl = savedUrl
    } else {
      throw new Error('请填写次要路由的 Webhook URL')
    }

    const currentRoutes = parseExtraBotRoutes(existing.botRoutes)
    const lower = routeName.toLowerCase()
    const nextRoutes = currentRoutes.filter((r) => r.name.toLowerCase() !== lower)
    nextRoutes.push({ name: routeName, webhookUrl: resolvedUrl })

    const updated: BotProfile = {
      ...existing,
      botRoutes: serializeExtraBotRoutes(nextRoutes),
      updatedAt: this.now()
    }
    await this.store.saveBot(updated)
    this.emitSnapshot()
    return updated
  }

  async removeBotRoute(input: RemoveBotRouteInput): Promise<BotProfile> {
    await this.store.load()
    const existing = this.store.getBot(input.botId)
    if (!existing) throw new Error(`机器人不存在: ${input.botId}`)

    const targetLower = input.routeName.trim().toLowerCase()
    const currentRoutes = parseExtraBotRoutes(existing.botRoutes)
    const nextRoutes = currentRoutes.filter((r) => r.name.toLowerCase() !== targetLower)
    if (nextRoutes.length === currentRoutes.length) {
      return existing
    }

    const updated: BotProfile = {
      ...existing,
      botRoutes: serializeExtraBotRoutes(nextRoutes),
      updatedAt: this.now()
    }
    await this.store.saveBot(updated)
    this.emitSnapshot()
    return updated
  }

  async deleteBot(botId: string): Promise<void> {
    await this.store.load()
    await this.disconnectBot(botId)
    await this.secrets.delete(secretKeyForBot(botId)).catch(() => undefined)
    this.secretPresence.delete(botId)
    await this.store.deleteBot(botId)
    this.emitSnapshot()
  }

  async connectBot(botId: string): Promise<void> {
    await this.store.load()
    const bot = this.store.getBot(botId)
    if (!bot) throw new Error(`机器人不存在: ${botId}`)
    const secret = (await this.secrets.get(secretKeyForBot(bot.id)))?.trim()
    this.secretPresence.set(bot.id, Boolean(secret))
    if (!secret || !bot.appId) {
      await this.disconnectBot(bot.id)
      return
    }

    await this.disconnectBot(bot.id, false)
    const client = this.clientFactory(bot, secret)
    const runtime: BotRuntime = { client, status: client.getStatus() }
    this.runtimes.set(bot.id, runtime)

    let wasConnected = false
    await client.start(
      (msg) => this.engine.acceptIncomingMessage(bot.id, msg),
      (status) => {
        if (this.runtimes.get(bot.id)?.client !== client) return
        runtime.status = status
        this.emitSnapshot()
        if (status.state === 'connected' && !wasConnected) {
          wasConnected = true
          void this.engine.flushPendingDeliveries(bot.id).catch((err) => {
            this.log(`flushPendingDeliveries(${bot.id}) error: ${errText(err)}`)
          })
        } else if (status.state !== 'connected') {
          wasConnected = false
        }
      }
    )
    runtime.status = client.getStatus()
    this.emitSnapshot()
  }

  async disconnectBot(botId: string, emit = true): Promise<void> {
    const runtime = this.runtimes.get(botId)
    this.runtimes.delete(botId)
    if (runtime) await runtime.client.stop().catch(() => undefined)
    if (emit) this.emitSnapshot()
  }

  async reconnectAll(botId?: string): Promise<void> {
    await this.store.load()
    if (botId) {
      const bot = this.store.getBot(botId)
      if (!bot) throw new Error(`机器人不存在: ${botId}`)
      const secret = (await this.secrets.get(secretKeyForBot(bot.id)))?.trim()
      this.secretPresence.set(bot.id, Boolean(secret))
      if (!secret) {
        throw new Error('该机器人尚未补填 App Secret，请先点击「编辑」补填后再连接')
      }
      await this.connectBot(botId)
      return
    }
    const bots = this.store.listBots()
    await Promise.allSettled(
      bots.map(async (bot) => {
        const secret = (await this.secrets.get(secretKeyForBot(bot.id)))?.trim()
        this.secretPresence.set(bot.id, Boolean(secret))
        if (!secret) return
        await this.connectBot(bot.id)
      })
    )
    this.emitSnapshot()
  }

  // --- Config Backup Export & Safe Merge Import ---

  async exportConfig(): Promise<ConfigExportResult> {
    await this.store.load()
    const backup = buildConfigBackup(
      this.store.listBots(),
      (botId) => this.store.getOwnerState(botId),
      this.now()
    )
    return {
      backup,
      json: serializeConfigBackup(backup)
    }
  }

  async importConfig(rawJson: string): Promise<ConfigImportResult> {
    const validated = parseAndValidateConfigBackup(rawJson)
    await this.store.load()

    const existingByAppId = new Map<string, BotProfile>()
    for (const bot of this.store.listBots()) {
      const key = bot.appId.trim()
      if (key && !existingByAppId.has(key)) {
        existingByAppId.set(key, bot)
      }
    }

    let added = 0
    let updated = 0
    let needsAppSecret = 0
    const now = this.now()

    for (const entry of validated.bots) {
      const existing = existingByAppId.get(entry.appId)
      if (existing) {
        const domainChanged = existing.domain !== entry.domain
        const nextProfile: BotProfile = {
          ...existing,
          name: entry.name,
          appId: entry.appId,
          domain: entry.domain,
          targetBot: entry.targetBot,
          webhookUrl: entry.webhookUrl,
          botRoutes: entry.botRoutes,
          allowedChatIds: entry.allowedChatIds,
          allowGroupPrefixWithoutMention: entry.allowGroupPrefixWithoutMention,
          groupReplyMode: entry.groupReplyMode,
          autoConnect: entry.autoConnect,
          updatedAt: now
        }
        await this.store.saveBot(nextProfile)

        if (entry.owner) {
          await this.serializeGuard(async () => {
            await this.store.saveOwnerState(existing.id, entry.owner!)
          })
        } else if (domainChanged) {
          await this.serializeGuard(async () => {
            await this.store.saveOwnerState(existing.id, {})
          })
        }

        const hasSecret = Boolean((await this.secrets.get(secretKeyForBot(existing.id)))?.trim())
        this.secretPresence.set(existing.id, hasSecret)

        if (!hasSecret) {
          needsAppSecret++
          await this.disconnectBot(existing.id, false)
        } else if (!nextProfile.autoConnect) {
          await this.disconnectBot(existing.id, false)
        } else if (domainChanged && this.runtimes.has(existing.id)) {
          await this.connectBot(existing.id)
        } else if (nextProfile.autoConnect && this.getSettings().autoConnect && !this.runtimes.has(existing.id)) {
          await this.connectBot(existing.id)
        }
        updated++
      } else {
        const newProfile: BotProfile = {
          id: `bot_${randomUUID().slice(0, 8)}`,
          name: entry.name,
          appId: entry.appId,
          domain: entry.domain,
          targetBot: entry.targetBot,
          webhookUrl: entry.webhookUrl,
          botRoutes: entry.botRoutes,
          allowedChatIds: entry.allowedChatIds,
          allowGroupPrefixWithoutMention: entry.allowGroupPrefixWithoutMention,
          groupReplyMode: entry.groupReplyMode,
          autoConnect: entry.autoConnect,
          createdAt: now,
          updatedAt: now
        }
        this.secretPresence.set(newProfile.id, false)
        await this.store.saveBot(newProfile)
        if (entry.owner) {
          await this.serializeGuard(async () => {
            await this.store.saveOwnerState(newProfile.id, entry.owner!)
          })
        }
        existingByAppId.set(newProfile.appId, newProfile)
        added++
        needsAppSecret++
      }
    }

    const snapshot = this.getSnapshot()
    this.onSnapshotChanged?.(snapshot)
    return {
      added,
      updated,
      needsAppSecret,
      totalImported: validated.bots.length,
      snapshot
    }
  }

  async refreshBotInfo(botId: string): Promise<void> {
    const runtime = this.runtimes.get(botId)
    if (!runtime) throw new Error('机器人未连接')
    await runtime.client.refreshBotInfo({ force: true })
    runtime.status = runtime.client.getStatus()
    this.emitSnapshot()
  }

  // --- Owner Pairing & Reuse ---

  async createPairingCode(botId: string): Promise<{ code: string; expiresAt: number }> {
    const pendingCode = await this.serializeGuard(async () => {
      await this.store.load()
      if (!this.store.getBot(botId)) throw new Error(`机器人不存在: ${botId}`)
      const code = generatePairingCode(this.now())
      const current = this.store.getOwnerState(botId)
      await this.store.saveOwnerState(botId, { ...current, pendingCode: code })
      return code
    })
    this.emitSnapshot()
    return { code: pendingCode.code, expiresAt: pendingCode.expiresAt }
  }

  async revokeOwnerPairing(botId: string): Promise<void> {
    await this.serializeGuard(async () => {
      await this.store.load()
      if (!this.store.getBot(botId)) throw new Error(`机器人不存在: ${botId}`)
      await this.store.saveOwnerState(botId, {})
    })
    this.emitSnapshot()
  }

  async prebindOwner(
    botId: string,
    appId: string,
    openId: string | undefined,
    copyOwnerFromBotId?: string
  ): Promise<void> {
    await this.store.load()
    await this.serializeGuard(async () => {
      const targetBot = this.store.getBot(botId)
      const sourceBot = copyOwnerFromBotId ? this.store.getBot(copyOwnerFromBotId) : undefined
      const sameDomain = Boolean(sourceBot && targetBot && sourceBot.domain === targetBot.domain)
      const sourceOwner = copyOwnerFromBotId && sameDomain ? this.store.getOwnerState(copyOwnerFromBotId) : undefined
      const validSource = sourceOwner?.ownerOpenId && sourceOwner.ownerUnionId ? sourceOwner : undefined
      if (openId || validSource) {
        await this.store.saveOwnerState(botId, {
          ...(openId ? { expectedOwnerOpenId: openId } : {}),
          ...(validSource?.ownerUnionId ? { expectedOwnerUnionId: validSource.ownerUnionId } : {}),
          ...(validSource?.ownerName ? { ownerName: validSource.ownerName } : {}),
          ...(!openId && validSource && copyOwnerFromBotId ? { copiedFromBotId: copyOwnerFromBotId } : {}),
          expectedOwnerAppId: appId,
          expectedOwnerSetAt: this.now()
        })
        return
      }
      await this.store.saveOwnerState(botId, {})
    })
    this.emitSnapshot()
  }

  async copyOwnerFromBot(fromBotId: string, toBotId: string): Promise<void> {
    await this.store.load()
    await this.serializeGuard(async () => {
      if (fromBotId === toBotId) throw new Error('不能从当前机器人自身复用 Owner')
      const fromBot = this.store.getBot(fromBotId)
      const toBot = this.store.getBot(toBotId)
      if (!fromBot || !toBot) throw new Error('指定的机器人不存在')
      if (fromBot.domain !== toBot.domain) {
        throw new Error('跨区域（Feishu / Lark）机器人不能复用 Owner 身份')
      }
      const sourceOwner = this.store.getOwnerState(fromBotId)
      if (!sourceOwner.ownerOpenId) throw new Error('源机器人尚未完成 Owner 认主')
      if (!sourceOwner.ownerUnionId) {
        throw new Error(`源机器人（${fromBot.name}）尚未同步 union_id，请先私聊源机器人一条消息后再复用。`)
      }
      await this.store.saveOwnerState(toBotId, {
        expectedOwnerUnionId: sourceOwner.ownerUnionId,
        ...(sourceOwner.ownerName ? { ownerName: sourceOwner.ownerName } : {}),
        expectedOwnerAppId: toBot.appId,
        expectedOwnerSetAt: this.now(),
        copiedFromBotId: fromBotId
      })
    })
    this.emitSnapshot()
  }

  async updateOwnerName(botId: string, ownerName: string): Promise<void> {
    await this.store.load()
    const clean = ownerName.trim().slice(0, 40)
    await this.serializeGuard(async () => {
      if (!this.store.getBot(botId)) throw new Error(`机器人不存在: ${botId}`)
      const current = this.store.getOwnerState(botId)
      await this.store.saveOwnerState(botId, { ...current, ownerName: clean || undefined })
    })
    this.emitSnapshot()
  }

  // --- Delegated Request Engine Operations ---

  async handleIncomingMessage(botId: string, msg: FeishuIncomingMessage): Promise<IncomingResult> {
    const accepted = await this.engine.acceptIncomingMessage(botId, msg)
    return accepted.completion
  }

  handleBotProgress(input: { requestId: string; text: string; stage?: string }): Promise<CallbackOutcome> {
    return this.engine.handleBotProgress(input)
  }

  handleBotComplete(input: { requestId: string; answer: string }): Promise<CallbackOutcome> {
    return this.engine.handleBotComplete(input)
  }

  handleBotFail(input: { requestId: string; error: string }): Promise<CallbackOutcome> {
    return this.engine.handleBotFail(input)
  }

  handleBotNotify(input: { conversationKey: string; text: string }): Promise<CallbackOutcome> {
    return this.engine.handleBotNotify(input)
  }

  sweepTimeouts(nowOverride?: number): Promise<string[]> {
    return this.engine.sweepTimeouts(nowOverride)
  }

  flushPendingDeliveries(targetBotId?: string): Promise<string[]> {
    return this.engine.flushPendingDeliveries(targetBotId)
  }

  // --- Redacted Snapshot ---

  getSnapshot(): BridgeSnapshot {
    return buildBridgeSnapshot({
      store: this.store,
      bots: this.store.listBots(),
      localOrcaBots: this.localOrcaBots,
      getConnectionStatus: (bot) => this.runtimes.get(bot.id)?.status ?? offlineStatus(bot.updatedAt),
      hasAppSecret: (botId) => Boolean(this.secretPresence.get(botId)),
      settings: this.getSettings(),
      registration: this.getRegistrationSnapshot(),
      setup: this.getSetupSnapshot()
    })
  }

  emitSnapshot(): void {
    this.onSnapshotChanged?.(this.getSnapshot())
  }

  private serializeGuard<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.guardChain.then(fn, fn)
    this.guardChain = run.catch(() => undefined)
    return run
  }
}
