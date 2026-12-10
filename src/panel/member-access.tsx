import { Button, Card, Input, Row, Select, Stack, Switch, Text, Textarea } from 'orca'
import type { EditBotDraft, GroupAccess, MemberRejection, MemberRole } from '../types'
import { DEFAULT_MEMBER_REJECTION } from '../core/member-access'

const WAKE_OPTIONS = [
  { value: 'owner', label: '仅 Owner（默认）' },
  { value: 'roster', label: 'Owner 和名单成员' },
  { value: 'all', label: '群内所有人' }
] as const
const ROLE_OPTIONS = [{ value: 'member', label: 'member · 普通成员' }, { value: 'decider', label: 'decider · 决策成员' }] as const

export function MemberAccessEditor(props: {
  draft: EditBotDraft
  rejections: readonly MemberRejection[]
  onChange: (update: (draft: EditBotDraft) => EditBotDraft) => void
}) {
  const { draft, rejections, onChange } = props
  const chatIds = Array.from(new Set(draft.allowedChatIds.split(/[\s,;]+/).filter(Boolean)))
  const updateGroup = (chatId: string, update: (access: GroupAccess) => GroupAccess) => onChange((current) => ({
    ...current,
    groupAccess: { ...current.groupAccess, [chatId]: update(current.groupAccess?.[chatId] ?? { wake: 'owner' }) }
  }))
  return <Card title="群成员唤醒权限">
    <Stack gap="sm">
      <Switch label="启用群成员授权（默认关闭）" checked={draft.enableMemberAccess === true} onChange={(enabled) => onChange((current) => ({ ...current, enableMemberAccess: enabled }))} />
      <Text size="xs" muted>每个机器人分别设置；open_id 在不同应用间不通用。私聊和本地指令仍仅限 Owner。关闭时名单不生效。</Text>
      <Textarea label="拒绝唤醒文案" value={draft.memberRejectionText ?? ''} placeholder={DEFAULT_MEMBER_REJECTION} rows={2} onChange={(value) => onChange((current) => ({ ...current, memberRejectionText: value }))} />
      {chatIds.length === 0 ? <Text size="xs" muted>先在白名单中添加群 Chat ID，再配置群权限。</Text> : null}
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
            {recent.length === 0 ? <Text size="xs" muted>暂无记录；会尝试读取群成员姓名，无权限或读取失败时显示“未命名成员”和 open_id。</Text> : null}
            {recent.map((entry) => <Stack key={entry.messageId} gap="xs">
              <Text size="xs">{`${entry.label} · ${entry.openId} · ${new Date(entry.at).toLocaleString('zh-CN', { timeZone: 'Asia/Taipei' })}`}</Text>
              <Button size="xs" variant="ghost" disabled={!entry.openId || roster.some((member) => member.openId === entry.openId) || roster.length >= 100} onPress={() => updateGroup(chatId, (current) => {
                const members = current.roster ?? []
                return members.some((member) => member.openId === entry.openId) ? current : { ...current, roster: [...members, { openId: entry.openId, label: entry.label, role: 'member' }] }
              })}>加入名单（保存后生效）</Button>
            </Stack>)}
          </Stack>
        </Card>
      })}
    </Stack>
  </Card>
}
