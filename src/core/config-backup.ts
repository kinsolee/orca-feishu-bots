// Versioned JSON config backup export & strict import validation.
// NEVER reads, accepts, or serializes `appSecret` (secrets stay strictly in OS vault `secrets:own`).
import { normalizeFileRoots } from './outbound-message'
import { normalizeAttachmentLookback } from '../feishu/attachments'
import { normalizeGroupAccess, normalizeMemberRejection } from './member-access'
import {
  CONFIG_BACKUP_SCHEMA_VERSION,
  DEFAULT_SESSION_MODE,
  FEISHU_OPEN_DOMAIN,
  LARK_OPEN_DOMAIN,
  isNeedsYouMode,
  needsYouSettings,
  resolveNeedsYouMode,
  type BotCoreFields,
  type BotProfile,
  type BotSessionMode,
  type ConfigBackupDomain,
  type ConfigBackupOwnerV1,
  type ConfigBackupV1,
  type GroupReplyMode,
  type OwnerPairingState
} from '../types'
import { parseAllowedChatIds } from './guard'
import { parseExtraBotRoutes, VALID_BOT_NAME_RE } from './routes'
import { isPlainObject } from './utils'

export const MAX_IMPORT_BYTES = 180_000
export const MAX_IMPORT_BOTS = 50
export const MAX_ROUTES_PER_BOT = 30
export const MAX_ALLOWED_GROUPS = 200
const MAX_NAME_LEN = 80, MAX_ID_LEN = 128, MAX_OWNER_NAME_LEN = 40, MAX_WEBHOOK_URL_LEN = 2048
const VALID_ID_RE = /^[^\s\x00-\x1f]{1,128}$/
const encoder = new TextEncoder()

export interface ValidatedImportBot extends BotCoreFields { owner: OwnerPairingState | null }
export interface ValidatedConfigBackup {
  schemaVersion: typeof CONFIG_BACKUP_SCHEMA_VERSION
  exportedAt?: string
  bots: ValidatedImportBot[]
}

export const domainToBackupKey = (domain: string): ConfigBackupDomain =>
  domain.trim().toLowerCase().includes('larksuite.com') ? 'lark' : 'feishu'

export function backupDomainToUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const n = raw.trim().toLowerCase().replace(/\/+$/, '')
  return n === 'feishu' || n === FEISHU_OPEN_DOMAIN ? FEISHU_OPEN_DOMAIN : n === 'lark' || n === LARK_OPEN_DOMAIN ? LARK_OPEN_DOMAIN : null
}

const pickDefined = <T extends Record<string, unknown>>(obj: T): Partial<T> =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>

function buildOwnerRecord(
  vals: Pick<OwnerPairingState, 'ownerOpenId' | 'ownerDmChatId' | 'ownerUnionId' | 'ownerName' | 'pairedAt' | 'expectedOwnerOpenId' | 'expectedOwnerUnionId' | 'expectedOwnerAppId' | 'expectedOwnerSetAt'>,
  appId: string
): ConfigBackupOwnerV1 | null {
  if (vals.ownerOpenId) {
    return pickDefined({
      ownerOpenId: vals.ownerOpenId, ownerDmChatId: vals.ownerDmChatId,
      ownerUnionId: vals.ownerUnionId, ownerName: vals.ownerName, pairedAt: vals.pairedAt
    }) as ConfigBackupOwnerV1
  }
  if (vals.expectedOwnerOpenId || vals.expectedOwnerUnionId) {
    return pickDefined({
      expectedOwnerOpenId: vals.expectedOwnerOpenId, expectedOwnerUnionId: vals.expectedOwnerUnionId,
      expectedOwnerAppId: vals.expectedOwnerAppId ?? appId, expectedOwnerSetAt: vals.expectedOwnerSetAt, ownerName: vals.ownerName
    }) as ConfigBackupOwnerV1
  }
  return null
}

