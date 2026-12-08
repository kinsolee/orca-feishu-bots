// Strongly typed Worker <-> Panel RPC contract shared by src/worker.ts and src/panel/.
import type {
  BridgeSnapshot,
  ConfigExportResult,
  ConfigImportResult,
  DraftClearScope,
  GroupReplyMode,
  PanelDraftState,
  RegistrationSnapshot
} from './types'

export interface CreateBotInput {
  name: string
  appId: string
  appSecret: string
  domain?: string
  targetBot: string
  webhookUrl?: string
  /** When `webhookUrl` is omitted/empty, worker resolves the saved Webhook URL for this Orca Bot. */
  reuseWebhookFromBot?: string
  botRoutes?: string
  allowedChatIds?: string
  allowGroupPrefixWithoutMention?: boolean
  groupReplyMode?: GroupReplyMode
  autoConnect?: boolean
  copyOwnerFromBotId?: string
}

export interface UpdateBotInput {
  botId: string
  name?: string
  appId?: string
  /** If non-empty, updates the secret in `secrets:own`. Leave omitted/empty to keep existing secret. */
  appSecret?: string
  domain?: string
  targetBot?: string
  /** If defined, replaces the persisted webhookUrl (pass empty string to clear). */
  webhookUrl?: string
  /** When `webhookUrl` is undefined, worker resolves the saved Webhook URL for this Orca Bot. */
  reuseWebhookFromBot?: string
  botRoutes?: string
  allowedChatIds?: string
  allowGroupPrefixWithoutMention?: boolean
  groupReplyMode?: GroupReplyMode
  autoConnect?: boolean
}

export interface AddBotRouteInput {
  botId: string
  routeName: string
  /** Explicit webhook URL; omit or leave empty when `reuseWebhookFromBot` is active. */
  webhookUrl?: string
  /** When `webhookUrl` is omitted/empty, worker resolves the saved Webhook URL for this Orca Bot. */
  reuseWebhookFromBot?: string
}

export interface RemoveBotRouteInput {
  botId: string
  routeName: string
}

export interface StartRegistrationInput {
  /** Existing bot ID to bind credentials into, or omit to create a new BotProfile. */
  botId?: string
  name?: string
  targetBot?: string
  webhookUrl?: string
  /** When `webhookUrl` is omitted/empty, worker resolves the saved Webhook URL for this Orca Bot. */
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
    'owner.generateCode': {
      input: { botId: string }
      output: { code: string; expiresAt: number; snapshot: BridgeSnapshot }
    }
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
  }

  interface PluginPanelEvents {
    'bridge.snapshot': BridgeSnapshot
  }
}

export {}
