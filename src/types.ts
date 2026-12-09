// Core domain types shared between the worker, core modules, and declarative panel.
// Must remain pure TypeScript with no Node.js built-ins so src/panel/ can import it safely.

export const FEISHU_OPEN_DOMAIN = 'https://open.feishu.cn'
export const LARK_OPEN_DOMAIN = 'https://open.larksuite.com'

export type FeishuChatType = 'p2p' | 'group'
export type GroupReplyMode = 'in-place' | 'owner-dm'
export type ConnectionState = 'offline' | 'connecting' | 'connected' | 'error'
export type BotInfoStatus = 'idle' | 'ok' | 'retrying' | 'error'
export type OwnerPairingStatus = 'unpaired' | 'awaiting_first_dm' | 'paired'

export type RequestStatus = 'received' | 'dispatched' | 'completed' | 'failed' | 'timeout' | 'posted'
export type RequestOutcome = 'completed' | 'failed' | 'timeout'

export interface GlobalSettings {
  callbackPort: number
  requestTimeoutSec: number
  autoConnect: boolean
}

export const DEFAULT_GLOBAL_SETTINGS: GlobalSettings = {
  callbackPort: 0,
  requestTimeoutSec: 600,
  autoConnect: true
}

export interface BotRouteEntry {
  name: string
  webhookUrl: string
  isDefault: boolean
}

export interface BotRouteSummary {
  name: string
  webhookConfigured: boolean
  webhookUrlPreview: string
  isDefault: boolean
}

/** Persisted per-bot profile stored in `storage:own`. App Secret is stored separately in `secrets:own`. */
export interface BotProfile {
  /** Stable internal identifier (e.g. `bot_<uuid>`). */
  id: string
  /** Display name shown in the panel. */
  name: string
  /** Feishu/Lark self-built app ID (e.g. `cli_xxxx`). */
  appId: string
  /** Open API base URL (`https://open.feishu.cn` or `https://open.larksuite.com`). */
  domain: string
  /** Bound local Orca Bot name. */
  targetBot: string
  /** Persisted Orca Bot webhook URL; never exposed in plaintext in snapshots or logs. */
  webhookUrl: string
  /** Optional secondary `/<BotName>` fallback routes (`BotName=URL` lines or JSON object). */
  botRoutes: string
  /** Comma/newline separated opt-in group `chat_id`s. */
  allowedChatIds: string
  /** Allow paired Owner to trigger `/<BotName>` in allowed groups without `@bot` (opt-in). */
  allowGroupPrefixWithoutMention: boolean
  /** Where group-triggered progress & result cards go (`in-place` default, or `owner-dm`). */
  groupReplyMode: GroupReplyMode
  /** Automatically connect this bot on startup / save. */
  autoConnect: boolean
  createdAt: number
  updatedAt: number
}

export interface PendingPairingCode {
  code: string
  createdAt: number
  expiresAt: number
  attempts: number
  maxAttempts: number
}

export interface OwnerPairingState {
  ownerOpenId?: string
  ownerDmChatId?: string
  ownerUnionId?: string
  ownerName?: string
  pairedAt?: number
  pendingCode?: PendingPairingCode
  /** Pre-bound creator open_id from one-click creation, verified on first DM. */
  expectedOwnerOpenId?: string
  /** Copied tenant union_id from another paired bot, verified on first DM. */
  expectedOwnerUnionId?: string
  /** App ID that the pre-bound expectation applies to. */
  expectedOwnerAppId?: string
  expectedOwnerSetAt?: number
  expectedOwnerMismatchAt?: number
  copiedFromBotId?: string
}

export interface ProgressEntry {
  at: number
  stage?: string
  text: string
}

export interface ConversationBinding {
  conversationKey: string
  botId: string
  appId: string
  tenantAppScope: string
  chatId: string
  chatType: FeishuChatType
  threadOrRootId: string
  targetBot: string
  lastRequestId: string
  lastMessageId: string
  createdAt: number
  updatedAt: number
}

