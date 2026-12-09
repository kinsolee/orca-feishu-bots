// Selected bot detail view: read-only KeyValue summary by default, explicit Edit mode on click.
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
  type LocalOrcaBot
} from '../types'
import { connectionBadge } from './bot-list'
import { DOMAIN_OPTIONS, OrcaBotPicker, WebhookField } from './orca-bot-picker'
import {
  busyAtom,
  cancelEditMode,
  confirmDeleteBotIdAtom,
  deleteBot,
  disconnectBot,
  draftsAtom,
  EMPTY_ROUTE_DRAFT,
  enterEditMode,
  reconnectBot,
  refreshBotInfo,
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

export function BotDetail(props: {
  bot: BotProfileSnapshot
  localOrcaBots: readonly LocalOrcaBot[]
  knownWebhookBots: Record<string, KnownWebhookBotInfo>
}) {
  const { bot, localOrcaBots, knownWebhookBots } = props
  const busy = read(busyAtom)
  const refreshingBots = read(refreshingOrcaBotsAtom)
  const drafts = read(draftsAtom)
  const confirmingDelete = read(confirmDeleteBotIdAtom) === bot.id
  const primaryRouteConfigured = Boolean(bot.webhookUrlPreview)

  if (drafts.editingBotId === bot.id) {
    const draft = drafts.edit
    const targetChanged = Boolean(draft.targetBot.trim()) && draft.targetBot.trim().toLowerCase() !== bot.targetBot.trim().toLowerCase()
    const knownWebhook = lookupKnownWebhookBot(knownWebhookBots, draft.targetBot)
    const willReuse = Boolean(knownWebhook && !draft.clearWebhook && !draft.webhookUrl.trim() && (targetChanged || !primaryRouteConfigured))

    return (
      <Card title={`编辑 · ${bot.name}`}>
        <Stack gap="sm">
          {drafts.restored.edit ? <Text size="xs" muted>已恢复未保存草稿</Text> : null}
          <Input label="展示名称" value={draft.name} onChange={(v) => updateEditDraft((d) => ({ ...d, name: v }))} />
          <Input label="Feishu App ID" value={draft.appId} placeholder="cli_xxxx" onChange={(v) => updateEditDraft((d) => ({ ...d, appId: v }))} />
          <Input
            label={bot.hasAppSecret ? 'App Secret（留空保持不变）' : 'App Secret（补填后即可连接）'}
            type="password"
            value={draft.appSecret}
            placeholder={bot.hasAppSecret ? '已加密保存，留空不修改' : '输入飞书应用 App Secret'}
            onChange={(v) => updateEditDraft((d) => ({ ...d, appSecret: v }))}
          />
          <Select label="开放平台区域" value={draft.domain} options={DOMAIN_OPTIONS} onChange={(v) => updateEditDraft((d) => ({ ...d, domain: v }))} />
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
          <Input
            label="轻量快模型 Webhook URL（可选，留空保持不变）"
            value={draft.fastWebhookUrl ?? ''}
            placeholder={bot.fastWebhookConfigured ? `当前: ${bot.fastWebhookUrlPreview}` : 'https://...（自动分流纯转发摘要）'}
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
          <Textarea
            label="次要 /<BotName> 路由（可选，每行 BotName=URL）"
            value={draft.botRoutes}
            placeholder="留空保持不变，填写将覆盖"
            rows={2}
            disabled={draft.clearBotRoutes}
            onChange={(v) => updateEditDraft((d) => ({ ...d, botRoutes: v }))}
          />
          {bot.routes.length > 1 ? (
            <Checkbox
              label="清空已保存的次要路由"
              checked={draft.clearBotRoutes}
              onChange={(v) => updateEditDraft((d) => ({ ...d, clearBotRoutes: v, botRoutes: v ? '' : d.botRoutes }))}
            />
          ) : null}
          <Textarea
            label="白名单群 Chat ID（逗号或换行分隔）"
            value={draft.allowedChatIds}
            placeholder="oc_xxxx"
            rows={2}
            onChange={(v) => updateEditDraft((d) => ({ ...d, allowedChatIds: v }))}
          />
          <Select
            label="群聊回复模式"
            value={draft.groupReplyMode}
            options={GROUP_REPLY_OPTIONS}
            onChange={(v) => updateEditDraft((d) => ({ ...d, groupReplyMode: v as GroupReplyMode }))}
          />
          <Select
            label="Automation 会话模式"
            value={draft.sessionMode ?? DEFAULT_SESSION_MODE}
            options={SESSION_MODE_OPTIONS}
            onChange={(v) => updateEditDraft((d) => ({ ...d, sessionMode: v as BotSessionMode }))}
          />
          <Switch
            label="白名单群内允许 Owner 免 @ 直接 /<BotName> 触发"
            checked={draft.allowGroupPrefixWithoutMention}
            onChange={(v) => updateEditDraft((d) => ({ ...d, allowGroupPrefixWithoutMention: v }))}
          />
          <Switch
            label="启动时自动连接"
            checked={draft.autoConnect}
            onChange={(v) => updateEditDraft((d) => ({ ...d, autoConnect: v }))}
          />
          <Row gap="xs" justify="end">
            <Button variant="ghost" disabled={busy} onPress={() => resetEditDraft(bot)}>重置</Button>
            <Button variant="ghost" disabled={busy} onPress={cancelEditMode}>取消</Button>
            <Button variant="solid" tone="accent" disabled={busy} onPress={() => submitUpdateBot(bot.id)}>保存</Button>
          </Row>
        </Stack>
      </Card>
    )
  }

  const conn = bot.hasAppSecret
    ? connectionBadge(bot.connection.state)
    : { label: '待补填 App Secret', tone: 'warning' as const }
  const kvItems: KeyValueItem[] = [
    { label: 'App ID', value: bot.appId, code: true },
    { label: 'App Secret', value: bot.hasAppSecret ? '已加密保存' : '未配置', tone: bot.hasAppSecret ? 'success' : 'warning' },
    { label: '平台', value: bot.domain.includes('larksuite.com') ? 'Lark' : 'Feishu' },
    { label: 'Orca Bot', value: bot.targetBot, code: true },
    { label: 'Webhook', value: primaryRouteConfigured ? bot.webhookUrlPreview : '未配置', tone: primaryRouteConfigured ? 'success' : 'warning', code: primaryRouteConfigured },
    ...(bot.fastWebhookConfigured ? [{ label: '轻量快路由', value: bot.fastWebhookUrlPreview || '已配置', tone: 'success' as const, code: true }] : []),
    { label: '会话模式', value: (bot.sessionMode ?? DEFAULT_SESSION_MODE) === 'new' ? '每次新建 (--runs-in new)' : '热会话复用 (--runs-in chat)' },
    { label: '群回复模式', value: bot.groupReplyMode === 'owner-dm' ? 'Owner 私聊（群内无痕）' : '群内直接引用回复' },
    { label: '白名单群聊', value: bot.allowedChatIds.length > 0 ? `${bot.allowedChatIds.length} 个` : '未配置' },
    {
      label: 'Bot Open ID',
      value:
        bot.connection.botOpenId ??
        (bot.connection.botInfoStatus === 'retrying'
          ? `重试中 (${bot.connection.botInfoRetryCount})`
          : bot.connection.botInfoStatus === 'error'
            ? '获取失败'
            : '待连接'),
      code: Boolean(bot.connection.botOpenId),
      tone: bot.connection.botInfoStatus === 'error' ? 'danger' : undefined
    },
    ...(bot.routes.length > 1 ? [{ label: '次要路由', value: `${bot.routes.length - 1} 条` }] : []),
    ...(bot.allowGroupPrefixWithoutMention ? [{ label: '群免 @ 触发', value: '已开启（仅 Owner）' }] : [])
  ]

  const secondaryRoutes = bot.routes.filter((r) => !r.isDefault)
  const routeDraft = drafts.route.botId === bot.id ? drafts.route : { ...EMPTY_ROUTE_DRAFT, botId: bot.id }
  const hasActiveRouteDraft = Boolean(routeDraft.routeName.trim() || routeDraft.routeNameCustom || routeDraft.webhookUrl.trim())
  const knownRouteWebhook = lookupKnownWebhookBot(knownWebhookBots, routeDraft.routeName)
  const willReuseRoute = Boolean(knownRouteWebhook && !routeDraft.webhookUrl.trim())
  const canSubmitRoute = Boolean(routeDraft.routeName.trim() && (routeDraft.webhookUrl.trim() || willReuseRoute))

  return (
    <Stack gap="sm">
      <Card>
        <Stack gap="sm">
          <Row justify="between" align="center" wrap>
            <Row gap="xs" align="center">
              <Text weight="semibold">{bot.name}</Text>
              <Badge tone={conn.tone}>{conn.label}</Badge>
              {bot.connection.lastEventAt ? (
                <Text size="xs" muted>最近事件 <RelativeTime at={bot.connection.lastEventAt} format="short" /></Text>
              ) : null}
            </Row>
            <Row gap="xs">
              <Button size="xs" variant="outline" icon="edit" disabled={busy} onPress={() => enterEditMode(bot)}>编辑</Button>
              {bot.connection.state === 'connected' || bot.connection.state === 'connecting' ? (
                <Button size="xs" variant="ghost" icon="stop" disabled={busy} onPress={() => disconnectBot(bot.id)}>断开</Button>
              ) : (
                <Button
                  size="xs"
                  variant="outline"
                  icon="play"
                  disabled={busy || !bot.hasAppSecret}
                  tooltip={!bot.hasAppSecret ? '请先编辑补填 App Secret' : undefined}
                  onPress={() => reconnectBot(bot.id)}
                >
                  连接
                </Button>
              )}
              <IconButton
                icon="refresh"
                label="刷新 Bot Open ID"
                tooltip="刷新 Bot Open ID"
                size="xs"
                variant="ghost"
                disabled={busy || bot.connection.state !== 'connected'}
                onPress={() => refreshBotInfo(bot.id)}
              />
              {!confirmingDelete ? (
                <IconButton
                  icon="delete"
                  label="删除机器人"
                  tooltip="删除机器人"
                  size="xs"
                  variant="ghost"
                  tone="danger"
                  disabled={busy}
                  onPress={() => set(confirmDeleteBotIdAtom, bot.id)}
                />
              ) : null}
            </Row>
          </Row>

          {confirmingDelete ? (
            <Row justify="between" align="center" gap="xs">
              <Text size="xs" tone="danger">确认删除「{bot.name}」及其密钥？</Text>
              <Row gap="xs">
                <Button size="xs" variant="ghost" disabled={busy} onPress={() => set(confirmDeleteBotIdAtom, null)}>取消</Button>
                <Button size="xs" variant="solid" tone="danger" disabled={busy} onPress={() => deleteBot(bot.id)}>确认删除</Button>
              </Row>
            </Row>
          ) : null}

          {!bot.hasAppSecret ? (
            <Callout tone="warning" icon="warning">
              <Row justify="between" align="center" gap="xs" wrap>
                <Text size="xs">待补填 App Secret 后方可建立飞书长连接。</Text>
                <Button size="xs" variant="outline" icon="edit" disabled={busy} onPress={() => enterEditMode(bot)}>补填 Secret</Button>
              </Row>
            </Callout>
          ) : null}
          {bot.connection.error ? <Callout tone="danger" icon="error"><Text size="xs">{bot.connection.error}</Text></Callout> : null}
          {bot.connection.botInfoError && !bot.connection.botOpenId ? (
            <Callout tone="warning" icon="warning"><Text size="xs">Bot Open ID 获取失败：{bot.connection.botInfoError}</Text></Callout>
          ) : null}

          <KeyValue label="机器人配置" items={kvItems} />
        </Stack>
      </Card>

      <Collapsible
        title={secondaryRoutes.length > 0 ? `次要 /<BotName> 路由 (${secondaryRoutes.length})` : '次要 /<BotName> 路由'}
        defaultOpen={secondaryRoutes.length > 0 || hasActiveRouteDraft}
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
    </Stack>
  )
}