export function buildConfigBackup(
  bots: readonly BotProfile[],
  getOwnerState: (botId: string) => OwnerPairingState,
  now = Date.now()
): ConfigBackupV1 {
  const clean = (s?: string) => s?.trim() || undefined
  const ts = (n?: number) => (typeof n === 'number' && Number.isFinite(n) ? n : undefined)
  return {
    schemaVersion: CONFIG_BACKUP_SCHEMA_VERSION,
    exportedAt: new Date(now).toISOString(),
    includesAppSecrets: false,
    bots: bots.map((bot) => {
      const o = getOwnerState(bot.id)
      return {
        name: bot.name, appId: bot.appId, domain: domainToBackupKey(bot.domain), targetBot: bot.targetBot,
        webhookUrl: bot.webhookUrl,
        ...(bot.groupWebhookUrl?.trim() ? { groupWebhookUrl: bot.groupWebhookUrl.trim() } : {}),
        ...(bot.fastWebhookUrl?.trim() ? { fastWebhookUrl: bot.fastWebhookUrl.trim() } : {}),
        botRoutes: parseExtraBotRoutes(bot.botRoutes).map(({ name, webhookUrl }) => ({ name, webhookUrl })),
        allowedGroups: parseAllowedChatIds(bot.allowedChatIds),
        enableOutboundMessages: bot.enableOutboundMessages === true,
        needsYouMode: resolveNeedsYouMode(bot),
        enableAttachments: bot.enableAttachments === true,
        attachmentLookbackMinutes: normalizeAttachmentLookback(bot.attachmentLookbackMinutes),
        enableMemberAccess: bot.enableMemberAccess === true,
        groupAccess: structuredClone(bot.groupAccess ?? {}),
        memberRejectionText: normalizeMemberRejection(bot.memberRejectionText),
        allowedFileRoots: [...(bot.allowedFileRoots ?? [])],
        allowGroupPrefixWithoutMention: Boolean(bot.allowGroupPrefixWithoutMention),
        groupReplyMode: bot.groupReplyMode === 'owner-dm' ? 'owner-dm' : 'in-place',
        sessionMode: bot.sessionMode === 'new' ? 'new' : DEFAULT_SESSION_MODE,
        autoConnect: bot.autoConnect !== false,
        owner: buildOwnerRecord({
          ownerOpenId: clean(o.ownerOpenId), ownerDmChatId: clean(o.ownerDmChatId), ownerUnionId: clean(o.ownerUnionId),
          ownerName: clean(o.ownerName), pairedAt: ts(o.pairedAt),
          expectedOwnerOpenId: clean(o.expectedOwnerOpenId), expectedOwnerUnionId: clean(o.expectedOwnerUnionId),
          expectedOwnerAppId: clean(o.expectedOwnerAppId), expectedOwnerSetAt: ts(o.expectedOwnerSetAt)
        }, bot.appId)
      }
    })
  }
}

export const serializeConfigBackup = (backup: ConfigBackupV1): string => JSON.stringify(backup, null, 2)

// --- Declarative validators (preserving exact Chinese errors) ---

function reqStr(raw: unknown, missingMsg: string, invalidMsg: string, maxLen: number, re?: RegExp): string {
  if (typeof raw !== 'string') throw new Error(missingMsg)
  const v = raw.trim()
  if (!v || v.length > maxLen || (re && !re.test(v))) throw new Error(invalidMsg)
  return v
}

function optId(raw: unknown, label: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw !== 'string') throw new Error(`${label}必须是字符串`)
  const v = raw.trim()
  if (!v) return undefined
  if (v.length > MAX_ID_LEN || !VALID_ID_RE.test(v)) throw new Error(`${label}格式无效`)
  return v
}

function optTs(raw: unknown, label: string): number | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) throw new Error(`${label}必须是有效的时间戳数字`)
  return Math.round(raw)
}

function optBool(raw: unknown, label: string, fallback: boolean): boolean {
  if (raw === undefined) return fallback
  if (typeof raw !== 'boolean') throw new Error(`${label}必须是布尔值`)
  return raw
}

function httpUrl(raw: unknown, label: string, required: boolean): string {
  if (raw === undefined || raw === null || raw === '') { if (required) throw new Error(`${label}不能为空`); return '' }
  if (typeof raw !== 'string') throw new Error(`${label}必须是字符串`)
  const v = raw.trim()
  if (!v) { if (required) throw new Error(`${label}不能为空`); return '' }
  if (v.length > MAX_WEBHOOK_URL_LEN) throw new Error(`${label}长度超过上限（${MAX_WEBHOOK_URL_LEN} 字符）`)
  let parsed: URL
  try { parsed = new URL(v) } catch { throw new Error(`${label}格式无效（必须为 http:// 或 https:// 链接）`) }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.host) {
    throw new Error(`${label}协议无效（仅支持 http:// 或 https://）`)
  }
  return v
}

function arrOf<T>(raw: unknown, typeErr: string, max: number, maxErr: string, fn: (item: unknown, i: number) => T): T[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new Error(typeErr)
  if (raw.length > max) throw new Error(maxErr)
  return raw.map(fn)
}

