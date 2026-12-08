// Versioned JSON config backup export & strict import validation.
// NEVER reads, accepts, or serializes `appSecret` (secrets stay strictly in OS vault `secrets:own`).
import {
  CONFIG_BACKUP_SCHEMA_VERSION,
  FEISHU_OPEN_DOMAIN,
  LARK_OPEN_DOMAIN,
  type BotProfile,
  type ConfigBackupBotV1,
  type ConfigBackupDomain,
  type ConfigBackupOwnerV1,
  type ConfigBackupRouteV1,
  type ConfigBackupV1,
  type GroupReplyMode,
  type OwnerPairingState
} from '../types'
import { parseAllowedChatIds } from './guard'
import { parseExtraBotRoutes, VALID_BOT_NAME_RE } from './routes'

export const MAX_IMPORT_BYTES = 180_000
export const MAX_IMPORT_BOTS = 50
export const MAX_ROUTES_PER_BOT = 30
export const MAX_ALLOWED_GROUPS = 200
const MAX_NAME_LEN = 80
const MAX_ID_LEN = 128
const MAX_OWNER_NAME_LEN = 40
const MAX_WEBHOOK_URL_LEN = 2048

const VALID_IDENTIFIER_RE = /^[^\s\x00-\x1f]{1,128}$/
const encoder = new TextEncoder()

export interface ValidatedImportBot {
  name: string
  appId: string
  domain: string
  targetBot: string
  webhookUrl: string
  botRoutes: string
  allowedChatIds: string
  allowGroupPrefixWithoutMention: boolean
  groupReplyMode: GroupReplyMode
  autoConnect: boolean
  owner: OwnerPairingState | null
}

export interface ValidatedConfigBackup {
  schemaVersion: typeof CONFIG_BACKUP_SCHEMA_VERSION
  exportedAt?: string
  bots: ValidatedImportBot[]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function domainToBackupKey(domain: string): ConfigBackupDomain {
  return domain.trim().toLowerCase().includes('larksuite.com') ? 'lark' : 'feishu'
}

export function backupDomainToUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const normalized = raw.trim().toLowerCase().replace(/\/+$/, '')
  if (normalized === 'feishu' || normalized === FEISHU_OPEN_DOMAIN) return FEISHU_OPEN_DOMAIN
  if (normalized === 'lark' || normalized === LARK_OPEN_DOMAIN) return LARK_OPEN_DOMAIN
  return null
}

function serializeOwnerForBackup(owner: OwnerPairingState, appId: string): ConfigBackupOwnerV1 | null {
  if (owner.ownerOpenId?.trim()) {
    return {
      ownerOpenId: owner.ownerOpenId.trim(),
      ...(owner.ownerDmChatId?.trim() ? { ownerDmChatId: owner.ownerDmChatId.trim() } : {}),
      ...(owner.ownerUnionId?.trim() ? { ownerUnionId: owner.ownerUnionId.trim() } : {}),
      ...(owner.ownerName?.trim() ? { ownerName: owner.ownerName.trim() } : {}),
      ...(typeof owner.pairedAt === 'number' && Number.isFinite(owner.pairedAt) ? { pairedAt: owner.pairedAt } : {})
    }
  }
  if (owner.expectedOwnerOpenId?.trim() || owner.expectedOwnerUnionId?.trim()) {
    return {
      ...(owner.expectedOwnerOpenId?.trim() ? { expectedOwnerOpenId: owner.expectedOwnerOpenId.trim() } : {}),
      ...(owner.expectedOwnerUnionId?.trim() ? { expectedOwnerUnionId: owner.expectedOwnerUnionId.trim() } : {}),
      expectedOwnerAppId: owner.expectedOwnerAppId?.trim() || appId,
      ...(typeof owner.expectedOwnerSetAt === 'number' && Number.isFinite(owner.expectedOwnerSetAt)
        ? { expectedOwnerSetAt: owner.expectedOwnerSetAt }
        : {}),
      ...(owner.ownerName?.trim() ? { ownerName: owner.ownerName.trim() } : {})
    }
  }
  return null
}

