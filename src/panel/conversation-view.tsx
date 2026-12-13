// Conversation drill-down: Feishu turns of one conversation, relay hops, and on-demand read-only local Orca session context.
import { Badge, Box, Button, read, RelativeTime, Row, Spinner, Stack, Text } from 'orca'
import { formatCostUsd, formatTokenCount } from '../core/pricing'
import type { BridgeSnapshot, RequestSummary } from '../types'
import { formatRelayTotals, relayTotalsByRoot, requestBadge, RequestUsageDetails, sceneLabel } from './request-feed'
import {
  conversationDetailAtom,
  conversationRequestAtom,
  goBackToRoot,
  loadLocalContext,
  localContextAtom,
  localContextLoadingAtom,
  openBotWorkspace
} from './state'

const SOURCE_LABELS = { journal: 'Orca 会话库', native: '本地原生日志' } as const

function turnCard(req: RequestSummary, current: boolean) {
  const badge = requestBadge(req)
  return (
    <Box key={req.requestId} padding="sm" border radius="md" background={current ? 'accent' : 'card'}>
      <Stack gap="xs">
        <Row justify="between" align="center" gap="xs">
          <Row gap="xs" align="center" wrap>
            <Badge tone={badge.tone}>{badge.label}</Badge>
            <Text size="xs" weight="semibold">{req.kind === 'notify' ? req.botName : req.senderName}</Text>
            <Text size="xs" muted>{sceneLabel(req)}</Text>
          </Row>
          <Text size="xs" muted><RelativeTime at={req.createdAt} format="short" /></Text>
        </Row>
        {req.promptFull ?? req.promptSummary ? <Text size="xs">{req.promptFull ?? req.promptSummary}</Text> : null}
        {req.errorMessage ? (
          <Text size="xs" tone="danger">{req.errorMessage}</Text>
        ) : (req.answerFull ?? req.answerPreview) ? (
          <Text size="xs" muted>{`${req.targetBot}：${req.answerFull ?? req.answerPreview}`}</Text>
        ) : null}
      </Stack>
    </Box>
  )
}

export function ConversationView(props: { snapshot: BridgeSnapshot }) {
  const req = read(conversationRequestAtom)
  const detail = read(conversationDetailAtom)
  const ctx = read(localContextAtom)
  const ctxLoading = read(localContextLoadingAtom)
  if (!req) return null

  const usageEnabled = props.snapshot.settings.enableUsageAttribution !== false
  const hasLocalBot = props.snapshot.localOrcaBots.some((b) => b.name.toLowerCase() === req.targetBot.toLowerCase())
  const relayHops = detail?.relayHops ?? []
  const relayTotals = relayHops.length > 0 ? [...relayTotalsByRoot(relayHops).values()][0] : undefined

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="xs">
        <Button size="xs" variant="ghost" onPress={goBackToRoot}>← 动态</Button>
        <Row gap="xs" align="center">
          {hasLocalBot ? (
            <Button size="xs" variant="outline" icon="folder" onPress={() => openBotWorkspace(req.targetBot)}>
              打开 Bot 工作区
            </Button>
          ) : null}
          {usageEnabled ? (
            <Button size="xs" variant="outline" icon="file-text" disabled={ctxLoading} onPress={loadLocalContext}>
              {ctxLoading ? '读取中…' : ctx ? '刷新会话' : '本地会话'}
            </Button>
          ) : null}
        </Row>
      </Row>

      <Row gap="xs" align="center" wrap>
        <Text size="sm" weight="semibold">{req.botName}</Text>
        {req.targetBot.toLowerCase() !== req.botName.toLowerCase() ? <Text size="xs" muted>{`→ ${req.targetBot}`}</Text> : null}
        <Text size="xs" muted>{sceneLabel(req)}</Text>
      </Row>

      <RequestUsageDetails req={req} />

      {relayTotals ? (
        <Stack gap="xs">
          <Text size="xs" weight="medium">{`群聊接力链 · ${formatRelayTotals(relayTotals)}`}</Text>
          {relayHops.map((hop, idx) => (
            <Row key={hop.requestId} justify="between" align="center" gap="xs">
              <Text size="xs" muted truncate>{`${idx + 1}. ${hop.targetBot}${hop.requestId === req.requestId ? '（当前）' : ''}`}</Text>
              <Text size="xs" muted>
                {hop.usage
                  ? `${formatTokenCount(hop.usage.total.total)} · ${formatCostUsd(hop.usage.costUsd, Boolean(hop.usage.hasUnpricedModels))}`
                  : '—'}
              </Text>
            </Row>
          ))}
        </Stack>
      ) : null}

      {ctxLoading && !ctx ? (
        <Spinner label="正在读取本地会话" />
      ) : ctx ? (
        <Stack gap="xs">
          <Text size="xs" weight="medium">
            {ctx.source === 'none' ? '本地会话' : `本地会话 · ${SOURCE_LABELS[ctx.source]}`}
          </Text>
          {ctx.messages.length === 0 ? (
            <Text size="xs" muted>{ctx.reason ?? '没有可显示的消息'}</Text>
          ) : (
            ctx.messages.map((m, idx) => (
              <Box key={`${idx}_${m.at ?? 0}`} padding="sm" border radius="md" background={m.role === 'user' ? 'muted' : 'card'}>
                <Stack gap="xs">
                  <Text size="xs" weight="semibold">{m.role === 'user' ? '收到' : req.targetBot}</Text>
                  <Text size="xs">{m.text}</Text>
                </Stack>
              </Box>
            ))
          )}
        </Stack>
      ) : null}

      <Stack gap="xs">
        <Text size="xs" weight="medium">飞书往来</Text>
        {detail ? (
          detail.items.map((item) => turnCard(item, item.requestId === req.requestId))
        ) : (
          <Spinner label="正在加载会话" />
        )}
      </Stack>
    </Stack>
  )
}
