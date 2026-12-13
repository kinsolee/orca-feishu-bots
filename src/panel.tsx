// Root declarative panel for Orca Feishu Bots (`feishu-bots`) with MECE 2-Tab + iOS Push/Pop navigation.
import { Badge, Button, Callout, EmptyState, Heading, IconButton, read, Row, set, Spinner, Stack, Tab, Tabs, Text, type PanelContext } from 'orca'
import { migratePanelTab } from './types'
import { AddBotForm } from './panel/add-bot'
import { BotDetail, BotEditForm } from './panel/bot-detail'
import { BotList } from './panel/bot-list'
import { ConversationView } from './panel/conversation-view'
import { ActivityView } from './panel/request-feed'
import {
  activeTabAtom,
  noticeAtom,
  openAddView,
  openToolsView,
  routeAtom,
  selectedBotIdAtom,
  setActiveTab,
  setupPanelState,
  snapshotAtom,
  type PanelTab
} from './panel/state'
import { ToolsView } from './panel/tools-view'

export const setup = (ctx: PanelContext): void => setupPanelState(ctx)

export default function FeishuBotsPanel() {
  const snap = read(snapshotAtom)
  const rawTab = read(activeTabAtom)
  const tab: PanelTab = migratePanelTab(rawTab) ?? 'bots'
  const route = read(routeAtom)
  const selectedId = read(selectedBotIdAtom)
  const notice = read(noticeAtom)

  if (!snap) return <Stack gap="sm" align="center"><Spinner label="正在加载 Feishu Bots 状态" /></Stack>

  const selectedBot = snap.bots.find((b) => b.id === selectedId) ?? snap.bots[0] ?? null
  const { totalBots, connectedBots } = snap.stats
  const onlineTone = totalBots === 0 ? 'neutral' : connectedBots === totalBots ? 'success' : 'warning'
  const retainedCount = snap.stats.retainedRequests ?? snap.recentRequests.length

  const noticeBanner = notice ? (
    <Callout tone={notice.tone} icon={notice.tone === 'danger' ? 'error' : 'check'}>
      <Row justify="between" align="center" gap="xs">
        <Text size="xs">{notice.text}</Text>
        <IconButton icon="close" label="关闭提示" size="xs" variant="ghost" onPress={() => set(noticeAtom, null)} />
      </Row>
    </Callout>
  ) : null

  if (route === 'add') {
    return (
      <Stack gap="sm">
        {noticeBanner}
        <AddBotForm bots={snap.bots} localOrcaBots={snap.localOrcaBots} knownWebhookBots={snap.knownWebhookBots} registration={snap.registration} />
      </Stack>
    )
  }

  if (route === 'tools') {
    return (
      <Stack gap="sm">
        {noticeBanner}
        <ToolsView snapshot={snap} />
      </Stack>
    )
  }

  if (route === 'conversation') {
    return (
      <Stack gap="sm">
        {noticeBanner}
        <ConversationView snapshot={snap} />
      </Stack>
    )
  }

  if (route === 'edit' && selectedBot) {
    return (
      <Stack gap="sm">
        {noticeBanner}
        <BotEditForm bot={selectedBot} localOrcaBots={snap.localOrcaBots} knownWebhookBots={snap.knownWebhookBots} />
      </Stack>
    )
  }

  if (route === 'detail' && selectedBot) {
    return (
      <Stack gap="sm">
        {noticeBanner}
        <BotDetail
          bot={selectedBot}
          allBots={snap.bots}
          localOrcaBots={snap.localOrcaBots}
          knownWebhookBots={snap.knownWebhookBots}
          setup={snap.setup}
        />
      </Stack>
    )
  }

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" wrap>
        <Row gap="xs" align="center">
          <Heading level={2}>Feishu Bots</Heading>
          <Badge tone={onlineTone}>{`${connectedBots}/${totalBots} 在线`}</Badge>
        </Row>
        <Row gap="xs" align="center">
          <IconButton icon="add" label="添加机器人" tooltip="添加机器人" size="xs" variant="ghost" onPress={() => openAddView()} />
          <IconButton icon="settings" label="数据与连接工具" tooltip="数据与连接工具" size="xs" variant="ghost" onPress={openToolsView} />
        </Row>
      </Row>

      {noticeBanner}

      {snap.bots.length === 0 ? (
        <EmptyState title="尚未添加飞书机器人" icon="bot">
          <Row gap="xs" wrap>
            <Button size="sm" variant="solid" tone="accent" icon="zap" onPress={() => openAddView('one-click')}>一键创建</Button>
            <Button size="sm" variant="outline" icon="settings" onPress={() => openAddView('manual')}>手动接入</Button>
            <Button size="sm" variant="ghost" icon="upload" onPress={openToolsView}>导入配置</Button>
          </Row>
        </EmptyState>
      ) : (
        <Tabs label="主视图" value={tab} onChange={(v) => setActiveTab(v as PanelTab)}>
          <Tab value="bots" label={`机器人 (${snap.bots.length})`} icon="bot">
            <BotList bots={snap.bots} localOrcaBots={snap.localOrcaBots} selectedId={selectedBot?.id ?? null} />
          </Tab>
          <Tab value="activity" label={`动态 (${retainedCount})`} icon="activity">
            <ActivityView snapshot={snap} />
          </Tab>
        </Tabs>
      )}
    </Stack>
  )
}
