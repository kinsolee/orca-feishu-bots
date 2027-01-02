// Transient `⚙` Data & Connection Tools subpage: connection service, history compact/prune/clear, backup/import.
import { Button, Callout, Card, Heading, KeyValue, read, Row, Select, set, Stack, Switch, Text, type KeyValueItem } from 'orca'
import { isGroupRelayEnabled, resolveGroupRelayMaxRounds } from '../core/group-relay'
import { RELIABLE_RELAY_DIRECTION_MAX, RELIABLE_RELAY_MAX, RELIABLE_RELAY_TOPIC_DAILY_MAX, type BridgeSnapshot } from '../types'
import { BackupImportView } from './backup-import'
import {
  busyAtom,
  changeRelay,
  confirmHistoryActionAtom,
  formatBytesCompact,
  goBackToRoot,
  reconnectBot,
  runClearHistory,
  runCompactHistory,
  runPruneHistory,
  setGroupRelaySettings,
  setUsageAttributionEnabled,
  storageStatsAtom,
  type ConfirmHistoryAction
} from './state'

const GROUP_RELAY_ROUND_OPTIONS = [
  { value: '1', label: '1 轮' },
  { value: '2', label: '2 轮' },
  { value: '3', label: '3 轮（默认）' },
  { value: '4', label: '4 轮' },
  { value: '5', label: '5 轮（上限）' }
] as const

const CONFIRM_COPY: Readonly<Record<ConfirmHistoryAction, { title: string; tone: 'warning' | 'danger'; button: string }>> = {
  compact: {
    title: '压缩所有已结束明细的冗长正文与调用链节点，保留筛选维度与累计用量？',
    tone: 'warning',
    button: '确认压缩'
  },
  prune_7d: {
    title: '清理 7 天前已结束的请求明细？（按天统计账本将完整保留）',
    tone: 'warning',
    button: '确认清理'
  },
  prune_30d: {
    title: '清理 30 天前已结束的请求明细？（按天统计账本将完整保留）',
    tone: 'warning',
    button: '确认清理'
  },
  prune_all: {
    title: '清理全部已结束的请求明细？（按天统计账本将完整保留，进行中请求不受影响）',
    tone: 'warning',
    button: '确认清理'
  },
  clear: {
    title: '清空所有历史明细、按天用量账本与去重缓存？（不会删除机器人配置、App Secret 和 Owner 认主）',
    tone: 'danger',
    button: '确认清空'
  }
}