/** Builds a v1 JSON backup payload from persisted non-secret bot profiles and owner metadata. */
export function buildConfigBackup(
  bots: readonly BotProfile[],
  getOwnerState: (botId: string) => OwnerPairingState,
  now = Date.now()
): ConfigBackupV1 {
  const exportedBots: ConfigBackupBotV1[] = bots.map((bot) => {
    const routes: ConfigBackupRouteV1[] = parseExtraBotRoutes(bot.botRoutes).map((r) => ({
      name: r.name,
      webhookUrl: r.webhookUrl
    }))
    const owner = serializeOwnerForBackup(getOwnerState(bot.id), bot.appId)
    return {
      name: bot.name,
      appId: bot.appId,
      domain: domainToBackupKey(bot.domain),
      targetBot: bot.targetBot,
      webhookUrl: bot.webhookUrl,
      botRoutes: routes,
      allowedGroups: parseAllowedChatIds(bot.allowedChatIds),
      allowGroupPrefixWithoutMention: Boolean(bot.allowGroupPrefixWithoutMention),
      groupReplyMode: bot.groupReplyMode === 'owner-dm' ? 'owner-dm' : 'in-place',
      autoConnect: bot.autoConnect !== false,
      owner
    }
  })

  return {
    schemaVersion: CONFIG_BACKUP_SCHEMA_VERSION,
    exportedAt: new Date(now).toISOString(),
    includesAppSecrets: false,
    bots: exportedBots
  }
}

export function serializeConfigBackup(backup: ConfigBackupV1): string {
  return JSON.stringify(backup, null, 2)
}

function validateHttpUrl(raw: unknown, label: string, required: boolean): string {
  if (raw === undefined || raw === null || raw === '') {
    if (required) throw new Error(`${label}不能为空`)
    return ''
  }
  if (typeof raw !== 'string') throw new Error(`${label}必须是字符串`)
  const trimmed = raw.trim()
  if (!trimmed) {
    if (required) throw new Error(`${label}不能为空`)
    return ''
  }
  if (trimmed.length > MAX_WEBHOOK_URL_LEN) {
    throw new Error(`${label}长度超过上限（${MAX_WEBHOOK_URL_LEN} 字符）`)
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`${label}格式无效（必须为 http:// 或 https:// 链接）`)
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.host) {
    throw new Error(`${label}协议无效（仅支持 http:// 或 https://）`)
  }
  return trimmed
}

function validateOptionalId(raw: unknown, label: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw !== 'string') throw new Error(`${label}必须是字符串`)
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (trimmed.length > MAX_ID_LEN || !VALID_IDENTIFIER_RE.test(trimmed)) {
    throw new Error(`${label}格式无效`)
  }
  return trimmed
}

function validateOptionalTimestamp(raw: unknown, label: string): number | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    throw new Error(`${label}必须是有效的时间戳数字`)
  }
  return Math.round(raw)
}

function validateRoutes(raw: unknown, prefix: string): string {
  if (raw === undefined || raw === null) return ''
  if (!Array.isArray(raw)) {
    throw new Error(`${prefix}的 botRoutes 必须是数组`)
  }
  if (raw.length > MAX_ROUTES_PER_BOT) {
    throw new Error(`${prefix}的次要路由数量不能超过 ${MAX_ROUTES_PER_BOT} 条`)
  }
  const seenNames = new Set<string>()
  const lines: string[] = []
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    const itemLabel = `${prefix}的第 ${i + 1} 条次要路由`
    if (!isPlainObject(item)) throw new Error(`${itemLabel}必须是对象`)
    if (typeof item.name !== 'string') throw new Error(`${itemLabel}缺少有效的 name`)
    const name = item.name.trim()
    if (!name || name.length > MAX_NAME_LEN || !VALID_BOT_NAME_RE.test(name)) {
      throw new Error(`${itemLabel}的 Bot 名称格式无效`)
    }
    const lower = name.toLowerCase()
    if (seenNames.has(lower)) {
      throw new Error(`${prefix}的次要路由存在重复名称: ${name}`)
    }
    seenNames.add(lower)
    const url = validateHttpUrl(item.webhookUrl, `${itemLabel}的 webhookUrl`, true)
    lines.push(`${name}=${url}`)
  }
  return lines.join('\n')
}

function validateAllowedGroups(raw: unknown, prefix: string): string {
  if (raw === undefined || raw === null) return ''
  if (!Array.isArray(raw)) {
    throw new Error(`${prefix}的 allowedGroups 必须是字符串数组`)
  }
  if (raw.length > MAX_ALLOWED_GROUPS) {
    throw new Error(`${prefix}的白名单群数量不能超过 ${MAX_ALLOWED_GROUPS} 个`)
  }
  const unique: string[] = []
  const seen = new Set<string>()
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i]
    if (typeof entry !== 'string') {
      throw new Error(`${prefix}的第 ${i + 1} 个白名单群 ID 必须是字符串`)
    }
    const trimmed = entry.trim()
    if (!trimmed || trimmed.length > MAX_ID_LEN || !VALID_IDENTIFIER_RE.test(trimmed)) {
      throw new Error(`${prefix}的第 ${i + 1} 个白名单群 ID 格式无效`)
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      unique.push(trimmed)
    }
  }
  return unique.join('\n')
}

