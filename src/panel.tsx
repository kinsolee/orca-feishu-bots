// Thin root declarative panel for Orca Feishu Bots (`feishu-bots`).
import {
  Badge,
  Button,
  Callout,
  EmptyState,
  Heading,
  IconButton,
  read,
  Row,
  set,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  type PanelContext
} from 'orca'
import { AddBotForm } from './panel/add-bot'
import { BackupImportView } from './panel/backup-import'
import { BotDetail } from './panel/bot-detail'
import { BotList } from './panel/bot-list'
import { OwnerAndSetup } from './panel/owner-setup'
import { RequestFeed } from './panel/request-feed'
import {
  activeTabAtom,
  busyAtom,
  noticeAtom,
  openAddView,
  reconnectBot,
  selectedBotIdAtom,
  setActiveTab,
  setupPanelState,
  snapshotAtom,
  type PanelTab
} from './panel/state'

export function setup(ctx: PanelContext): void {
  setupPanelState(ctx)
}

export default function FeishuBotsPanel() {
  const snap = read(snapshotAtom)
  const tab = read(activeTabAtom)
  const selectedId = read(selectedBotIdAtom)
  const busy = read(busyAtom)
  const notice = read(noticeAtom)

  if (!snap) {
    return (
      <Stack gap="sm" align="center">
        <Spinner label="正在加载 Feishu Bots 状态" />
      </Stack>
    )
  }

  const selectedBot = snap.bots.find((b) => b.id === selectedId) ?? snap.bots[0] ?? null
  const onlineTone =
    snap.stats.totalBots === 0
      ? 'neutral'
      : snap.stats.connectedBots === snap.stats.totalBots
        ? 'success'
        : snap.stats.connectedBots > 0
          ? 'warning'
          : 'neutral'

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" wrap>
        <Row gap="xs" align="center">
          <Heading level={2}>Feishu Bots</Heading>
          <Badge tone={onlineTone}>
            {snap.stats.connectedBots}/{snap.stats.totalBots}
          </Badge>
        </Row>
        <Row gap="xs" align="center">
          <Button
            size="xs"
            variant={tab === 'backup' ? 'outline' : 'ghost'}
            icon="database"
            tooltip="备份或导入机器人配置"
            onPress={() => setActiveTab('backup')}
          >
            备份 / 导入
          </Button>
          <IconButton
            icon="add"
            label="添加机器人"
            tooltip="添加机器人"
            size="xs"
            variant="ghost"
            onPress={() => setActiveTab('add')}
          />
          <IconButton
            icon="refresh"
            label="重连全部"
            tooltip="重连全部机器人"
            size="xs"
            variant="ghost"
            disabled={busy || snap.bots.length === 0}
            onPress={() => reconnectBot()}
          />
        </Row>
      </Row>

      {notice ? (
        <Callout tone={notice.tone} icon={notice.tone === 'danger' ? 'error' : 'check'}>
          <Row justify="between" align="center" gap="xs">
            <Text size="xs">{notice.text}</Text>
            <IconButton
              icon="close"
              label="关闭提示"
              size="xs"
              variant="ghost"
              onPress={() => set(noticeAtom, null)}
            />
          </Row>
        </Callout>
      ) : null}

      {snap.bots.length === 0 && tab !== 'add' && tab !== 'backup' ? (
        <EmptyState title="尚未添加飞书机器人" icon="bot">
          <Row gap="xs" wrap>
            <Button
              size="sm"
              variant="solid"
              tone="accent"
              icon="zap"
              onPress={() => openAddView('one-click')}
            >
              一键创建
            </Button>
            <Button
              size="sm"
              variant="outline"
              icon="settings"
              onPress={() => openAddView('manual')}
            >
              手动添加
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon="upload"
              onPress={() => setActiveTab('backup')}
            >
              导入配置
            </Button>
          </Row>
        </EmptyState>
      ) : (
        <Tabs label="主视图" value={tab} onChange={(v) => setActiveTab(v as PanelTab)}>
          <Tab value="bots" label={`机器人 (${snap.bots.length})`} icon="bot">
            <Stack gap="sm">
              <BotList bots={snap.bots} selectedId={selectedBot?.id ?? null} />
              {selectedBot ? (
                <Stack gap="sm">
                  <BotDetail
                    bot={selectedBot}
                    localOrcaBots={snap.localOrcaBots}
                    knownWebhookBots={snap.knownWebhookBots}
                  />
                  <OwnerAndSetup bot={selectedBot} allBots={snap.bots} setup={snap.setup} />
                </Stack>
              ) : null}
            </Stack>
          </Tab>
          <Tab value="add" label="新增" icon="add">
            <AddBotForm
              bots={snap.bots}
              localOrcaBots={snap.localOrcaBots}
              knownWebhookBots={snap.knownWebhookBots}
              registration={snap.registration}
            />
          </Tab>
          <Tab value="requests" label={`请求流 (${snap.recentRequests.length})`} icon="activity">
            <RequestFeed requests={snap.recentRequests} />
          </Tab>
          <Tab value="backup" label="备份/导入" icon="database">
            <BackupImportView bots={snap.bots} />
          </Tab>
        </Tabs>
      )}
    </Stack>
  )
}
