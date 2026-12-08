// Recent requests and proactive notifications feed using native <RelativeTime />.
import { Badge, Box, EmptyState, RelativeTime, Row, Stack, Text, type Tone } from 'orca'
import type { RequestSummary } from '../types'

function requestBadge(req: RequestSummary): { label: string; tone: Tone } {
  if (req.kind === 'notify') {
    return req.outcome === 'failed' ? { label: '推送失败', tone: 'danger' } : { label: '主动推送', tone: 'accent' }
  }
  if (req.status === 'received' || req.status === 'dispatched') {
    return { label: '处理中', tone: 'accent' }
  }
  if (req.outcome === 'completed') {
    return { label: req.deliveredLate ? '迟到完成' : '完成', tone: 'success' }
  }
  if (req.outcome === 'timeout') {
    return { label: '超时', tone: 'warning' }
  }
  return { label: '失败', tone: 'danger' }
}

export function RequestFeed(props: { requests: readonly RequestSummary[] }) {
  if (props.requests.length === 0) {
    return <EmptyState title="暂无请求记录" icon="activity" />
  }

  return (
    <Stack gap="xs">
      {props.requests.slice(0, 20).map((req) => {
        const badge = requestBadge(req)
        return (
          <Box key={req.requestId} padding="sm" border radius="md" background="card">
            <Stack gap="xs">
              <Row justify="between" align="center" gap="xs">
                <Row gap="xs" align="center" wrap>
                  <Badge tone={badge.tone}>{badge.label}</Badge>
                  <Text size="xs" weight="semibold">
                    {req.botName}
                  </Text>
                  <Text size="xs" muted>
                    {req.chatType === 'p2p' ? '私聊' : req.repliedToOwnerDm ? '群聊→私聊' : '群聊'}
                  </Text>
                </Row>
                <Text size="xs" muted>
                  <RelativeTime at={req.createdAt} format="short" />
                </Text>
              </Row>
              {req.promptSummary ? (
                <Text size="xs" truncate>
                  {req.promptSummary}
                </Text>
              ) : null}
              {req.errorMessage ? (
                <Text size="xs" tone="danger" truncate>
                  {req.errorMessage}
                </Text>
              ) : req.deliveryError ? (
                <Text size="xs" tone="warning" truncate>
                  {req.deliveryError}
                </Text>
              ) : req.answerPreview ? (
                <Text size="xs" muted truncate>
                  {req.answerPreview}
                </Text>
              ) : null}
            </Stack>
          </Box>
        )
      })}
    </Stack>
  )
}
