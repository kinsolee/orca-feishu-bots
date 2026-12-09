// Core domain types shared between the worker, core modules, and declarative panel.
// Must remain pure TypeScript with no Node.js built-ins so src/panel/ can import it safely.

export const FEISHU_OPEN_DOMAIN = 'https://open.feishu.cn'
export const LARK_OPEN_DOMAIN = 'https://open.larksuite.com'

export type FeishuChatType = 'p2p' | 'group'
export type GroupReplyMode = 'in-place' | 'owner-dm'
export type BotSessionMode = 'chat' | 'new'
export const DEFAULT_SESSION_MODE: BotSessionMode = 'chat'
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

/** Shared editable fields across BotProfile, snapshots, backup entries, RPC inputs, and form drafts. */
export interface BotCoreFields {
  name: string
  appId: string
  domain: string
  targetBot: string
  webhookUrl: string
  fastWebhookUrl?: string
  botRoutes: string
  allowedChatIds: string
  allowGroupPrefixWithoutMention: boolean
  groupReplyMode: GroupReplyMode
  sessionMode?: BotSessionMode
  autoConnect: boolean
}

/** Persisted per-bot profile stored in `storage:own`. App Secret is stored separately in `secrets:own`. */
export interface BotProfile extends BotCoreFields {
  id: string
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
  expectedOwnerOpenId?: string
  expectedOwnerUnionId?: string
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
export interface BotProfileSnapshot
  extends Omit<BotCoreFields, 'webhookUrl' | 'fastWebhookUrl' | 'botRoutes' | 'allowedChatIds'> {
  id: string
  hasAppSecret: boolean
  webhookConfigured: boolean
  webhookUrlPreview: string
  fastWebhookConfigured?: boolean
  fastWebhookUrlPreview?: string
  routes: BotRouteSummary[]
  allowedChatIds: string[]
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

export interface RequestSummary
  extends Pick<
    BridgeRequestRecord,
    | 'requestId'
    | 'botId'
    | 'messageId'
    | 'chatId'
    | 'chatType'
    | 'threadId'
    | 'conversationKey'
    | 'targetBot'
    | 'senderName'
    | 'status'
    | 'outcome'
    | 'errorMessage'
    | 'deliveryError'
    | 'deliveredLate'
    | 'createdAt'
    | 'updatedAt'
  > {
  botName: string
  kind: 'request' | 'notify'
  repliedToOwnerDm?: boolean
  promptSummary: string
  answerPreview?: string
}

export interface LocalOrcaBot {
  id: string
  name: string
  dirName: string
  agent?: string
}

export interface KnownWebhookBotInfo {
  botName: string
  sourceLabel: string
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
  return clean.length <= 8 ? `${clean.slice(0, 2)}…${clean.slice(-2)}` : `${clean.slice(0, 5)}…${clean.slice(-4)}`
}

// --- Config Backup / Restore Schema (v1) ---

export const CONFIG_BACKUP_SCHEMA_VERSION = 1 as const
export type ConfigBackupDomain = 'feishu' | 'lark'
export type ConfigBackupRouteV1 = Pick<BotRouteEntry, 'name' | 'webhookUrl'>
export type ConfigBackupOwnerV1 = Omit<
  OwnerPairingState,
  'pendingCode' | 'expectedOwnerMismatchAt' | 'copiedFromBotId'
>

export interface ConfigBackupBotV1 extends Omit<BotCoreFields, 'domain' | 'botRoutes' | 'allowedChatIds'> {
  domain: ConfigBackupDomain
  botRoutes: ConfigBackupRouteV1[]
  allowedGroups: string[]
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

export interface EditBotDraft extends BotCoreFields {
  appSecret: string
  targetBotCustom?: boolean
  clearWebhook: boolean
  clearFastWebhook?: boolean
  clearBotRoutes: boolean
}

export interface AddBotDraft
  extends Pick<EditBotDraft, 'name' | 'appId' | 'appSecret' | 'domain' | 'targetBot' | 'targetBotCustom' | 'webhookUrl'> {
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
