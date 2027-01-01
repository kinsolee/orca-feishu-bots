// iOS Push/Pop Bot Detail & Layered Edit Form. Zero Node built-ins.
import {
  Badge,
  Button,
  Callout,
  Card,
  Checkbox,
  Collapsible,
  IconButton,
  Input,
  KeyValue,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  Stack,
  Switch,
  Text,
  Textarea,
  type KeyValueItem
} from 'orca'
import { lookupKnownWebhookBot } from '../core/routes'
import {
  DEFAULT_SESSION_MODE,
  type BotProfileSnapshot,
  type BotSessionMode,
  type GroupReplyMode,
  type KnownWebhookBotInfo,
  type LocalOrcaBot,
  type SetupSnapshot
} from '../types'
import { connectionBadge } from './bot-list'
import { NeedsYouSelect } from './needs-you-select'
import { DOMAIN_OPTIONS, OrcaBotPicker, WebhookField } from './orca-bot-picker'
import { AccessAndOwnerSection, SetupAndTechSection } from './owner-setup'
import { MemberAccessEditor } from './member-access'
import {
  busyAtom,
  cancelEditMode,
  confirmDeleteBotIdAtom,
  deleteBot,
  disconnectBot,
  draftsAtom,
  EMPTY_ROUTE_DRAFT,
  enterEditMode,
  generatePairingCode,
  goBackToRoot,
  reconnectBot,
  refreshingOrcaBotsAtom,
  refreshOrcaBots,
  removeSecondaryRoute,
  resetEditDraft,
  submitAddSecondaryRoute,
  submitUpdateBot,
  updateEditDraft,
  updateRouteDraft
} from './state'

const GROUP_REPLY_OPTIONS = [
  { value: 'in-place', label: '群内直接引用回复（默认）' },
  { value: 'owner-dm', label: 'Owner 私聊回复（群内不留痕）' }
] as const

const SESSION_MODE_OPTIONS = [
  { value: 'chat', label: '热会话复用 --runs-in chat（默认）' },
  { value: 'new', label: '每次新建会话 --runs-in new' }
] as const