export interface BridgeRequestRecord {
  requestId: string
  botId: string
  appId: string
  tenantAppScope?: string
  kind?: 'request' | 'notify'
  messageId: string
  chatId: string
  chatType: FeishuChatType
  rootId?: string
  parentId?: string
  threadId?: string
  conversationKey: string
  senderOpenId: string
  senderName: string
  rawText: string
  promptText: string
  targetBot: string
  status: RequestStatus
  outcome?: RequestOutcome
  progressMessageId?: string
  replyMessageId?: string
  reactionId?: string
  repliedInThread?: boolean
  ownerDm?: { chatId?: string; openId: string }
  progressHistory: ProgressEntry[]
  finalAnswer?: string
  errorMessage?: string
  deliveryError?: string
  deliveryBlocked?: boolean
  deliveredLate?: boolean
  createdAt: number
  dispatchedAt?: number
  completedAt?: number
  postedAt?: number
  deadlineAt: number
  updatedAt: number
}

export interface BotConnectionSnapshot {
  state: ConnectionState
  since: number
  error?: string
  lastEventAt?: number
  botOpenId?: string
  botName?: string
  botInfoStatus: BotInfoStatus
  botInfoError?: string
  botInfoLastAttemptAt?: number
  botInfoRetryCount: number
}

export interface BotStats {
  totalRequests: number
  inFlight: number
  completed: number
  failedOrTimeout: number
  notifications: number
}

/** Public, redacted view of a BotProfile sent to the panel. */
export interface BotProfileSnapshot {
  id: string
  name: string
  appId: string
  domain: string
  targetBot: string
  hasAppSecret: boolean
  webhookConfigured: boolean
  webhookUrlPreview: string
  routes: BotRouteSummary[]
  allowedChatIds: string[]
  allowGroupPrefixWithoutMention: boolean
  groupReplyMode: GroupReplyMode
  autoConnect: boolean
  connection: BotConnectionSnapshot
  ownerStatus: OwnerPairingStatus
  ownerPairing: OwnerPairingState
  stats: BotStats
  createdAt: number
  updatedAt: number
}

export type RegistrationState = 'idle' | 'starting' | 'waiting' | 'succeeded' | 'failed' | 'cancelled'

export interface RegistrationSnapshot {
  state: RegistrationState
  targetBotId?: string
  verificationUrl?: string
  expiresAt?: number
  intervalMs?: number
  brand?: 'feishu' | 'lark'
  createdBotId?: string
  createdAppId?: string
  error?: string
}

export interface SetupSnapshot {
  pluginDir: string | null
  mcpBridgePath: string | null
  pluginDirSource: 'module' | 'cwd' | 'unresolved'
  callbackUrl?: string
  mcpLastSeenAt?: number
}

export interface RequestSummary {
  requestId: string
  botId: string
  botName: string
  kind: 'request' | 'notify'
  messageId: string
  chatId: string
  chatType: FeishuChatType
  threadId?: string
  conversationKey: string
  targetBot: string
  senderName: string
  status: RequestStatus
  outcome?: RequestOutcome
  repliedToOwnerDm?: boolean
  promptSummary: string
  answerPreview?: string
  errorMessage?: string
  deliveryError?: string
  deliveredLate?: boolean
  createdAt: number
  updatedAt: number
}

export interface LocalOrcaBot {
  id: string
  name: string
  dirName: string
  agent?: string
}

export interface KnownWebhookBotInfo {
  /** Canonical Orca Bot name as saved in an existing Feishu bot or secondary route. */
  botName: string
  /** Human-readable Feishu bot name holding the saved Webhook URL. */
  sourceLabel: string
  /** Redacted preview (`protocol//host/…`); never a raw Webhook URL. */
  maskedUrl: string
}

