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

export const DEFAULT_GROUP_RELAY_MAX_ROUNDS = 3
export const MIN_GROUP_RELAY_MAX_ROUNDS = 1
export const HARD_MAX_GROUP_RELAY_ROUNDS = 5

export const RELIABLE_RELAY_MAX = 12
export interface RelayControl {
  groups: { key: string; label: string; rounds: number; topicSessions?: boolean; topicDecisions?: boolean }[]
  timeouts: Record<string, number>
  pending: { id: string; childId: string; label: string; unknown: boolean; revision: number }[]
}
export type RelayChange = { group: string; topicDecisions: boolean } | { group: string; topicSessions: boolean } | { group: string; rounds: number } | { bot: string; seconds: number } |
  { retry: string; revision: number; confirmed: boolean; action?: 'delivered' | 'abandon' }

export interface GlobalSettings {
  callbackPort: number
  requestTimeoutSec: number
  autoConnect: boolean
  enableUsageAttribution: boolean
  enableGroupRelay?: boolean
  groupRelayMaxRounds?: number
}

export const DEFAULT_GLOBAL_SETTINGS: GlobalSettings = {
  callbackPort: 0,
  requestTimeoutSec: 600,
  autoConnect: true,
  enableUsageAttribution: true,
  enableGroupRelay: true,
  groupRelayMaxRounds: DEFAULT_GROUP_RELAY_MAX_ROUNDS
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
export type MemberRole = 'decider' | 'member'
export type SenderRole = 'owner' | MemberRole
export interface MemberIdentity { role: SenderRole; label: string; nameVerified?: boolean }
export interface GroupMember { openId: string; label: string; role: MemberRole }
export interface GroupAccess { wake: 'owner' | 'roster' | 'all'; roster?: GroupMember[]; allRole?: MemberRole }
export interface MemberRejection { botId: string; appId: string; chatId: string; openId: string; label: string; messageId: string; at: number; reason: string }

export type NeedsYouMode = 'all' | 'urgent-only' | 'off'

export function isNeedsYouMode(value: unknown): value is NeedsYouMode {
  return value === 'all' || value === 'urgent-only' || value === 'off'
}

export function assertValidNeedsYouMode(value: unknown): asserts value is NeedsYouMode | undefined {
  if (value !== undefined && !isNeedsYouMode(value)) throw new Error('needsYouMode 仅支持 all、urgent-only 或 off')
}

export function resolveNeedsYouMode(bot: { enableNeedsYou?: boolean; needsYouMode?: NeedsYouMode }): NeedsYouMode {
  return isNeedsYouMode(bot.needsYouMode) ? bot.needsYouMode : bot.enableNeedsYou === true ? 'all' : 'off'
}

export function needsYouSettings(mode: NeedsYouMode) {
  return { needsYouMode: mode, enableNeedsYou: mode !== 'off' }
}

export interface BotCoreFields {
  name: string
  appId: string
  domain: string
  targetBot: string
  webhookUrl: string
  groupWebhookUrl?: string
  fastWebhookUrl?: string
  botRoutes: string
  allowedChatIds: string
  enableMemberAccess?: boolean
  groupAccess?: Record<string, GroupAccess>
  memberRejectionText?: string
  enableOutboundMessages?: boolean
  enableActiveMessaging?: boolean
  enableNeedsYou?: boolean
  needsYouMode?: NeedsYouMode
  enableAttachments?: boolean
  attachmentLookbackMinutes?: number
  allowedFileRoots?: string[]
  allowGroupPrefixWithoutMention: boolean
  groupReplyMode: GroupReplyMode
  sessionMode?: BotSessionMode
  autoConnect: boolean
}

/** Persisted per-bot profile stored in `storage:own`. App Secret is stored separately in `secrets:own`. */
export interface BotProfile extends BotCoreFields {
  activeNonce?: string
  needsYouSince?: number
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

// --- Usage Attribution, Pricing, Rollup & Storage Stats ---

export interface TokenCounts {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  cacheWrite5m?: number
  cacheWrite1h?: number
  reasoning?: number
  total: number
}

export type PricingStatus = 'priced' | 'unpriced'

export interface ModelUsageEntry {
  model: string
  tokens: TokenCounts
  costUsd: number | null
  pricingStatus: PricingStatus
}

export type UsageNodeRole = 'primary' | 'subagent' | 'worker' | 'handoff' | 'question'

export interface UsageNodeSummary {
  role: UsageNodeRole
  name: string
  /** Call-chain node id; `parentId` points at the caller. Older records omit both (flat list). */
  id?: string
  parentId?: string
  /** 0 = primary Bot; older records default to `role === 'primary' ? 0 : 1`. */
  depth?: number
  /** Edge from the caller, e.g. `派发 Worker` / `转交` / `询问` / `子 Agent`. */
  edgeLabel?: string
  /** Readable label from `tasks.task_title`, `messages.subject` or the subagent name. */
  title?: string
  provider?: string
  model?: string
  sessionId?: string
  tokens: TokenCounts
  costUsd: number | null
  pricingStatus: PricingStatus
  isRemote?: boolean
  unattributed?: boolean
}

export type UsageAttributionStatus = 'pending' | 'partial' | 'final'

export interface RequestUsageAttribution {
  primary: TokenCounts
  downstream: TokenCounts
  total: TokenCounts
  byModel: ModelUsageEntry[]
  nodes?: UsageNodeSummary[]
  costUsd: number | null
  hasUnpricedModels?: boolean
  unpricedTokens?: number
  pricingVersion: string
  unattributedCount?: number
  remoteNodes?: number
  attributedAt: number
  status: UsageAttributionStatus
}

export interface DailyUsageBucket {
  key: string
  date: string
  botId: string
  targetBot: string
  chatType: FeishuChatType
  repliedToOwnerDm: boolean
  model: string
  requests: number
  completed: number
  failedOrTimeout: number
  notifications: number
  primaryTokens: TokenCounts
  downstreamTokens: TokenCounts
  costUsd: number
  unpricedTokens: number
}

export interface StorageStats {
  requestCount: number
  activeRequestCount: number
  compactedRequestCount: number
  requestsBytes: number
  rollupDays: number
  rollupBuckets: number
  rollupBytes: number
  dedupeCount: number
  dedupeBytes: number
  bindingsCount: number
  bindingsBytes: number
  totalBytes: number
}

export type RequestSceneFilter = 'all' | 'p2p' | 'group' | 'group-owner-dm' | 'notify'
export type RequestStatusFilter = 'all' | 'in_flight' | 'completed' | 'failed' | 'timeout' | 'failed_or_timeout' | 'notify'
export type TimeRangePreset = 'all' | 'today' | '7d' | '30d'
export type UsageSceneFilter = 'all' | 'p2p' | 'group' | 'group-owner-dm'
export type HistoryPruneRetention = '7d' | '30d' | 'all_settled'

export interface RequestQueryInput {
  botId?: string
  targetBot?: string
  scene?: RequestSceneFilter
  status?: RequestStatusFilter
  timeRange?: TimeRangePreset
  keyword?: string
  offset?: number
  limit?: number
}

export interface RequestQuerySummary {
  count: number
  totalTokens: number
  primaryTokens: number
  downstreamTokens: number
  costUsd: number
  hasUnpricedModels: boolean
  unattributedCount: number
}

export interface RequestQueryResult {
  items: RequestSummary[]
  total: number
  hasMore: boolean
  summary: RequestQuerySummary
}

export interface UsageReportInput {
  timeRange?: TimeRangePreset
  botId?: string
  scene?: UsageSceneFilter
}

export interface UsageBreakdownRow {
  key: string
  label: string
  requests: number
  completed: number
  failedOrTimeout: number
  totalTokens: number
  primaryTokens: number
  downstreamTokens: number
  costUsd: number
  unpricedTokens: number
  hasUnpricedModels: boolean
}

export interface UsageDailyRow {
  date: string
  requests: number
  totalTokens: number
  primaryTokens: number
  downstreamTokens: number
  costUsd: number
  unpricedTokens: number
  hasUnpricedModels: boolean
}

export interface UsageReportResult {
  pricingVersion: string
  currency: 'USD'
  totals: {
    requests: number
    completed: number
    failedOrTimeout: number
    notifications: number
    tokens: TokenCounts
    primaryTokens: number
    downstreamTokens: number
    costUsd: number
    unpricedTokens: number
    hasUnpricedModels: boolean
  }
  byBot: UsageBreakdownRow[]
  byTargetBot: UsageBreakdownRow[]
  byScene: UsageBreakdownRow[]
  byModel: UsageBreakdownRow[]
  byDay: UsageDailyRow[]
  storage: StorageStats
}

export interface UsageRefreshResult {
  updated: number
  scanned: number
  disabled?: boolean
  report: UsageReportResult
  snapshot: BridgeSnapshot
}

export interface HistoryMaintenanceResult {
  beforeCount: number
  afterCount: number
  beforeBytes: number
  afterBytes: number
  freedBytes: number
  affectedCount: number
  storage: StorageStats
  snapshot: BridgeSnapshot
}

export interface ConversationBinding {
  conversationKey: string
  botId: string
  appId: string
  tenantAppScope: string
  chatId: string
  chatType: FeishuChatType
  threadOrRootId: string
  topicSession?: boolean
  targetBot: string
  lastRequestId: string
  lastMessageId: string
  createdAt: number
  updatedAt: number
}

export interface BridgeRequestRecord {
  attachments?: import('./feishu/attachments').AttachmentRef[]
  attachmentSourceThreadId?: string
  attachmentSourceTimeMs?: number
  attachmentCollectionComplete?: boolean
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
  senderRole?: SenderRole
  senderLabel?: string
  denialReason?: string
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
  finalReplyType?: 'text'
  outboundMessageCount?: number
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
  rootRequestId?: string
  relayParentRequestId?: string
  relayPath?: string[]
  topicSession?: { epoch: string; binding: string }
  relayBinding?: string
  // Only requests created with decision discovery enabled may initiate a cardless lookup.
  decisionSince?: number
  // Public delivery requires a separate, single-use registration from the dispatched request.
  decisionTopic?: string
  decisionTicketHash?: string
  decisionAsk?: string
  decisionDisplay?: string
  decisionRegisteredAt?: number
  relayCancelled?: boolean
  relayDepth?: number
  relayMaxRounds?: number
  relayChain?: string[]
  relayFromBotId?: string
  relayFromBotName?: string
  relayToBotName?: string
  relayToRequestId?: string
  relayError?: string
  usage?: RequestUsageAttribution
  compacted?: boolean
}

export const topicReply = (row: Pick<BridgeRequestRecord, 'topicSession' | 'threadId' | 'repliedInThread'>) =>
  row.topicSession ? row.repliedInThread !== false : Boolean(row.threadId)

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
  extends Omit<BotCoreFields, 'webhookUrl' | 'fastWebhookUrl' | 'groupWebhookUrl' | 'botRoutes' | 'allowedChatIds'> {
  id: string
  activeRef?: string
  hasAppSecret: boolean
  webhookConfigured: boolean
  webhookUrlPreview: string
  groupWebhookConfigured?: boolean
  fastWebhookConfigured?: boolean
  groupWebhookUrlPreview?: string
  fastWebhookUrlPreview?: string
  routes: BotRouteSummary[]
  allowedChatIds: string[]
  connection: BotConnectionSnapshot
  ownerStatus: OwnerPairingStatus
  ownerPairing: OwnerPairingState
  recentMemberRejections?: MemberRejection[]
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
    | 'senderRole'
    | 'senderLabel'
    | 'denialReason'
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
  promptFull?: string
  answerPreview?: string
  answerFull?: string
  completedAt?: number
  rootRequestId?: string
  relayDepth?: number
  relayMaxRounds?: number
  relayChain?: string[]
  relayFromBotName?: string
  relayToBotName?: string
  relayToRequestId?: string
  relayError?: string
  usage?: RequestUsageAttribution
  compacted?: boolean
}

export interface ConversationDetail {
  conversationKey: string
  /** Feishu turns of this conversation, oldest first. */
  items: RequestSummary[]
  /** Every hop sharing the selected request's relay root (empty unless relayed). */
  relayHops: RequestSummary[]
}

export interface LocalContextMessage {
  role: 'user' | 'assistant'
  text: string
  at?: number
}

export interface LocalSessionContext {
  source: 'journal' | 'native' | 'none'
  sessionId?: string
  messages: LocalContextMessage[]
  reason?: string
}

export interface OpenBotWorkspaceResult {
  opened: boolean
  reason?: string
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
  relayControl?: RelayControl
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
    retainedRequests?: number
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

export type PanelTab = 'bots' | 'activity'
export type PanelRoute = 'root' | 'detail' | 'edit' | 'add' | 'tools' | 'conversation'
export type ActivitySubView = 'feed' | 'usage'
export type AddMode = 'one-click' | 'manual'
export type DraftClearScope = 'all' | 'add' | 'edit' | 'import' | 'owner' | 'route'

export function migratePanelTab(raw: unknown): PanelTab | undefined {
  if (raw === 'bots' || raw === 'activity') return raw
  if (raw === 'requests') return 'activity'
  if (raw === 'add' || raw === 'backup') return 'bots'
  return undefined
}

export interface EditBotDraft extends BotCoreFields {
  appSecret: string
  targetBotCustom?: boolean
  clearWebhook: boolean
  clearGroupWebhook?: boolean
  clearFastWebhook?: boolean
  clearBotRoutes: boolean
}

export interface AddBotDraft
  extends Pick<EditBotDraft, 'name' | 'appId' | 'appSecret' | 'domain' | 'targetBot' | 'targetBotCustom' | 'webhookUrl' | 'needsYouMode' | 'enableNeedsYou'> {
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