export function BotEditForm(props: {
  bot: BotProfileSnapshot
  localOrcaBots: readonly LocalOrcaBot[]
  knownWebhookBots: Record<string, KnownWebhookBotInfo>
}) {
  const { bot, localOrcaBots, knownWebhookBots } = props
  const busy = read(busyAtom)
  const refreshingBots = read(refreshingOrcaBotsAtom)
  const drafts = read(draftsAtom)
  const draft = drafts.edit
  const primaryRouteConfigured = Boolean(bot.webhookUrlPreview)
  const targetChanged = Boolean(draft.targetBot.trim()) && draft.targetBot.trim().toLowerCase() !== bot.targetBot.trim().toLowerCase()
  const knownWebhook = lookupKnownWebhookBot(knownWebhookBots, draft.targetBot)
  const willReuse = Boolean(knownWebhook && !draft.clearWebhook && !draft.webhookUrl.trim() && (targetChanged || !primaryRouteConfigured))

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="xs">
        <Button size="xs" variant="ghost" disabled={busy} onPress={cancelEditMode}>← 取消</Button>
        <Text size="sm" weight="semibold" truncate>{`编辑 · ${bot.name}`}</Text>
        <Row gap="xs">
          <Button size="xs" variant="ghost" disabled={busy} onPress={() => resetEditDraft(bot)}>重置</Button>
          <Button size="xs" variant="solid" tone="accent" disabled={busy} onPress={() => submitUpdateBot(bot.id)}>保存</Button>
        </Row>
      </Row>

      {drafts.restored.edit ? <Text size="xs" muted>已恢复未保存草稿</Text> : null}

      <Card title="基本连接">
        <Stack gap="sm">
          <Input label="展示名称" value={draft.name} onChange={(v) => updateEditDraft((d) => ({ ...d, name: v }))} />
          <OrcaBotPicker
            label="绑定 Orca Bot"
            value={draft.targetBot}
            customMode={Boolean(draft.targetBotCustom)}
            localOrcaBots={localOrcaBots}
            knownWebhookBots={knownWebhookBots}
            refreshing={refreshingBots}
            onChange={(name, custom) => updateEditDraft((d) => ({ ...d, targetBot: name, targetBotCustom: custom }))}
            onRefresh={refreshOrcaBots}
          />
          {targetChanged && bot.groupWebhookConfigured && !draft.clearGroupWebhook && !draft.groupWebhookUrl?.trim() ? (
            <Callout tone="warning" icon="warning">
              <Text size="xs">更换主 Bot 后仍会沿用原群聊 Webhook。请在高级选项中核对、更换或清空群聊地址。</Text>
            </Callout>
          ) : null}
          <WebhookField
            label="Orca Webhook URL（留空保持不变）"
            value={draft.webhookUrl}
            knownWebhook={knownWebhook}
            showReuseHint={willReuse}
            fallbackPlaceholder={primaryRouteConfigured ? `当前: ${bot.webhookUrlPreview}` : 'https://...'}
            disabled={draft.clearWebhook}
            onChange={(v) => updateEditDraft((d) => ({ ...d, webhookUrl: v }))}
          />
          {primaryRouteConfigured ? (
            <Checkbox
              label="清空已保存的 Webhook URL"
              checked={draft.clearWebhook}
              onChange={(v) => updateEditDraft((d) => ({ ...d, clearWebhook: v, webhookUrl: v ? '' : d.webhookUrl }))}
            />
          ) : null}
          <Input label="Feishu App ID" value={draft.appId} placeholder="cli_xxxx" onChange={(v) => updateEditDraft((d) => ({ ...d, appId: v }))} />
          <Input
            label={bot.hasAppSecret ? 'App Secret（留空保持不变）' : 'App Secret（补填后即可连接）'}
            type="password"
            value={draft.appSecret}
            placeholder={bot.hasAppSecret ? '已加密保存，留空不修改' : '输入飞书应用 App Secret'}
            onChange={(v) => updateEditDraft((d) => ({ ...d, appSecret: v }))}
          />
          <Select label="开放平台区域" value={draft.domain} options={DOMAIN_OPTIONS} onChange={(v) => updateEditDraft((d) => ({ ...d, domain: v }))} />
        </Stack>
      </Card>

      <Collapsible title="高级选项（群策略・会话模式・快路由）" defaultOpen={false}>
        <Stack gap="sm">
          <Switch label="允许 msg 消息及纯文字最终答复（默认关闭）" checked={draft.enableOutboundMessages === true} onChange={(v) => updateEditDraft((d) => ({ ...d, enableOutboundMessages: v }))} />
          <Switch label="主动收发及长答复附件（仅配对后可用，默认关闭）" checked={draft.enableActiveMessaging === true} onChange={(v) => updateEditDraft((d) => ({ ...d, enableActiveMessaging: v }))} />
          {draft.enableActiveMessaging && <Text>{bot.activeRef ? `定时任务专用 ref（仅交给此主 Bot）：${bot.activeRef}` : '保存并配对后，在这里查看定时任务专用 ref。'}</Text>}
          <NeedsYouSelect draft={draft} disabled={!draft.autoConnect} onChange={settings => updateEditDraft(d => ({ ...d, ...settings }))} />
          <Switch label="群附件交给 bot（默认关闭，按需下载）" checked={draft.enableAttachments === true} onChange={(v) => updateEditDraft((d) => ({ ...d, enableAttachments: v }))} />
          <Select label="附件回看时间（分钟）" value={String(draft.attachmentLookbackMinutes ?? 10)} options={[1, 5, 10, 15, 30, 60].map((minutes) => ({ value: String(minutes), label: String(minutes) }))} onChange={(v) => updateEditDraft((d) => ({ ...d, attachmentLookbackMinutes: Number(v) }))} />
          <Textarea label="允许发送文件的根目录（绝对路径，每行一个；留空禁止文件）" value={(draft.allowedFileRoots ?? []).join('\n')} rows={3} onChange={(v) => updateEditDraft((d) => ({ ...d, allowedFileRoots: v.split('\n').map((root) => root.trim()).filter(Boolean) }))} />
          <Select
            label="群聊回复模式"
            value={draft.groupReplyMode}
            options={GROUP_REPLY_OPTIONS}
            onChange={(v) => updateEditDraft((d) => ({ ...d, groupReplyMode: v as GroupReplyMode }))}
          />
          <Textarea
            label="白名单群 Chat ID（逗号或换行分隔）"
            value={draft.allowedChatIds}
            placeholder="oc_xxxx"
            rows={2}
            onChange={(v) => updateEditDraft((d) => ({ ...d, allowedChatIds: v }))}
          />
          <MemberAccessEditor draft={draft} rejections={bot.recentMemberRejections ?? []} onChange={updateEditDraft} />
          <Select
            label="Automation 会话模式"
            value={draft.sessionMode ?? DEFAULT_SESSION_MODE}
            options={SESSION_MODE_OPTIONS}
            onChange={(v) => updateEditDraft((d) => ({ ...d, sessionMode: v as BotSessionMode }))}
          />
          <Input
            label="群聊 Webhook URL（可选，留空保持不变）"
            value={draft.groupWebhookUrl ?? ''}
            placeholder={bot.groupWebhookConfigured ? `当前: ${bot.groupWebhookUrlPreview}` : 'https://...（群聊默认路由）'}
            disabled={Boolean(draft.clearGroupWebhook)}
            onChange={(v) => updateEditDraft((d) => ({ ...d, groupWebhookUrl: v }))}
          />
          {bot.groupWebhookConfigured ? (
            <Checkbox
              label="清空已保存的群聊 Webhook URL"
              checked={Boolean(draft.clearGroupWebhook)}
              onChange={(v) => updateEditDraft((d) => ({ ...d, clearGroupWebhook: v, groupWebhookUrl: v ? '' : d.groupWebhookUrl }))}
            />
          ) : null}
          <Input
            label="轻量快模型 Webhook URL（可选，留空保持不变）"
            value={draft.fastWebhookUrl ?? ''}
            placeholder={bot.fastWebhookConfigured ? `当前: ${bot.fastWebhookUrlPreview}` : 'https://...（自动分流纯转发摘要与短文本轻消息）'}
            disabled={Boolean(draft.clearFastWebhook)}
            onChange={(v) => updateEditDraft((d) => ({ ...d, fastWebhookUrl: v }))}
          />
          {bot.fastWebhookConfigured ? (
            <Checkbox
              label="清空已保存的轻量 Webhook URL"
              checked={Boolean(draft.clearFastWebhook)}
              onChange={(v) => updateEditDraft((d) => ({ ...d, clearFastWebhook: v, fastWebhookUrl: v ? '' : d.fastWebhookUrl }))}
            />
          ) : null}
          <Switch
            label="启动时自动连接"
            checked={draft.autoConnect}
            onChange={(v) => updateEditDraft((d) => ({ ...d, autoConnect: v }))}
          />
        </Stack>
      </Collapsible>
    </Stack>
  )
}

