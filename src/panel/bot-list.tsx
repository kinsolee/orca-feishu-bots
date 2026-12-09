// Clean MECE Bot List for Tab 1 (`机器人`): exception-first summary + max 1 status per bot.
import { Badge, Button, Callout, List, ListItem, read, Row, Stack, Text, type Tone } from 'orca'
import { resolveAgentPlatform } from '../core/agent-platforms'
import type { BotProfileSnapshot, LocalOrcaBot } from '../types'
import { busyAtom, openBotDetail, reconnectBot } from './state'

const CONN_BADGES: Record<BotProfileSnapshot['connection']['state'], { label: string; tone: Tone }> = {
  connected: { label: '在线', tone: 'success' },
  connecting: { label: '连接中', tone: 'warning' },
  error: { label: '连接异常', tone: 'danger' },
  offline: { label: '已断开', tone: 'neutral' }
}

const OWNER_BADGES: Record<BotProfileSnapshot['ownerStatus'], { label: string; tone: Tone }> = {
  paired: { label: '已认主', tone: 'success' },
  awaiting_first_dm: { label: '待私聊确认', tone: 'warning' },
  unpaired: { label: '未认主', tone: 'neutral' }
}

export const connectionBadge = (state: BotProfileSnapshot['connection']['state']) => CONN_BADGES[state]
export const ownerBadge = (status: BotProfileSnapshot['ownerStatus']) => OWNER_BADGES[status]

type BotPrimaryStatus =
  | { kind: 'badge'; label: string; tone: Tone; needsAttention: boolean }
  | { kind: 'text'; label: string; tone: Tone; needsAttention: false }

export function resolveBotPrimaryStatus(bot: BotProfileSnapshot): BotPrimaryStatus {
  if (!bot.hasAppSecret) return { kind: 'badge', label: '待补 Secret', tone: 'warning', needsAttention: true }
  if (bot.connection.state === 'error') return { kind: 'badge', label: '连接异常', tone: 'danger', needsAttention: true }
  if (bot.ownerStatus !== 'paired') return { kind: 'badge', label: '待认主', tone: 'warning', needsAttention: true }
  if (!bot.webhookUrlPreview) return { kind: 'badge', label: '待接入', tone: 'warning', needsAttention: true }
  if (bot.connection.state === 'connecting') return { kind: 'badge', label: '连接中', tone: 'warning', needsAttention: false }
  if (bot.connection.state === 'offline') return { kind: 'badge', label: '已断开', tone: 'neutral', needsAttention: true }
  if (bot.stats.inFlight > 0) return { kind: 'text', label: `${bot.stats.inFlight} 处理中`, tone: 'accent', needsAttention: false }
  return { kind: 'badge', label: '在线', tone: 'success', needsAttention: false }
}

export function BotList(props: {
  bots: readonly BotProfileSnapshot[]
  localOrcaBots?: readonly LocalOrcaBot[]
  selectedId: string | null
}) {
  const busy = read(busyAtom)
  const localBots = props.localOrcaBots ?? []
  const platformByTarget = new Map<string, string>()
  for (const lb of localBots) {
    if (lb.agent?.trim()) {
      platformByTarget.set(lb.name.toLowerCase(), resolveAgentPlatform(lb.agent).label)
    }
  }

  const issueBots = props.bots.filter((b) => resolveBotPrimaryStatus(b).needsAttention)
  const firstIssueBot = issueBots[0]
  const disconnectedOnly =
    issueBots.length > 0 &&
    issueBots.every((b) => b.hasAppSecret && b.ownerStatus === 'paired' && Boolean(b.webhookUrlPreview) && (b.connection.state === 'offline' || b.connection.state === 'error'))

  return (
    <Stack gap="sm">
      {firstIssueBot ? (
        <Callout tone="warning" icon="warning">
          <Row justify="between" align="center" gap="xs" wrap>
            <Text size="xs">
              {issueBots.length === 1
                ? `「${firstIssueBot.name}」${resolveBotPrimaryStatus(firstIssueBot).label}`
                : `${issueBots.length} 个机器人待处理（首个：${firstIssueBot.name}）`}
            </Text>
            <Row gap="xs">
              {disconnectedOnly ? (
                <Button size="xs" variant="outline" disabled={busy} onPress={() => reconnectBot()}>
                  重连
                </Button>
              ) : null}
              <Button size="xs" variant="outline" onPress={() => openBotDetail(firstIssueBot.id)}>
                查看处理
              </Button>
            </Row>
          </Row>
        </Callout>
      ) : null}

      <List label="飞书机器人列表">
        {props.bots.map((bot) => {
          const status = resolveBotPrimaryStatus(bot)
          const platformLabel = platformByTarget.get(bot.targetBot.trim().toLowerCase())
          const description = platformLabel ? `绑定 ${bot.targetBot} · ${platformLabel}` : `绑定 ${bot.targetBot}`
          return (
            <ListItem
              key={bot.id}
              title={bot.name}
              description={description}
              icon="bot"
              current={bot.id === props.selectedId}
              onPress={() => openBotDetail(bot.id)}
            >
              {status.kind === 'badge' ? (
                <Badge tone={status.tone}>{status.label}</Badge>
              ) : (
                <Text size="xs" tone={status.tone}>{status.label}</Text>
              )}
            </ListItem>
          )
        })}
      </List>
    </Stack>
  )
}
