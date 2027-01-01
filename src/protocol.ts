// Strongly typed Worker <-> Panel RPC contract shared by src/worker.ts and src/panel/.
import type {
  BotCoreFields,
  BridgeSnapshot,
  ConfigExportResult,
  ConfigImportResult,
  ConversationDetail,
  DraftClearScope,
  HistoryMaintenanceResult,
  HistoryPruneRetention,
  LocalSessionContext,
  OpenBotWorkspaceResult,
  PanelDraftState,
  RegistrationSnapshot,
  RequestQueryInput,
  RequestQueryResult,
  StorageStats,
  UsageRefreshResult,
  UsageReportInput,
  UsageReportResult
} from './types'

type OptionalBotCore = Partial<Omit<BotCoreFields, 'name' | 'appId' | 'targetBot'>>

export interface CreateBotInput extends Pick<BotCoreFields, 'name' | 'appId' | 'targetBot'>, OptionalBotCore {
  appSecret: string
  reuseWebhookFromBot?: string
  copyOwnerFromBotId?: string
}

export interface UpdateBotInput extends Partial<BotCoreFields> {
  botId: string
  appSecret?: string
  reuseWebhookFromBot?: string
}

export interface AddBotRouteInput {
  botId: string
  routeName: string
  webhookUrl?: string
  reuseWebhookFromBot?: string
}

export interface RemoveBotRouteInput {
  botId: string
  routeName: string
}

export interface StartRegistrationInput extends Partial<Pick<BotCoreFields, 'name' | 'targetBot' | 'webhookUrl' | 'needsYouMode' | 'enableNeedsYou'>> {
  botId?: string
  reuseWebhookFromBot?: string
  copyOwnerFromBotId?: string
}

declare module 'orca' {
  interface PluginRequests {
    'bridge.getSnapshot': { output: BridgeSnapshot }
    'orcaBots.refresh': { output: BridgeSnapshot }
    'bot.create': { input: CreateBotInput; output: BridgeSnapshot }
    'bot.update': { input: UpdateBotInput; output: BridgeSnapshot }
    'bot.addRoute': { input: AddBotRouteInput; output: BridgeSnapshot }
    'bot.removeRoute': { input: RemoveBotRouteInput; output: BridgeSnapshot }
    'bot.delete': { input: { botId: string }; output: BridgeSnapshot }
    'bot.reconnect': { input: { botId?: string }; output: BridgeSnapshot }
    'bot.disconnect': { input: { botId: string }; output: BridgeSnapshot }
    'bot.refreshInfo': { input: { botId: string }; output: BridgeSnapshot }
    'owner.generateCode': { input: { botId: string }; output: { code: string; expiresAt: number; snapshot: BridgeSnapshot } }
    'owner.revoke': { input: { botId: string }; output: BridgeSnapshot }
    'owner.copyFrom': { input: { fromBotId: string; toBotId: string }; output: BridgeSnapshot }
    'owner.updateName': { input: { botId: string; ownerName: string }; output: BridgeSnapshot }
    'registration.start': { input: StartRegistrationInput; output: RegistrationSnapshot }
    'registration.cancel': { output: RegistrationSnapshot }
    'config.export': { output: ConfigExportResult }
    'config.import': { input: { json: string }; output: ConfigImportResult }
    'draft.get': { output: PanelDraftState | null }
    'draft.save': { input: PanelDraftState; output: { ok: true } }
    'draft.clear': { input: { scope?: DraftClearScope }; output: { ok: true } }
    'requests.query': { input: RequestQueryInput; output: RequestQueryResult }
    'usage.report': { input: UsageReportInput; output: UsageReportResult }
    'usage.refresh': { input: { windowHours?: number }; output: UsageRefreshResult }
    'settings.setUsageAttribution': { input: { enabled: boolean }; output: BridgeSnapshot }
    'settings.changeRelay': { input: import('./types').RelayChange; output: BridgeSnapshot }
    'settings.setGroupRelay': { input: { enabled?: boolean; maxRounds?: number }; output: BridgeSnapshot }
    'conversation.get': { input: { requestId: string }; output: ConversationDetail }
    'conversation.localContext': { input: { requestId: string }; output: LocalSessionContext }
    'bot.openWorkspace': { input: { targetBot: string }; output: OpenBotWorkspaceResult }
    'history.stats': { output: StorageStats }
    'history.compact': { output: HistoryMaintenanceResult }
    'history.prune': { input: { retention: HistoryPruneRetention }; output: HistoryMaintenanceResult }
    'history.clear': { output: HistoryMaintenanceResult }
    'memberRejections.clear': { output: BridgeSnapshot }
  }

  interface PluginPanelEvents {
    'bridge.snapshot': BridgeSnapshot
  }
}

export {}
