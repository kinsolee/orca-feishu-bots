// Compact Owner pairing & Bun MCP / Automation setup panel for the selected bot.
import {
  Badge,
  Button,
  Code,
  CodeView,
  Collapsible,
  Input,
  KeyValue,
  read,
  RelativeTime,
  Row,
  Select,
  Stack,
  Text,
  type KeyValueItem
} from 'orca'
import { buildAutomationCommand, buildBotSetupChecklist, buildMcpToolCommand } from '../core/setup-commands'
import type { BotProfileSnapshot, SetupSnapshot } from '../types'
import { ownerBadge } from './bot-list'
import {
  busyAtom,
  copyOwnerFrom,
  copyOwnerSourceAtom,
  generatePairingCode,
  ownerNameDraftAtom,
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
  const owner = bot.ownerPairing
  const ownerState = ownerBadge(bot.ownerStatus)
  const copySource = read(copyOwnerSourceAtom)
  const ownerNameDraft = read(ownerNameDraftAtom)

  const copyCandidates = allBots.filter(
    (other) =>
      other.id !== bot.id &&
      other.domain === bot.domain &&
      other.ownerStatus === 'paired' &&
      Boolean(other.ownerPairing.ownerUnionId)
  )

  const checklist = buildBotSetupChecklist(bot, setup)
  const allSetupReady = checklist.every((step) => step.done)
  const mcpCmd = buildMcpToolCommand(setup.mcpBridgePath, bot.targetBot)
  const autoCmd = buildAutomationCommand(bot.targetBot)

  const ownerItems: KeyValueItem[] = [
    { label: '状态', value: ownerState.label, tone: ownerState.tone }
  ]
  if (owner.ownerOpenId) {
    ownerItems.push({ label: 'Owner ID', value: owner.ownerOpenId, code: true })
  }
  if (owner.ownerName) {
    ownerItems.push({ label: '称呼', value: owner.ownerName })
  }
  if (bot.ownerStatus === 'awaiting_first_dm') {
    ownerItems.push({
      label: '校验方式',
      value: owner.copiedFromBotId ? '同租户 union_id 复用（首次私聊确认）' : '一键创建预绑定（首次私聊确认）'
    })
  }

  return (
    <Stack gap="sm">
      <Collapsible title="Owner 认主" defaultOpen={bot.ownerStatus !== 'paired'}>
        <Stack gap="sm">
          <KeyValue label="Owner 状态" items={ownerItems} />

          {owner.pendingCode ? (
            <Row gap="xs" align="center" wrap>
              <Text size="xs">私聊发送：</Text>
              <Code>{`/pair ${owner.pendingCode.code}`}</Code>
              <Text size="xs" muted>
                过期 <RelativeTime at={owner.pendingCode.expiresAt} format="short" />
              </Text>
            </Row>
          ) : null}

          <Row gap="xs" wrap>
            <Button size="xs" variant="outline" disabled={busy} onPress={() => generatePairingCode(bot.id)}>
              生成配对码
            </Button>
            {bot.ownerStatus !== 'unpaired' ? (
              <Button size="xs" variant="ghost" tone="danger" disabled={busy} onPress={() => revokeOwner(bot.id)}>
                撤销认主
              </Button>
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
              <Button
                size="xs"
                variant="outline"
                disabled={busy || !copySource}
                onPress={() => copyOwnerFrom(copySource, bot.id)}
              >
                复用
              </Button>
            </Row>
          ) : null}

          {bot.ownerStatus === 'paired' ? (
            <Row gap="xs" align="end">
              <Input
                label="Owner 称呼"
                value={ownerNameDraft}
                placeholder={owner.ownerName || 'Owner'}
                onChange={updateOwnerNameDraft}
              />
              <Button
                size="xs"
                variant="outline"
                disabled={busy || !ownerNameDraft.trim()}
                onPress={() => saveOwnerName(bot.id)}
              >
                更新
              </Button>
            </Row>
          ) : null}
        </Stack>
      </Collapsible>

      <Collapsible title="接入向导（Bun MCP & Automation）" defaultOpen={!allSetupReady}>
        <Stack gap="sm">
          <Row gap="xs" wrap>
            {checklist.map((step) => (
              <Badge key={step.id} tone={step.done ? 'success' : 'neutral'}>
                {step.label}
              </Badge>
            ))}
          </Row>
          <CodeView label="1. 挂载 MCP 回传工具" language="bash" code={mcpCmd} wrap />
          <CodeView label="2. 创建 Webhook Automation" language="bash" code={autoCmd} wrap />
        </Stack>
      </Collapsible>
    </Stack>
  )
}
