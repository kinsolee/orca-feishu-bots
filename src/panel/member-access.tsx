import { Button, Card, Input, Row, Select, Stack, Switch, Text, Textarea, read } from 'orca'
import type { EditBotDraft, GroupAccess, MemberRejection, MemberRole } from '../types'
import { DEFAULT_MEMBER_REJECTION, suggestedMemberLabel } from '../core/member-access'
import { busyAtom, runClearMemberRejections } from './state'

const WAKE_OPTIONS = [
  { value: 'owner', label: '仅 Owner（默认）' },
  { value: 'roster', label: 'Owner 和名单成员' },
  { value: 'all', label: '群内所有人' }
] as const
const ROLE_OPTIONS = [{ value: 'member', label: 'member · 普通成员' }, { value: 'decider', label: 'decider · 决策成员' }] as const
const REJECTION_REASONS: Record<string, string> = { member_denied: '无唤醒权限', member_rate_limited: '请求过于频繁', member_command_denied: '非 Owner 使用本地指令' }

export function MemberAccessEditor(props: {
  draft: EditBotDraft
  rejections: readonly MemberRejection[]
  onChange: (update: (draft: EditBotDraft) => EditBotDraft) => void
}) {
  const { draft, rejections, onChange } = props
  const chatIds = Array.from(new Set(draft.allowedChatIds.split(/[\s,;]+/).filter(Boolean)))
  const clearRejections = async () => {
    await runClearMemberRejections()
    onChange((current) => ({ ...current, groupAccess: { ...current.groupAccess } }))
  }
  const updateGroup = (chatId: string, update: (access: GroupAccess) => GroupAccess) => onChange((current) => ({
    ...current,
    groupAccess: { ...current.groupAccess, [chatId]: update(current.groupAccess?.[chatId] ?? { wake: 'owner' }) }
  }))
  const withMember = (chatId: string, entry: MemberRejection) => (current: EditBotDraft): EditBotDraft => {
    const members = current.groupAccess?.[chatId]?.roster ?? []
    if (members.some((member) => member.openId === entry.openId)) return current
    const access = current.groupAccess?.[chatId] ?? { wake: 'owner' as const }
    return { ...current, groupAccess: { ...current.groupAccess, [chatId]: { ...access, roster: [...members, { openId: entry.openId, label: suggestedMemberLabel(entry.label, entry.openId), role: 'member' }] } } }
  }
  return <Card title="群成员唤醒权限">
    <Stack gap="sm">
      <Switch label="启用群成员授权（默认关闭）" checked={draft.enableMemberAccess === true} onChange={(enabled) => onChange((current) => ({ ...current, enableMemberAccess: enabled }))} />
      <Text size="xs" muted>每个机器人分别设置；open_id 在不同应用间不通用。私聊和本地指令仍仅限 Owner。关闭时名单不生效。</Text>
      <Textarea label="拒绝唤醒文案" value={draft.memberRejectionText ?? ''} placeholder={DEFAULT_MEMBER_REJECTION} rows={2} onChange={(value) => onChange((current) => ({ ...current, memberRejectionText: value }))} />
      {chatIds.length === 0 ? <Text size="xs" muted>先在白名单中添加群 Chat ID，再配置群权限。</Text> : null}
      {rejections.length > 0 ? <Row justify="end">
        <Button size="xs" variant="ghost" disabled={read(busyAtom)} onPress={clearRejections}>清空全部被拒记录</Button>
      </Row> : null}
      {chatIds.map((chatId) => {
        const access = draft.groupAccess?.[chatId] ?? { wake: 'owner' }
        const roster = access.roster ?? []
        const recent = rejections.filter((entry) => entry.chatId === chatId)
        return <Card key={chatId} title={chatId}>
          <Stack gap="sm">
            <Select label="允许谁 @ 唤醒" value={access.wake} options={WAKE_OPTIONS} onChange={(wake) => updateGroup(chatId, (current) => ({ ...current, wake: wake as GroupAccess['wake'] }))} />
            {access.wake === 'all' ? <Select label="名单外成员角色" value={access.allRole ?? 'member'} options={ROLE_OPTIONS} onChange={(role) => updateGroup(chatId, (current) => ({ ...current, allRole: role as MemberRole }))} /> : null}
            {roster.map((entry, index) => <Stack key={String(index)} gap="xs">
              <Input label="成员 open_id" value={entry.openId} onChange={(value) => updateGroup(chatId, (current) => ({ ...current, roster: (current.roster ?? []).map((member, position) => position === index ? { ...member, openId: value.trim() } : member) }))} />
              <Input label="显示名称 label" value={entry.label} onChange={(value) => updateGroup(chatId, (current) => ({ ...current, roster: (current.roster ?? []).map((member, position) => position === index ? { ...member, label: value } : member) }))} />
              <Row gap="xs">
                <Select label="角色" value={entry.role} options={ROLE_OPTIONS} onChange={(role) => updateGroup(chatId, (current) => ({ ...current, roster: (current.roster ?? []).map((member, position) => position === index ? { ...member, role: role as MemberRole } : member) }))} />
                <Button size="xs" variant="ghost" onPress={() => updateGroup(chatId, (current) => ({ ...current, roster: (current.roster ?? []).filter((_, position) => position !== index) }))}>移除</Button>
              </Row>
            </Stack>)}
            <Button size="xs" variant="ghost" disabled={roster.length >= 100} onPress={() => updateGroup(chatId, (current) => ({ ...current, roster: [...(current.roster ?? []), { openId: '', label: '', role: 'member' }] }))}>添加名单成员</Button>
            <Text size="xs" weight="semibold">最近在这个群被拒的人（本机最近 20 条）</Text>
            {recent.length > 0 ? <Text size="xs" muted>昵称来自群资料、可自行修改，加入名单前请按 open_id 核对身份；同一人每分钟只记一次，限流不计入。</Text> : null}
            {recent.length === 0 ? <Text size="xs" muted>暂无记录；会尝试读取群成员姓名，无权限或读取失败时显示“未命名成员”和 open_id。</Text> : null}
            {recent.map((entry) => <Stack key={entry.messageId} gap="xs">
              <Text size="xs">{`${entry.label} · ${entry.openId} · ${REJECTION_REASONS[entry.reason] ?? entry.reason} · ${new Date(entry.at).toLocaleString('zh-CN', { timeZone: 'Asia/Taipei' })}`}</Text>
              <Button size="xs" variant="ghost" disabled={!entry.openId || roster.some((member) => member.openId === entry.openId) || roster.length >= 100} onPress={() => onChange(withMember(chatId, entry))}>加入名单（保存后生效）</Button>
            </Stack>)}
          </Stack>
        </Card>
      })}
    </Stack>
  </Card>
}