export interface BridgeSnapshot {
  bots: BotProfileSnapshot[]
  localOrcaBots: LocalOrcaBot[]
  knownWebhookBots: Record<string, KnownWebhookBotInfo>
  settings: GlobalSettings
  registration: RegistrationSnapshot
  setup: SetupSnapshot
  recentRequests: RequestSummary[]
  stats: BotStats & {
    connectedBots: number
    totalBots: number
    dedupedMessages: number
    bindingsCount: number
  }
}

export function secretKeyForBot(botId: string): string {
  return `feishu.appSecret:${botId}`
}

export function getOwnerPairingStatus(owner: OwnerPairingState): OwnerPairingStatus {
  if (owner.ownerOpenId) return 'paired'
  if (owner.expectedOwnerOpenId || owner.expectedOwnerUnionId) return 'awaiting_first_dm'
  return 'unpaired'
}

/** Masks Feishu open_id / union_id / chat_id to a short prefix + suffix so real IDs stay private. */
export function maskFeishuId(value: string | undefined): string | undefined {
  const clean = value?.trim()
  if (!clean) return undefined
  if (clean.length <= 8) return `${clean.slice(0, 2)}…${clean.slice(-2)}`
  return `${clean.slice(0, 5)}…${clean.slice(-4)}`
}

// --- Config Backup / Restore Schema (v1) ---

export const CONFIG_BACKUP_SCHEMA_VERSION = 1 as const

export type ConfigBackupDomain = 'feishu' | 'lark'

export interface ConfigBackupRouteV1 {
  name: string
  webhookUrl: string
}

export interface ConfigBackupOwnerV1 {
  ownerOpenId?: string
  ownerDmChatId?: string
  ownerUnionId?: string
  ownerName?: string
  pairedAt?: number
  expectedOwnerOpenId?: string
  expectedOwnerUnionId?: string
  expectedOwnerAppId?: string
  expectedOwnerSetAt?: number
}

export interface ConfigBackupBotV1 {
  name: string
  appId: string
  domain: ConfigBackupDomain
  targetBot: string
  webhookUrl: string
  botRoutes: ConfigBackupRouteV1[]
  allowedGroups: string[]
  allowGroupPrefixWithoutMention: boolean
  groupReplyMode: GroupReplyMode
  autoConnect: boolean
  owner?: ConfigBackupOwnerV1 | null
}

export interface ConfigBackupV1 {
  schemaVersion: typeof CONFIG_BACKUP_SCHEMA_VERSION
  exportedAt: string
  includesAppSecrets: false
  bots: ConfigBackupBotV1[]
}

export interface ConfigExportResult {
  backup: ConfigBackupV1
  json: string
}

export interface ConfigImportResult {
  added: number
  updated: number
  needsAppSecret: number
  totalImported: number
  snapshot: BridgeSnapshot
}

// --- Panel Form Draft Persistence ---

export type PanelTab = 'bots' | 'add' | 'requests' | 'backup'
export type AddMode = 'one-click' | 'manual'
export type DraftClearScope = 'all' | 'add' | 'edit' | 'import' | 'owner' | 'route'

export interface EditBotDraft {
  name: string
  appId: string
  appSecret: string
  domain: string
  targetBot: string
  targetBotCustom?: boolean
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
  targetBotCustom?: boolean
  webhookUrl: string
  copyOwnerFromBotId: string
}

export interface AddRouteDraft {
  botId: string
  routeName: string
  routeNameCustom?: boolean
  webhookUrl: string
}

export interface PanelDraftState {
  activeTab?: PanelTab
  selectedBotId?: string | null
  addMode?: AddMode
  addDraft?: AddBotDraft
  editingBotId?: string | null
  editDraft?: EditBotDraft
  routeDraft?: AddRouteDraft
  ownerNameDraft?: string
  copyOwnerSource?: string
  importJsonDraft?: string
  updatedAt: number
}
