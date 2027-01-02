// Semantic Collapsible sections for Bot Detail: (1) 访问与认主, (3) 接入向导与技术信息.
import { Badge, Button, Code, CodeView, Collapsible, Input, KeyValue, read, RelativeTime, Row, Select, Stack, Text, type KeyValueItem } from 'orca'
import {
  buildAutomationCommand,
  buildBotSetupChecklist,
  buildMcpToolCommand,
  buildStreamableHttpMcpEndpoint
} from '../core/setup-commands'
import { DEFAULT_SESSION_MODE, type BotProfileSnapshot, type SetupSnapshot } from '../types'
import { ownerBadge } from './bot-list'
import {
  busyAtom,
  copyOwnerFrom,
  draftsAtom,
  generatePairingCode,
  refreshBotInfo,
  revokeOwner,
  saveOwnerName,
  setCopyOwnerSource,
  updateOwnerNameDraft
} from './state'

export function AccessAndOwnerSection(props: {
  bot: BotProfileSnapshot
  allBots: readonly BotProfileSnapshot[]
}) {
  const { bot, allBots } = props
  const busy = read(busyAtom)
  const { copyOwnerSource: copySource, ownerName: ownerNameDraft } = read(draftsAtom)
  const owner = bot.ownerPairing
  const ownerState = ownerBadge(bot.ownerStatus)

  const copyCandidates = allBots.filter(
    (other) => other.id !== bot.id && other.domain === bot.domain && other.ownerStatus === 'paired' && Boolean(other.ownerPairing.ownerUnionId)
  )
  const ownerItems: KeyValueItem[] = [
    { label: '认主状态', value: ownerState.label, tone: ownerState.tone },
    ...(owner.ownerOpenId ? [{ label: 'Owner ID', value: owner.ownerOpenId, code: true }] : []),
    ...(owner.ownerName ? [{ label: '称呼', value: owner.ownerName }] : []),
    ...(bot.ownerStatus === 'awaiting_first_dm'
      ? [{ label: '校验方式', value: owner.copiedFromBotId ? '同租户 union_id 复用（首次私聊确认）' : '一键创建预绑定（首次私聊确认）' }]
      : []),
    { label: '白名单群唤醒', value: '需 @ 当前机器人（含 Owner）' }
  ]

  return (
    <Collapsible title="访问与认主" defaultOpen={bot.ownerStatus !== 'paired'}>
      <Stack gap="sm">
        <KeyValue label="Owner 状态" items={ownerItems} />
        {owner.pendingCode ? (
          <Row gap="xs" align="center" wrap>
            <Text size="xs">私聊发送：</Text>
            <Code>{`/pair ${owner.pendingCode.code}`}</Code>
            <Text size="xs" muted>过期 <RelativeTime at={owner.pendingCode.expiresAt} format="short" /></Text>
          </Row>
        ) : null}
        <Row gap="xs" wrap>
          <Button size="xs" variant="outline" disabled={busy} onPress={() => generatePairingCode(bot.id)}>生成配对码</Button>
          {bot.ownerStatus !== 'unpaired' ? (
            <Button size="xs" variant="ghost" tone="danger" disabled={busy} onPress={() => revokeOwner(bot.id)}>撤销认主</Button>
          ) : null}
        </Row>
        {bot.ownerStatus !== 'paired' && copyCandidates.length > 0 ? (
          <Row gap="xs" align="end">
            <Select
              label="复用同租户 Owner"
              value={copySource || undefined}
              placeholder="选择已认主机器人"
              options={copyCandidates.map((b) => ({ value: b.id, label: `${b.name} (${b.targetBot})` }))}
              onChange={setCopyOwnerSource}
            />
            <Button size="xs" variant="outline" disabled={busy || !copySource} onPress={() => copyOwnerFrom(copySource, bot.id)}>复用</Button>
          </Row>
        ) : null}
        {bot.ownerStatus === 'paired' ? (
          <Row gap="xs" align="end">
            <Input label="Owner 称呼" value={ownerNameDraft} placeholder={owner.ownerName || 'Owner'} onChange={updateOwnerNameDraft} />
            <Button size="xs" variant="outline" disabled={busy || !ownerNameDraft.trim()} onPress={() => saveOwnerName(bot.id)}>更新</Button>
          </Row>
        ) : null}
      </Stack>
    </Collapsible>
  )
}

export function SetupAndTechSection(props: {
  bot: BotProfileSnapshot
  setup: SetupSnapshot
}) {
  const { bot, setup } = props
  const busy = read(busyAtom)
  const checklist = buildBotSetupChecklist(bot, setup)
  const techItems: KeyValueItem[] = [
    { label: 'App ID', value: bot.appId, code: true },
    {
      label: 'Bot Open ID',
      value:
        bot.connection.botOpenId ??
        (bot.connection.botInfoStatus === 'retrying'
          ? `重试中 (${bot.connection.botInfoRetryCount})`
          : bot.connection.botInfoStatus === 'error'
            ? '获取失败'
            : '待连接'),
      code: Boolean(bot.connection.botOpenId),
      tone: bot.connection.botInfoStatus === 'error' ? 'danger' : undefined
    },
    { label: '会话模式', value: (bot.sessionMode ?? DEFAULT_SESSION_MODE) === 'new' ? '每次新建 (--runs-in new)' : '热会话复用 (--runs-in chat)' },
    {
      label: '群聊 Webhook',
      value: bot.groupWebhookConfigured ? (bot.groupWebhookUrlPreview || '已配置') : '未配置',
      tone: bot.groupWebhookConfigured ? 'success' : undefined,
      code: Boolean(bot.groupWebhookConfigured)
    },
    {
      label: '轻量快路由',
      value: bot.fastWebhookConfigured ? (bot.fastWebhookUrlPreview || '已配置') : '未配置',
      tone: bot.fastWebhookConfigured ? 'success' : undefined,
      code: Boolean(bot.fastWebhookConfigured)
    }
  ]

  return (
    <Collapsible title="接入向导与技术信息" defaultOpen={!checklist.every((step) => step.done)}>
      <Stack gap="sm">
        <Row gap="xs" wrap>
          {checklist.map((step) => (
            <Badge key={step.id} tone={step.done ? 'success' : 'neutral'}>{step.label}</Badge>
          ))}
        </Row>
        <CodeView label="1. 挂载 MCP 回传工具（stdio 代理）" language="bash" code={buildMcpToolCommand(setup.mcpBridgePath, bot.targetBot)} wrap />
        <Text size="xs" muted>
          固定入口 ~/.orca-feishu-bots/mcp-bridge.ts；亦支持直连 Streamable HTTP {buildStreamableHttpMcpEndpoint(setup.callbackUrl)}（直连无法核对调用会话，不能使用 att / ctx）。
        </Text>
        <CodeView label="2. 创建 Webhook Automation" language="bash" code={buildAutomationCommand(bot.targetBot, bot.sessionMode)} wrap />
        <KeyValue label="技术标识" items={techItems} />
        <Row justify="end">
          <Button
            size="xs"
            variant="ghost"
            icon="refresh"
            disabled={busy || bot.connection.state !== 'connected'}
            onPress={() => refreshBotInfo(bot.id)}
          >
            刷新 Open ID
          </Button>
        </Row>
      </Stack>
    </Collapsible>
  )
}
