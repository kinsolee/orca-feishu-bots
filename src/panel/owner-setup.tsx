// Compact Owner pairing & Bun MCP / Automation setup panel for the selected bot.
import { Badge, Button, Code, CodeView, Collapsible, Input, KeyValue, read, RelativeTime, Row, Select, Stack, Text, type KeyValueItem } from 'orca'
import {
  buildAutomationCommand,
  buildBotSetupChecklist,
  buildMcpToolCommand,
  buildStreamableHttpMcpEndpoint
} from '../core/setup-commands'
import type { BotProfileSnapshot, SetupSnapshot } from '../types'
import { ownerBadge } from './bot-list'
import {
  busyAtom,
  copyOwnerFrom,
  draftsAtom,
  generatePairingCode,
  revokeOwner,
  saveOwnerName,
  setCopyOwnerSource,
  updateOwnerNameDraft
} from './state'

export function OwnerAndSetup(props: {
  bot: BotProfileSnapshot
  allBots: readonly BotProfileSnapshot[]
  setup: SetupSnapshot
}) {
  const { bot, allBots, setup } = props
  const busy = read(busyAtom)
  const { copyOwnerSource: copySource, ownerName: ownerNameDraft } = read(draftsAtom)
  const owner = bot.ownerPairing
  const ownerState = ownerBadge(bot.ownerStatus)

  const copyCandidates = allBots.filter(
    (other) => other.id !== bot.id && other.domain === bot.domain && other.ownerStatus === 'paired' && Boolean(other.ownerPairing.ownerUnionId)
  )
  const checklist = buildBotSetupChecklist(bot, setup)
  const ownerItems: KeyValueItem[] = [
    { label: '状态', value: ownerState.label, tone: ownerState.tone },
    ...(owner.ownerOpenId ? [{ label: 'Owner ID', value: owner.ownerOpenId, code: true }] : []),
    ...(owner.ownerName ? [{ label: '称呼', value: owner.ownerName }] : []),
    ...(bot.ownerStatus === 'awaiting_first_dm'
      ? [{ label: '校验方式', value: owner.copiedFromBotId ? '同租户 union_id 复用（首次私聊确认）' : '一键创建预绑定（首次私聊确认）' }]
      : [])
  ]

  return (
    <Stack gap="sm">
      <Collapsible title="Owner 认主" defaultOpen={bot.ownerStatus !== 'paired'}>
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

      <Collapsible title="接入向导（Bun MCP & Automation）" defaultOpen={!checklist.every((step) => step.done)}>
        <Stack gap="sm">
          <Row gap="xs" wrap>
            {checklist.map((step) => (
              <Badge key={step.id} tone={step.done ? 'success' : 'neutral'}>{step.label}</Badge>
            ))}
          </Row>
          <CodeView label="1. 挂载 MCP 回传工具（极简 stdio 代理）" language="bash" code={buildMcpToolCommand(setup.mcpBridgePath, bot.targetBot)} wrap />
          <Text size="xs" muted>
            脚本自动同步至固定路径 ~/.orca-feishu-bots/mcp-bridge.ts（插件升级不断链）；也可直连本机 Streamable HTTP {buildStreamableHttpMcpEndpoint(setup.callbackUrl)}（Bearer Token 见 ~/.orca-feishu-bots/runtime.json）以消除 stdio 冷启动。
          </Text>
          <CodeView label="2. 创建 Webhook Automation" language="bash" code={buildAutomationCommand(bot.targetBot, bot.sessionMode)} wrap />
        </Stack>
      </Collapsible>
    </Stack>
  )
}