export function BotDetail(props: {
  bot: BotProfileSnapshot
  allBots: readonly BotProfileSnapshot[]
  localOrcaBots: readonly LocalOrcaBot[]
  knownWebhookBots: Record<string, KnownWebhookBotInfo>
  setup: SetupSnapshot
}) {
  const { bot, allBots, localOrcaBots, knownWebhookBots, setup } = props
  const busy = read(busyAtom)
  const refreshingBots = read(refreshingOrcaBotsAtom)
  const drafts = read(draftsAtom)
  const confirmingDelete = read(confirmDeleteBotIdAtom) === bot.id
  const primaryRouteConfigured = Boolean(bot.webhookUrlPreview)

  const conn = bot.hasAppSecret
    ? connectionBadge(bot.connection.state)
    : { label: '待补 Secret', tone: 'warning' as const }

  const ownerSummary =
    bot.ownerStatus === 'paired'
      ? (bot.ownerPairing.ownerName ? `已认主 · ${bot.ownerPairing.ownerName}` : '已认主')
      : bot.ownerStatus === 'awaiting_first_dm'
        ? '待私聊确认'
        : '未认主'

  const groupPolicySummary = `${bot.groupReplyMode === 'owner-dm' ? 'Owner 私聊' : '群内引用回复'} · ${
    bot.allowedChatIds.length > 0 ? `${bot.allowedChatIds.length} 个白名单群` : '未设白名单'
  }`

  const summaryItems: KeyValueItem[] = [
    { label: '开放平台', value: bot.domain.includes('larksuite.com') ? 'Lark' : 'Feishu' },
    { label: '绑定 Orca Bot', value: bot.targetBot, code: true },
    {
      label: 'Owner 认主',
      value: ownerSummary,
      tone: bot.ownerStatus === 'paired' ? 'success' : 'warning'
    },
    { label: '群聊策略', value: groupPolicySummary },
    {
      label: 'Orca 接入',
      value: primaryRouteConfigured ? 'Webhook 已就绪' : '待配置',
      tone: primaryRouteConfigured ? 'success' : 'warning'
    }
  ]

  // Smart Action Banner: strictly at most 1 highest-priority banner; 0 when fully ready.
  const renderSmartBanner = () => {
    if (!bot.hasAppSecret) {
      return (
        <Callout tone="warning" icon="warning">
          <Row justify="between" align="center" gap="xs" wrap>
            <Text size="xs">待补填 App Secret 后方可建立飞书长连接。</Text>
            <Button size="xs" variant="outline" icon="edit" disabled={busy} onPress={() => enterEditMode(bot)}>补填 Secret</Button>
          </Row>
        </Callout>
      )
    }
    if (bot.connection.error) {
      return (
        <Callout tone="danger" icon="error">
          <Text size="xs">{bot.connection.error}</Text>
        </Callout>
      )
    }
    if (bot.ownerStatus !== 'paired') {
      return (
        <Callout tone="warning" icon="warning">
          <Row justify="between" align="center" gap="xs" wrap>
            <Text size="xs">尚未完成 Owner 认主，飞书消息暂不响应。</Text>
            <Button size="xs" variant="outline" disabled={busy} onPress={() => generatePairingCode(bot.id)}>生成配对码</Button>
          </Row>
        </Callout>
      )
    }
    if (!primaryRouteConfigured) {
      return (
        <Callout tone="warning" icon="warning">
          <Row justify="between" align="center" gap="xs" wrap>
            <Text size="xs">尚未配置 Orca Webhook，请参照下方接入向导完成配置。</Text>
            <Button size="xs" variant="outline" icon="edit" disabled={busy} onPress={() => enterEditMode(bot)}>配置 Webhook</Button>
          </Row>
        </Callout>
      )
    }
    return null
  }

  const secondaryRoutes = bot.routes.filter((r) => !r.isDefault)
  const routeDraft = drafts.route.botId === bot.id ? drafts.route : { ...EMPTY_ROUTE_DRAFT, botId: bot.id }
  const hasActiveRouteDraft = Boolean(routeDraft.routeName.trim() || routeDraft.routeNameCustom || routeDraft.webhookUrl.trim())
  const knownRouteWebhook = lookupKnownWebhookBot(knownWebhookBots, routeDraft.routeName)
  const willReuseRoute = Boolean(knownRouteWebhook && !routeDraft.webhookUrl.trim())
  const canSubmitRoute = Boolean(routeDraft.routeName.trim() && (routeDraft.webhookUrl.trim() || willReuseRoute))

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="xs">
        <Button size="xs" variant="ghost" onPress={goBackToRoot}>← 机器人</Button>
        <Button size="xs" variant="outline" icon="edit" disabled={busy} onPress={() => enterEditMode(bot)}>编辑</Button>
      </Row>

      <Card>
        <Stack gap="sm">
          <Row justify="between" align="center" gap="xs" wrap>
            <Stack gap="none">
              <Row gap="xs" align="center" wrap>
                <Text weight="semibold">{bot.name}</Text>
                <Badge tone={conn.tone}>{conn.label}</Badge>
              </Row>
              <Row gap="xs" align="center" wrap>
                <Text size="xs" muted>{`绑定 ${bot.targetBot}`}</Text>
                {bot.connection.lastEventAt ? (
                  <Text size="xs" muted>· 最近事件 <RelativeTime at={bot.connection.lastEventAt} format="short" /></Text>
                ) : null}
              </Row>
            </Stack>
            {bot.connection.state === 'connected' || bot.connection.state === 'connecting' ? (
              <Button size="xs" variant="outline" icon="stop" disabled={busy} onPress={() => disconnectBot(bot.id)}>断开</Button>
            ) : (
              <Button
                size="xs"
                variant="solid"
                tone="accent"
                icon="play"
                disabled={busy || !bot.hasAppSecret}
                tooltip={!bot.hasAppSecret ? '请先编辑补填 App Secret' : undefined}
                onPress={() => reconnectBot(bot.id)}
              >
                连接
              </Button>
            )}
          </Row>

          {renderSmartBanner()}

          <KeyValue label="机器人配置" items={summaryItems} />
        </Stack>
      </Card>

      <AccessAndOwnerSection bot={bot} allBots={allBots} />

      <Collapsible
        title={secondaryRoutes.length > 0 ? `多 Bot 路由 (${secondaryRoutes.length})` : '多 Bot 路由'}
        defaultOpen={hasActiveRouteDraft}
      >
        <Stack gap="sm">
          {secondaryRoutes.length > 0 ? (
            <Stack gap="xs">
              {secondaryRoutes.map((route) => (
                <Row key={route.name} justify="between" align="center" gap="xs">
                  <Row gap="xs" align="center">
                    <Text size="xs" weight="medium">{`/${route.name}`}</Text>
                    <Text size="xs" muted>{route.webhookUrlPreview || '未配置'}</Text>
                  </Row>
                  <IconButton
                    icon="delete"
                    label={`删除次要路由 ${route.name}`}
                    tooltip="删除该次要路由"
                    size="xs"
                    variant="ghost"
                    tone="danger"
                    disabled={busy}
                    onPress={() => removeSecondaryRoute(bot.id, route.name)}
                  />
                </Row>
              ))}
            </Stack>
          ) : null}

          <OrcaBotPicker
            label="次要路由 Orca Bot"
            customLabel="自定义次要路由 Bot 名称"
            refreshLabel="刷新次要路由本地 Orca Bot 列表"
            value={routeDraft.routeName}
            customMode={Boolean(routeDraft.routeNameCustom)}
            localOrcaBots={localOrcaBots}
            knownWebhookBots={knownWebhookBots}
            placeholder="例如：ReviewBot"
            disabled={busy}
            refreshing={refreshingBots}
            onChange={(name, custom) => updateRouteDraft(bot.id, (d) => ({ ...d, routeName: name, routeNameCustom: custom }))}
            onRefresh={refreshOrcaBots}
          />
          <WebhookField
            label="次要路由 Webhook URL"
            value={routeDraft.webhookUrl}
            knownWebhook={knownRouteWebhook}
            showReuseHint={willReuseRoute}
            disabled={busy}
            onChange={(v) => updateRouteDraft(bot.id, (d) => ({ ...d, webhookUrl: v }))}
          />
          <Row justify="end" gap="xs">
            <Button size="xs" variant="outline" icon="add" disabled={busy || !canSubmitRoute} onPress={() => submitAddSecondaryRoute(bot.id)}>
              添加路由
            </Button>
          </Row>
        </Stack>
      </Collapsible>

      <SetupAndTechSection bot={bot} setup={setup} />

      <Stack gap="xs">
        {!confirmingDelete ? (
          <Row justify="center">
            <Button size="xs" variant="ghost" tone="danger" disabled={busy} onPress={() => set(confirmDeleteBotIdAtom, bot.id)}>
              删除机器人
            </Button>
          </Row>
        ) : (
          <Callout tone="danger" icon="warning">
            <Row justify="between" align="center" gap="xs" wrap>
              <Text size="xs" tone="danger">{`确认删除「${bot.name}」及其密钥？`}</Text>
              <Row gap="xs">
                <Button size="xs" variant="ghost" disabled={busy} onPress={() => set(confirmDeleteBotIdAtom, null)}>取消</Button>
                <Button size="xs" variant="solid" tone="danger" disabled={busy} onPress={() => deleteBot(bot.id)}>确认删除</Button>
              </Row>
            </Row>
          </Callout>
        )}
      </Stack>
    </Stack>
  )
}