function validateOwner(raw: unknown, appId: string, prefix: string): OwnerPairingState | null {
  if (raw === undefined || raw === null) return null
  if (!isPlainObject(raw)) {
    throw new Error(`${prefix}的 owner 字段必须是对象或 null`)
  }
  const ownerOpenId = validateOptionalId(raw.ownerOpenId, `${prefix}的 owner.ownerOpenId`)
  const ownerDmChatId = validateOptionalId(raw.ownerDmChatId, `${prefix}的 owner.ownerDmChatId`)
  const ownerUnionId = validateOptionalId(raw.ownerUnionId, `${prefix}的 owner.ownerUnionId`)
  const expectedOwnerOpenId = validateOptionalId(raw.expectedOwnerOpenId, `${prefix}的 owner.expectedOwnerOpenId`)
  const expectedOwnerUnionId = validateOptionalId(raw.expectedOwnerUnionId, `${prefix}的 owner.expectedOwnerUnionId`)
  const expectedOwnerAppId = validateOptionalId(raw.expectedOwnerAppId, `${prefix}的 owner.expectedOwnerAppId`)
  if (expectedOwnerAppId !== undefined && expectedOwnerAppId !== appId) {
    throw new Error(`${prefix}的 owner.expectedOwnerAppId (${expectedOwnerAppId}) 与机器人 appId (${appId}) 不一致`)
  }
  const pairedAt = validateOptionalTimestamp(raw.pairedAt, `${prefix}的 owner.pairedAt`)
  const expectedOwnerSetAt = validateOptionalTimestamp(raw.expectedOwnerSetAt, `${prefix}的 owner.expectedOwnerSetAt`)

  let ownerName: string | undefined
  if (raw.ownerName !== undefined && raw.ownerName !== null) {
    if (typeof raw.ownerName !== 'string') throw new Error(`${prefix}的 owner.ownerName 必须是字符串`)
    const clean = raw.ownerName.trim()
    if (clean.length > MAX_OWNER_NAME_LEN) {
      throw new Error(`${prefix}的 owner.ownerName 长度不能超过 ${MAX_OWNER_NAME_LEN} 字符`)
    }
    if (clean) ownerName = clean
  }

  if (ownerOpenId) {
    return {
      ownerOpenId,
      ...(ownerDmChatId ? { ownerDmChatId } : {}),
      ...(ownerUnionId ? { ownerUnionId } : {}),
      ...(ownerName ? { ownerName } : {}),
      ...(pairedAt !== undefined ? { pairedAt } : {})
    }
  }

  if (expectedOwnerOpenId || expectedOwnerUnionId) {
    return {
      ...(expectedOwnerOpenId ? { expectedOwnerOpenId } : {}),
      ...(expectedOwnerUnionId ? { expectedOwnerUnionId } : {}),
      expectedOwnerAppId: expectedOwnerAppId ?? appId,
      ...(expectedOwnerSetAt !== undefined ? { expectedOwnerSetAt } : {}),
      ...(ownerName ? { ownerName } : {})
    }
  }

  return null
}