export function ToolsView(props: { snapshot: BridgeSnapshot }) {
  const { snapshot } = props
  const busy = read(busyAtom)
  const storage = read(storageStatsAtom)
  const confirmAction = read(confirmHistoryActionAtom)

  const serviceItems: KeyValueItem[] = [
    {
      label: '机器人连接',
      value: `${snapshot.stats.connectedBots}/${snapshot.stats.totalBots} 在线`,
      tone:
        snapshot.stats.totalBots === 0
          ? 'neutral'
          : snapshot.stats.connectedBots === snapshot.stats.totalBots
            ? 'success'
            : 'warning'
    },
    {
      label: '本机回调服务',
      value: snapshot.setup.callbackUrl ?? '未启动',
      code: Boolean(snapshot.setup.callbackUrl)
    }
  ]

  const storageItems: KeyValueItem[] = storage
    ? [
        {
          label: '请求明细',
          value: `${storage.requestCount} 条（已压缩 ${storage.compactedRequestCount} 条 · ${formatBytesCompact(storage.requestsBytes)}）`
        },
        {
          label: '按天账本',
          value: `${storage.rollupDays} 天 / ${storage.rollupBuckets} 维度（${formatBytesCompact(storage.rollupBytes)}）`
        },
        {
          label: '会话与去重',
          value: `${storage.bindingsCount} 会话绑定 · ${storage.dedupeCount} 去重项`
        },
        {
          label: '本地总占用',
          value: formatBytesCompact(storage.totalBytes)
        }
      ]
    : [
        { label: '请求明细', value: `${snapshot.stats.retainedRequests ?? snapshot.recentRequests.length} 条` },
        { label: '会话与去重', value: `${snapshot.stats.bindingsCount} 会话绑定 · ${snapshot.stats.dedupedMessages} 去重项` }
      ]

  const executeConfirmed = async (action: ConfirmHistoryAction) => {
    if (action === 'compact') await runCompactHistory()
    else if (action === 'prune_7d') await runPruneHistory('7d')
    else if (action === 'prune_30d') await runPruneHistory('30d')
    else if (action === 'prune_all') await runPruneHistory('all_settled')
    else await runClearHistory()
  }

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="xs">
        <Button size="xs" variant="ghost" disabled={busy} onPress={goBackToRoot}>← 返回</Button>
        <Heading level={3}>数据与连接工具</Heading>
        <Text size="xs" muted> </Text>
      </Row>

      <Card title="连接与服务">
        <Stack gap="sm">
          <KeyValue label="服务状态" items={serviceItems} />
          <Switch
            label="本地 Token 用量归因"
            checked={snapshot.settings.enableUsageAttribution !== false}
            disabled={busy}
            onChange={(checked) => void setUsageAttributionEnabled(checked)}
          />
          <Switch
            label="群聊多机器人接力"
            checked={isGroupRelayEnabled(snapshot.settings)}
            disabled={busy}
            onChange={(checked) => void setGroupRelaySettings({ enabled: checked })}
          />
          {isGroupRelayEnabled(snapshot.settings) ? (
            <Select
              label="接力最大轮次"
              value={String(resolveGroupRelayMaxRounds(snapshot.settings))}
              options={GROUP_RELAY_ROUND_OPTIONS}
              disabled={busy}
              onChange={(v) => void setGroupRelaySettings({ maxRounds: Number(v) })}
            />
          ) : null}
          <Row justify="end">
            <Button
              size="xs"
              variant="outline"
              icon="refresh"
              disabled={busy || snapshot.bots.length === 0}
              onPress={() => reconnectBot()}
            >
              重连全部机器人
            </Button>
          </Row>
        </Stack>
      </Card>

      {snapshot.relayControl ? (
        <Card title="话题会话">
          <Stack gap="sm">
            <Text>开启后，主人在群里 @ 会自动开话题，话题内免 @ 只叫醒当前接手人。需要已有读群消息权限。建议使用独立的 --runs-in new 群聊自动化，每次通过 ctx 获取本话题历史。</Text>
            {snapshot.relayControl.groups.map(group => (
              <Switch key={group.key} label={group.label + ' · 话题会话'} checked={group.topicSessions === true} disabled={busy}
                onChange={checked => void changeRelay({ group: group.key, topicSessions: checked })} />
            ))}
          </Stack>
        </Card>
      ) : null}

      {snapshot.relayControl ? (
        <Card title="可靠交接与超时">
          <Stack gap="sm">
            <Text>{`仅对白名单群单独启用。每链同方向最多 ${RELIABLE_RELAY_DIRECTION_MAX} 次，同话题所有机器人滚动 24 小时共 ${RELIABLE_RELAY_TOPIC_DAILY_MAX} 次。清空历史保留额度和待处理交接。`}</Text>
            {snapshot.relayControl.groups.map(group => (
              <Select key={group.key} label={group.label} value={String(group.rounds)}
                options={Array.from({ length: RELIABLE_RELAY_MAX + 1 }, (_, i) => ({
                  value: String(i), label: i ? i + ' 轮' : '关闭，沿用全局轮次'
                }))}
                disabled={busy || !isGroupRelayEnabled(snapshot.settings)}
                onChange={v => void changeRelay({ group: group.key, rounds: Number(v) })} />
            ))}
            <Text>原话题决定卡默认关闭。仅向原话题公开已登记的问题和选项，只有配对主人能作答。需同时开启机器人的决定卡。</Text>
            {snapshot.relayControl.groups.map(group => (
              <Switch key={'decision-' + group.key} label={group.label + ' · 原话题决定卡'}
                checked={group.topicDecisions === true}
                disabled={busy || (!group.topicDecisions && (!group.rounds || !isGroupRelayEnabled(snapshot.settings)))}
                onChange={checked => void changeRelay({ group: group.key, topicDecisions: checked })} />
            ))}
            <Text>时限取全局与单机设置的较长值。启用可靠交接或单独设置时限后，每次进度回报都会续期。</Text>
            {snapshot.bots.map(bot => (
              <Select key={bot.id} label={bot.name + ' · 回调时限'} value={String(snapshot.relayControl?.timeouts[bot.id] ?? 0)}
                options={[0, 1, 2, 4, 8, 12, 24].map(h => ({ value: String(h * 3600), label: h ? h + ' 小时' : '沿用全局' }))}
                disabled={busy} onChange={v => void changeRelay({ bot: bot.id, seconds: Number(v) })} />
            ))}
            {snapshot.relayControl.pending.map(row => (
              <Stack key={row.id} gap="xs">
                <Text>{row.label}</Text>
                <Text>{row.id + ' → ' + row.childId}</Text>
                <Button size="xs" variant="outline" disabled={busy}
                  onPress={() => void changeRelay({ retry: row.id, revision: row.revision, confirmed: row.unknown })}>
                  {row.unknown ? '已核对未送达，重试此步' : '继续交接'}
                </Button>
                {row.unknown ? (
                  <Row gap="xs" wrap>
                    <Button size="xs" variant="outline" disabled={busy}
                      onPress={() => void changeRelay({ retry: row.id, revision: row.revision, confirmed: true, action: 'delivered' })}>
                      已送达，继续
                    </Button>
                    <Button size="xs" variant="outline" disabled={busy}
                      onPress={() => void changeRelay({ retry: row.id, revision: row.revision, confirmed: true, action: 'abandon' })}>
                      放弃
                    </Button>
                  </Row>
                ) : null}
              </Stack>
            ))}
          </Stack>
        </Card>
      ) : null}

      <Card title="历史记录压缩与清理">
        <Stack gap="sm">
          <KeyValue label="本机存储占用" items={storageItems} />
          <Row gap="xs" wrap>
            <Button size="xs" variant="outline" disabled={busy} onPress={() => set(confirmHistoryActionAtom, 'compact')}>
              压缩归档旧明细
            </Button>
            <Button size="xs" variant="outline" disabled={busy} onPress={() => set(confirmHistoryActionAtom, 'prune_7d')}>
              清理 7 天前
            </Button>
            <Button size="xs" variant="outline" disabled={busy} onPress={() => set(confirmHistoryActionAtom, 'prune_30d')}>
              清理 30 天前
            </Button>
            <Button size="xs" variant="ghost" disabled={busy} onPress={() => set(confirmHistoryActionAtom, 'prune_all')}>
              清理全部已结束
            </Button>
            <Button size="xs" variant="ghost" tone="danger" disabled={busy} onPress={() => set(confirmHistoryActionAtom, 'clear')}>
              清空历史与统计
            </Button>
          </Row>

          {confirmAction ? (
            <Callout tone={CONFIRM_COPY[confirmAction].tone} icon="warning">
              <Stack gap="xs">
                <Text size="xs">{CONFIRM_COPY[confirmAction].title}</Text>
                <Row justify="end" gap="xs">
                  <Button size="xs" variant="ghost" disabled={busy} onPress={() => set(confirmHistoryActionAtom, null)}>
                    取消
                  </Button>
                  <Button
                    size="xs"
                    variant="solid"
                    tone={CONFIRM_COPY[confirmAction].tone === 'danger' ? 'danger' : 'accent'}
                    disabled={busy}
                    onPress={() => executeConfirmed(confirmAction)}
                  >
                    {CONFIRM_COPY[confirmAction].button}
                  </Button>
                </Row>
              </Stack>
            </Callout>
          ) : null}
        </Stack>
      </Card>

      <BackupImportView bots={snapshot.bots} />
    </Stack>
  )
}
