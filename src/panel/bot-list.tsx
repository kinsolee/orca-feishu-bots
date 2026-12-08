// Compact multi-bot overview list component.
import { Badge, List, ListItem, Row, Text, type Tone } from 'orca'
import type { BotProfileSnapshot } from '../types'
import { selectBot } from './state'

export function connectionBadge(state: BotProfileSnapshot['connection']['state']): { label: string; tone: Tone } {
  switch (state) {
    case 'connected':
      return { label: '在线', tone: 'success' }
    case 'connecting':
      return { label: '连接中', tone: 'warning' }
    case 'error':
      return { label: '异常', tone: 'danger' }
    default:
      return { label: '离线', tone: 'neutral' }
  }
}

export function ownerBadge(status: BotProfileSnapshot['ownerStatus']): { label: string; tone: Tone } {
  switch (status) {
    case 'paired':
      return { label: '已认主', tone: 'success' }
    case 'awaiting_first_dm':
      return { label: '待私聊', tone: 'warning' }
    default:
      return { label: '未认主', tone: 'neutral' }
  }
}

export function BotList(props: { bots: readonly BotProfileSnapshot[]; selectedId: string | null }) {
  return (
    <List label="飞书机器人列表">
      {props.bots.map((bot) => {
        const conn = bot.hasAppSecret
          ? connectionBadge(bot.connection.state)
          : { label: '待补填 Secret', tone: 'warning' as const }
        const owner = ownerBadge(bot.ownerStatus)
        return (
          <ListItem
            key={bot.id}
            title={bot.name}
            description={`${bot.targetBot} · ${bot.appId}`}
            icon="bot"
            current={bot.id === props.selectedId}
            onPress={() => selectBot(bot.id)}
          >
            <Row gap="xs" align="center">
              <Badge tone={conn.tone}>{conn.label}</Badge>
              <Badge tone={owner.tone}>{owner.label}</Badge>
              {bot.stats.inFlight > 0 ? <Text size="xs" tone="accent">{bot.stats.inFlight} 处理中</Text> : null}
            </Row>
          </ListItem>
        )
      })}
    </List>
  )
}