function validateOwner(raw: unknown, appId: string, p: string): OwnerPairingState | null {
  if (raw === undefined || raw === null) return null
  if (!isPlainObject(raw)) throw new Error(`${p}的 owner 字段必须是对象或 null`)
  const expectedOwnerAppId = optId(raw.expectedOwnerAppId, `${p}的 owner.expectedOwnerAppId`)
  if (expectedOwnerAppId !== undefined && expectedOwnerAppId !== appId) {
    throw new Error(`${p}的 owner.expectedOwnerAppId (${expectedOwnerAppId}) 与机器人 appId (${appId}) 不一致`)
  }
  let ownerName: string | undefined
  if (raw.ownerName !== undefined && raw.ownerName !== null) {
    if (typeof raw.ownerName !== 'string') throw new Error(`${p}的 owner.ownerName 必须是字符串`)
    const clean = raw.ownerName.trim()
    if (clean.length > MAX_OWNER_NAME_LEN) throw new Error(`${p}的 owner.ownerName 长度不能超过 ${MAX_OWNER_NAME_LEN} 字符`)
    if (clean) ownerName = clean
  }
  return buildOwnerRecord({
    ownerOpenId: optId(raw.ownerOpenId, `${p}的 owner.ownerOpenId`),
    ownerDmChatId: optId(raw.ownerDmChatId, `${p}的 owner.ownerDmChatId`),
    ownerUnionId: optId(raw.ownerUnionId, `${p}的 owner.ownerUnionId`),
    expectedOwnerOpenId: optId(raw.expectedOwnerOpenId, `${p}的 owner.expectedOwnerOpenId`),
    expectedOwnerUnionId: optId(raw.expectedOwnerUnionId, `${p}的 owner.expectedOwnerUnionId`),
    expectedOwnerAppId,
    pairedAt: optTs(raw.pairedAt, `${p}的 owner.pairedAt`),
    expectedOwnerSetAt: optTs(raw.expectedOwnerSetAt, `${p}的 owner.expectedOwnerSetAt`),
    ownerName
  }, appId)
}

