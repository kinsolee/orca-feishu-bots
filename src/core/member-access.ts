import type { BotCoreFields, GroupAccess, MemberIdentity, SenderRole } from '../types'
import { isPlainObject } from './utils'

export const DEFAULT_MEMBER_REJECTION = '这个机器人只接受指定成员的请求，请联系 Kinso'
export const MEMBER_RATE_WINDOW_MS = 60_000
export const MEMBER_RATE_LIMIT = 5

export function neutralizeMemberText(text: string): string {
  return text.replace(/\r\n|[\r\u0085\u000b\u000c\u2028\u2029]/g, '\n')
    .replace(/<<</g, '‹‹‹').replace(/>>>/g, '›››')
    .replace(/\[(\s*owner\s+request\s*)\]/gi, '($1)')
    .replace(/\[\s*sender\s*:/gi, '(Sender:')
}

export function safeMemberLabel(label: string): string {
  return neutralizeMemberText(label).replace(/[\[\]\r\n()]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Member'
}

export function normalizeGroupAccess(raw: unknown): Record<string, GroupAccess> {
  if (raw === undefined) return {}
  if (!isPlainObject(raw)) throw new Error('groupAccess 必须是对象')
  if (Object.keys(raw).length > 100) throw new Error('groupAccess 最多支持 100 个群')
  const result: Record<string, GroupAccess> = Object.create(null)
  for (const [chatId, value] of Object.entries(raw)) {
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(chatId) || !isPlainObject(value)) throw new Error('groupAccess 群配置无效')
    if (value.wake !== 'owner' && value.wake !== 'roster' && value.wake !== 'all') throw new Error('wake 仅支持 owner、roster、all')
    if (value.allRole !== undefined && value.allRole !== 'decider' && value.allRole !== 'member') throw new Error('allRole 仅支持 decider 或 member')
    if (value.roster !== undefined && !Array.isArray(value.roster)) throw new Error('roster 必须是数组')
    const roster = value.roster ?? []
    if (roster.length > 100) throw new Error('每个群的名单最多支持 100 人')
    const seen = new Set<string>()
    result[chatId] = {
      wake: value.wake,
      allRole: value.allRole ?? 'member',
      roster: roster.map((entry) => {
        if (!isPlainObject(entry) || typeof entry.openId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(entry.openId)) throw new Error('名单 openId 无效')
        if (seen.has(entry.openId)) throw new Error('同一群的名单 openId 不可重复')
        seen.add(entry.openId)
        if (typeof entry.label !== 'string' || !entry.label.trim() || entry.label.length > 80) throw new Error('名单 label 必须是 1–80 字符')
        if (entry.role !== 'decider' && entry.role !== 'member') throw new Error('名单 role 仅支持 decider 或 member')
        return { openId: entry.openId, label: entry.label.trim(), role: entry.role }
      })
    }
  }
  return result
}

export function normalizeMemberRejection(raw: unknown): string {
  if (raw === undefined || raw === '') return DEFAULT_MEMBER_REJECTION
  if (typeof raw !== 'string' || raw.length > 500) throw new Error('拒绝文案最多 500 字符')
  return raw.trim() || DEFAULT_MEMBER_REJECTION
}

export function resolveMemberIdentity(params: {
  senderOpenId: string; senderName?: string; ownerOpenId?: string; ownerName?: string; access?: GroupAccess
}): MemberIdentity | undefined {
  if (params.ownerOpenId && params.senderOpenId === params.ownerOpenId) return { role: 'owner', label: safeMemberLabel(params.ownerName || params.senderName || 'Owner') }
  if (!params.senderOpenId) return undefined
  const access = params.access
  if (!access || access.wake === 'owner') return undefined
  const member = access.roster?.find((entry) => entry.openId === params.senderOpenId)
  if (member && (member.role === 'decider' || member.role === 'member')) return { role: member.role, label: safeMemberLabel(member.label) }
  if (access.wake === 'all') return { role: access.allRole === 'decider' ? 'decider' : 'member', label: safeMemberLabel(params.senderName || 'Member') }
  return undefined
}

export function senderHeader(identity: MemberIdentity): string {
  return `[Sender: ${safeMemberLabel(identity.label)} (${identity.role}, verified by Feishu open_id); ${identity.role === 'owner' ? 'the Owner' : 'not the Owner'}]`
}

export function memberPayload(identity?: MemberIdentity): { sender_role?: SenderRole; sender_label?: string } {
  return identity ? { sender_role: identity.role, sender_label: safeMemberLabel(identity.label) } : {}
}

export function rosterLabels(bot: BotCoreFields, chatId: string): ReadonlyMap<string, string> | undefined {
  if (!bot.enableMemberAccess) return undefined
  return new Map((bot.groupAccess?.[chatId]?.roster ?? []).map((entry) => [entry.openId, safeMemberLabel(entry.label)]))
}

export class MemberRateLimiter {
  private readonly windows = new Map<string, number[]>()
  allows(botId: string, openId: string, now: number): boolean {
    return (this.windows.get(JSON.stringify([botId, openId])) ?? []).filter((time) => time > now - MEMBER_RATE_WINDOW_MS).length < MEMBER_RATE_LIMIT
  }
  consume(botId: string, openId: string, now: number): boolean {
    for (const [key, times] of this.windows) if (times.every((time) => time <= now - MEMBER_RATE_WINDOW_MS)) this.windows.delete(key)
    const key = JSON.stringify([botId, openId])
    const times = (this.windows.get(key) ?? []).filter((time) => time > now - MEMBER_RATE_WINDOW_MS)
    if (times.length >= MEMBER_RATE_LIMIT) return false
    this.windows.set(key, [...times, now])
    return true
  }
}
