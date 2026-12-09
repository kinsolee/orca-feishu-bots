// Activity Tab sub-view 2 (`用量统计` — Plan B): daily rollup summary, multi-dimension breakdowns, and refresh.
import { Button, Card, EmptyState, KeyValue, read, Row, Select, Spinner, Stack, Text, type KeyValueItem } from 'orca'
import { formatCostUsd, formatTokenCount } from '../core/pricing'
import type { BridgeSnapshot, TimeRangePreset, UsageBreakdownRow, UsageSceneFilter } from '../types'
import {
  refreshUsageAttribution,
  updateUsageFilter,
  usageFilterAtom,
  usageLoadingAtom,
  usageRefreshingAtom,
  usageReportAtom
} from './state'

const TIME_RANGE_OPTIONS: readonly { value: TimeRangePreset; label: string }[] = [
  { value: 'today', label: '今日' },
  { value: '7d', label: '近 7 天' },
  { value: '30d', label: '近 30 天' },
  { value: 'all', label: '全部' }
]

const SCENE_OPTIONS: readonly { value: UsageSceneFilter; label: string }[] = [
  { value: 'all', label: '全部场景' },
  { value: 'p2p', label: '私聊' },
  { value: 'group', label: '群聊' },
  { value: 'group-owner-dm', label: '群聊→私聊' }
]

function formatBreakdownValue(row: UsageBreakdownRow): string {
  const parts: string[] = []
  if (row.requests > 0) parts.push(`${row.requests} 次`)
  parts.push(`${formatTokenCount(row.totalTokens)} tok`)
  const cost = formatCostUsd(row.costUsd, row.hasUnpricedModels)
  if (cost !== '—' || row.hasUnpricedModels) parts.push(cost)
  return parts.join(' · ')
}

function BreakdownCard(props: { title: string; label: string; rows: readonly UsageBreakdownRow[] }) {
  if (props.rows.length === 0) return null
  const items: KeyValueItem[] = props.rows.slice(0, 12).map((row) => ({
    label: row.label,
    value: formatBreakdownValue(row)
  }))
  return (
    <Card title={props.title}>
      <KeyValue label={props.label} items={items} />
    </Card>
  )
}