export function parseAndValidateConfigBackup(rawJson: string): ValidatedConfigBackup {
  if (typeof rawJson !== 'string' || !rawJson.trim()) throw new Error('请粘贴要导入的 JSON 配置内容')
  if (encoder.encode(rawJson).length > MAX_IMPORT_BYTES) throw new Error(`配置内容过大（超过 ${Math.floor(MAX_IMPORT_BYTES / 1000)} KB 上限）`)
  let parsed: unknown
  try { parsed = JSON.parse(rawJson) } catch { throw new Error('JSON 格式无效，请检查内容是否完整') }
  if (!isPlainObject(parsed)) throw new Error('配置根节点必须是 JSON 对象')
  if (parsed.schemaVersion !== CONFIG_BACKUP_SCHEMA_VERSION) throw new Error(`不支持的配置版本（仅支持 schemaVersion: ${CONFIG_BACKUP_SCHEMA_VERSION}）`)
  if (parsed.includesAppSecrets !== false) throw new Error('备份文件必须声明 includesAppSecrets: false，不支持导入明文密钥')
  if (parsed.exportedAt !== undefined && typeof parsed.exportedAt !== 'string') throw new Error('exportedAt 必须是 ISO 时间字符串')
  if (!Array.isArray(parsed.bots) || parsed.bots.length === 0) throw new Error('配置中未包含任何机器人（bots 必须是非空数组）')
  if (parsed.bots.length > MAX_IMPORT_BOTS) throw new Error(`单次最多导入 ${MAX_IMPORT_BOTS} 个机器人配置`)

  const seenAppIds = new Set<string>()
  const bots = parsed.bots.map((rawBot, i): ValidatedImportBot => {
    const p = `第 ${i + 1} 个机器人`
    if (!isPlainObject(rawBot)) throw new Error(`${p}必须是 JSON 对象`)
    if ('appSecret' in rawBot && rawBot.appSecret !== undefined) {
      throw new Error(`${p}包含明文 appSecret，导入配置禁止携带密钥，请删除该字段并在导入后于面板安全补填`)
    }
    const appId = reqStr(rawBot.appId, `${p}缺少有效的 appId`, `${p}的 appId 格式无效`, MAX_ID_LEN, VALID_ID_RE)
    if (seenAppIds.has(appId)) throw new Error(`导入配置中存在重复的 App ID: ${appId}`)
    seenAppIds.add(appId)

    const domain = backupDomainToUrl(rawBot.domain)
    if (!domain) throw new Error(`${p}的 domain 无效（仅支持 feishu 或 lark）`)
    const seenRoutes = new Set<string>()
    const botRoutes = arrOf(rawBot.botRoutes, `${p}的 botRoutes 必须是数组`, MAX_ROUTES_PER_BOT, `${p}的次要路由数量不能超过 ${MAX_ROUTES_PER_BOT} 条`, (item, j) => {
      const lbl = `${p}的第 ${j + 1} 条次要路由`
      if (!isPlainObject(item)) throw new Error(`${lbl}必须是对象`)
      const rName = reqStr(item.name, `${lbl}缺少有效的 name`, `${lbl}的 Bot 名称格式无效`, MAX_NAME_LEN, VALID_BOT_NAME_RE)
      if (seenRoutes.has(rName.toLowerCase())) throw new Error(`${p}的次要路由存在重复名称: ${rName}`)
      seenRoutes.add(rName.toLowerCase())
      return `${rName}=${httpUrl(item.webhookUrl, `${lbl}的 webhookUrl`, true)}`
    }).join('\n')

    const allowedChatIds = Array.from(new Set(
      arrOf(rawBot.allowedGroups, `${p}的 allowedGroups 必须是字符串数组`, MAX_ALLOWED_GROUPS, `${p}的白名单群数量不能超过 ${MAX_ALLOWED_GROUPS} 个`, (entry, j) =>
        reqStr(entry, `${p}的第 ${j + 1} 个白名单群 ID 必须是字符串`, `${p}的第 ${j + 1} 个白名单群 ID 格式无效`, MAX_ID_LEN, VALID_ID_RE)
      )
    )).join('\n')

    const needsYouMode = rawBot.needsYouMode
    if (needsYouMode !== undefined && !isNeedsYouMode(needsYouMode)) {
      throw new Error(`${p}的 needsYouMode 仅支持 all、urgent-only 或 off`)
    }
    const enableNeedsYou = optBool(rawBot.enableNeedsYou, `${p}的 enableNeedsYou`, false)
    const mode = rawBot.groupReplyMode
    if (mode !== undefined && mode !== 'in-place' && mode !== 'owner-dm') {
      throw new Error(`${p}的 groupReplyMode 仅支持 in-place 或 owner-dm`)
    }
    const sessionMode = rawBot.sessionMode
    if (sessionMode !== undefined && sessionMode !== 'chat' && sessionMode !== 'new') {
      throw new Error(`${p}的 sessionMode 仅支持 chat 或 new`)
    }
    const groupWebhookUrl = httpUrl(rawBot.groupWebhookUrl, `${p}的 groupWebhookUrl`, false)
    if (/[\r\n]/.test(groupWebhookUrl)) throw new Error(`${p}的 groupWebhookUrl格式无效`)
    const fastWebhookUrl = httpUrl(rawBot.fastWebhookUrl, `${p}的 fastWebhookUrl`, false)

    return {
      name: reqStr(rawBot.name, `${p}缺少有效的 name`, `${p}的名称不能为空且不能超过 ${MAX_NAME_LEN} 字符`, MAX_NAME_LEN),
      appId, domain,
      targetBot: reqStr(rawBot.targetBot, `${p}缺少有效的 targetBot`, `${p}的 targetBot 格式无效`, MAX_NAME_LEN, VALID_BOT_NAME_RE),
      webhookUrl: httpUrl(rawBot.webhookUrl, `${p}的 webhookUrl`, false),
      ...(groupWebhookUrl ? { groupWebhookUrl } : {}),
      ...(fastWebhookUrl ? { fastWebhookUrl } : {}),
      botRoutes, allowedChatIds,
      enableOutboundMessages: optBool(rawBot.enableOutboundMessages, `${p}的 enableOutboundMessages`, false),
      ...needsYouSettings(resolveNeedsYouMode({ needsYouMode, enableNeedsYou })),
      enableAttachments: optBool(rawBot.enableAttachments, `${p}的 enableAttachments`, false),
      attachmentLookbackMinutes: normalizeAttachmentLookback(rawBot.attachmentLookbackMinutes),
      enableMemberAccess: optBool(rawBot.enableMemberAccess, `${p}的 enableMemberAccess`, false),
      groupAccess: normalizeGroupAccess(rawBot.groupAccess),
      memberRejectionText: normalizeMemberRejection(rawBot.memberRejectionText),
      allowedFileRoots: normalizeFileRoots(rawBot.allowedFileRoots ?? []),
      allowGroupPrefixWithoutMention: optBool(rawBot.allowGroupPrefixWithoutMention, `${p}的 allowGroupPrefixWithoutMention`, false),
      groupReplyMode: (mode ?? 'in-place') as GroupReplyMode,
      sessionMode: (sessionMode ?? DEFAULT_SESSION_MODE) as BotSessionMode,
      autoConnect: optBool(rawBot.autoConnect, `${p}的 autoConnect`, true),
      owner: validateOwner(rawBot.owner, appId, p)
    }
  })

  return { schemaVersion: CONFIG_BACKUP_SCHEMA_VERSION, exportedAt: parsed.exportedAt, bots }
}