/** Strictly parses and validates a JSON config backup before any mutation occurs. */
export function parseAndValidateConfigBackup(rawJson: string): ValidatedConfigBackup {
  if (typeof rawJson !== 'string' || !rawJson.trim()) {
    throw new Error('请粘贴要导入的 JSON 配置内容')
  }
  if (encoder.encode(rawJson).length > MAX_IMPORT_BYTES) {
    throw new Error(`配置内容过大（超过 ${Math.floor(MAX_IMPORT_BYTES / 1000)} KB 上限）`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    throw new Error('JSON 格式无效，请检查内容是否完整')
  }

  if (!isPlainObject(parsed)) {
    throw new Error('配置根节点必须是 JSON 对象')
  }

  if (parsed.schemaVersion !== CONFIG_BACKUP_SCHEMA_VERSION) {
    throw new Error(`不支持的配置版本（仅支持 schemaVersion: ${CONFIG_BACKUP_SCHEMA_VERSION}）`)
  }

  if (parsed.includesAppSecrets !== false) {
    throw new Error('备份文件必须声明 includesAppSecrets: false，不支持导入明文密钥')
  }

  if (parsed.exportedAt !== undefined && typeof parsed.exportedAt !== 'string') {
    throw new Error('exportedAt 必须是 ISO 时间字符串')
  }

  if (!Array.isArray(parsed.bots) || parsed.bots.length === 0) {
    throw new Error('配置中未包含任何机器人（bots 必须是非空数组）')
  }
  if (parsed.bots.length > MAX_IMPORT_BOTS) {
    throw new Error(`单次最多导入 ${MAX_IMPORT_BOTS} 个机器人配置`)
  }

  const seenAppIds = new Set<string>()
  const validatedBots: ValidatedImportBot[] = []

  for (let i = 0; i < parsed.bots.length; i++) {
    const rawBot = parsed.bots[i]
    const prefix = `第 ${i + 1} 个机器人`
    if (!isPlainObject(rawBot)) {
      throw new Error(`${prefix}必须是 JSON 对象`)
    }

    if ('appSecret' in rawBot && rawBot.appSecret !== undefined) {
      throw new Error(`${prefix}包含明文 appSecret，导入配置禁止携带密钥，请删除该字段并在导入后于面板安全补填`)
    }

    if (typeof rawBot.appId !== 'string') {
      throw new Error(`${prefix}缺少有效的 appId`)
    }
    const appId = rawBot.appId.trim()
    if (!appId || appId.length > MAX_ID_LEN || !VALID_IDENTIFIER_RE.test(appId)) {
      throw new Error(`${prefix}的 appId 格式无效`)
    }
    if (seenAppIds.has(appId)) {
      throw new Error(`导入配置中存在重复的 App ID: ${appId}`)
    }
    seenAppIds.add(appId)

    if (typeof rawBot.name !== 'string') {
      throw new Error(`${prefix}缺少有效的 name`)
    }
    const name = rawBot.name.trim()
    if (!name || name.length > MAX_NAME_LEN) {
      throw new Error(`${prefix}的名称不能为空且不能超过 ${MAX_NAME_LEN} 字符`)
    }

    const domain = backupDomainToUrl(rawBot.domain)
    if (!domain) {
      throw new Error(`${prefix}的 domain 无效（仅支持 feishu 或 lark）`)
    }

    if (typeof rawBot.targetBot !== 'string') {
      throw new Error(`${prefix}缺少有效的 targetBot`)
    }
    const targetBot = rawBot.targetBot.trim()
    if (!targetBot || targetBot.length > MAX_NAME_LEN || !VALID_BOT_NAME_RE.test(targetBot)) {
      throw new Error(`${prefix}的 targetBot 格式无效`)
    }

    const webhookUrl = validateHttpUrl(rawBot.webhookUrl, `${prefix}的 webhookUrl`, false)
    const botRoutes = validateRoutes(rawBot.botRoutes, prefix)
    const allowedChatIds = validateAllowedGroups(rawBot.allowedGroups, prefix)

    if (
      rawBot.allowGroupPrefixWithoutMention !== undefined &&
      typeof rawBot.allowGroupPrefixWithoutMention !== 'boolean'
    ) {
      throw new Error(`${prefix}的 allowGroupPrefixWithoutMention 必须是布尔值`)
    }
    const allowGroupPrefixWithoutMention = Boolean(rawBot.allowGroupPrefixWithoutMention)

    let groupReplyMode: GroupReplyMode = 'in-place'
    if (rawBot.groupReplyMode !== undefined) {
      if (rawBot.groupReplyMode !== 'in-place' && rawBot.groupReplyMode !== 'owner-dm') {
        throw new Error(`${prefix}的 groupReplyMode 仅支持 in-place 或 owner-dm`)
      }
      groupReplyMode = rawBot.groupReplyMode
    }

    if (rawBot.autoConnect !== undefined && typeof rawBot.autoConnect !== 'boolean') {
      throw new Error(`${prefix}的 autoConnect 必须是布尔值`)
    }
    const autoConnect = rawBot.autoConnect !== false

    const owner = validateOwner(rawBot.owner, appId, prefix)

    validatedBots.push({
      name,
      appId,
      domain,
      targetBot,
      webhookUrl,
      botRoutes,
      allowedChatIds,
      allowGroupPrefixWithoutMention,
      groupReplyMode,
      autoConnect,
      owner
    })
  }

  return {
    schemaVersion: CONFIG_BACKUP_SCHEMA_VERSION,
    exportedAt: parsed.exportedAt,
    bots: validatedBots
  }
}