export function UsageView(props: { snapshot: BridgeSnapshot }) {
  const filter = read(usageFilterAtom)
  const report = read(usageReportAtom)
  const loading = read(usageLoadingAtom)
  const refreshing = read(usageRefreshingAtom)
  const usageEnabled = props.snapshot.settings.enableUsageAttribution !== false

  const botOptions = [
    { value: 'all', label: '全部机器人' },
    ...props.snapshot.bots.map((b) => ({ value: b.id, label: b.name }))
  ]

  return (
    <Stack gap="sm">
      <Row gap="xs" align="center" justify="between" wrap>
        <Row gap="xs" wrap>
          {TIME_RANGE_OPTIONS.map((opt) => (
            <Button
              key={opt.value}
              size="xs"
              variant={filter.timeRange === opt.value ? 'solid' : 'outline'}
              tone={filter.timeRange === opt.value ? 'accent' : 'neutral'}
              onPress={() => updateUsageFilter({ timeRange: opt.value })}
            >
              {opt.label}
            </Button>
          ))}
        </Row>
        <Button
          size="xs"
          variant="outline"
          icon="refresh"
          disabled={refreshing || !usageEnabled}
          onPress={refreshUsageAttribution}
        >
          {refreshing ? '补算中…' : '刷新补算'}
        </Button>
      </Row>

      <Row gap="xs" wrap>
        <Select
          label="按飞书机器人筛选"
          labelHidden
          value={filter.botId}
          options={botOptions}
          onChange={(v) => updateUsageFilter({ botId: v })}
        />
        <Select
          label="按聊天场景筛选"
          labelHidden
          value={filter.scene}
          options={SCENE_OPTIONS}
          onChange={(v) => updateUsageFilter({ scene: v as UsageSceneFilter })}
        />
      </Row>

      {loading && !report ? (
        <Stack gap="sm" align="center">
          <Spinner label="正在加载用量统计" />
        </Stack>
      ) : !report || (report.totals.requests === 0 && report.totals.notifications === 0 && report.totals.tokens.total === 0) ? (
        usageEnabled ? (
          <EmptyState title="当前范围内暂无用量记录" description="可切换更长时间范围或点击「刷新补算」归因近 24h 本地日志。" icon="bar-chart-3" />
        ) : (
          <EmptyState
            title="本地用量归因已关闭"
            description="当前仅运行飞书桥接，不扫描 Orca 数据库与本地会话日志。可在插件设置或「数据与连接工具」中开启。"
            icon="bar-chart-3"
          />
        )
      ) : (
        <Stack gap="sm">
          {!usageEnabled ? (
            <Text size="xs" muted>本地用量归因已关闭，以下仅展示历史已保存统计。</Text>
          ) : null}
          <Card title="核心汇总">
            <Stack gap="xs">
              <KeyValue
                label="用量总览"
                items={[
                  {
                    label: '请求统计',
                    value: `${report.totals.requests} 请求（完成 ${report.totals.completed} · 失败/超时 ${report.totals.failedOrTimeout}${
                      report.totals.notifications > 0 ? ` · 推送 ${report.totals.notifications}` : ''
                    }）`
                  },
                  {
                    label: '总 Token',
                    value: `${formatTokenCount(report.totals.tokens.total)}（输入 ${formatTokenCount(report.totals.tokens.input)} / 输出 ${formatTokenCount(report.totals.tokens.output)} / 缓存读 ${formatTokenCount(report.totals.tokens.cacheRead)} / 缓存写 ${formatTokenCount(report.totals.tokens.cacheWrite)}）`
                  },
                  {
                    label: '主 Bot / 下游',
                    value:
                      report.totals.tokens.total > 0
                        ? `主 ${formatTokenCount(report.totals.primaryTokens)} (${Math.round((report.totals.primaryTokens / report.totals.tokens.total) * 100)}%) · 下游 ${formatTokenCount(report.totals.downstreamTokens)} (${Math.round((report.totals.downstreamTokens / report.totals.tokens.total) * 100)}%)`
                        : '0 / 0'
                  },
                  {
                    label: '官方估算参考价',
                    value: formatCostUsd(
                      report.totals.costUsd === 0 && report.totals.hasUnpricedModels ? null : report.totals.costUsd,
                      report.totals.hasUnpricedModels
                    ),
                    tone: report.totals.hasUnpricedModels ? 'warning' : 'accent'
                  }
                ]}
              />
              <Text size="xs" muted>
                {`按官方公开 API 价目表（${report.pricingVersion}，${report.currency}）估算${
                  report.totals.hasUnpricedModels
                    ? `；含 ${formatTokenCount(report.totals.unpricedTokens)} 未公开定价模型 Token 未计价`
                    : ''
                }。`}
              </Text>
            </Stack>
          </Card>

          <BreakdownCard title="按机器人汇总" label="按机器人用量" rows={report.byBot} />
          {report.byTargetBot.length > 1 ? (
            <BreakdownCard title="按目标 Orca Bot 汇总" label="按目标 Bot 用量" rows={report.byTargetBot} />
          ) : null}
          <BreakdownCard title="按聊天场景汇总" label="按场景用量" rows={report.byScene} />
          <BreakdownCard title="按模型汇总" label="按模型用量" rows={report.byModel} />

          {report.byDay.length > 0 ? (
            <Card title="按天趋势">
              <KeyValue
                label="每日用量趋势"
                items={report.byDay.slice(0, 14).map((d) => ({
                  label: d.date,
                  value: `${d.requests} 请求 · ${formatTokenCount(d.totalTokens)} tok · ${formatCostUsd(
                    d.costUsd === 0 && d.hasUnpricedModels ? null : d.costUsd,
                    d.hasUnpricedModels
                  )}`
                }))}
              />
            </Card>
          ) : null}
        </Stack>
      )}
    </Stack>
  )
}
