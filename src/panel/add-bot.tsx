// Transient `+` Add Bot subpage with progressive disclosure (`更多选项` Collapsible).
import { Badge, Button, Callout, Card, Collapsible, Heading, Input, read, RelativeTime, Row, Select, Spinner, Stack, Text } from 'orca'
import { lookupKnownWebhookBot } from '../core/routes'
import { resolveNeedsYouMode, type BotProfileSnapshot, type KnownWebhookBotInfo, type LocalOrcaBot, type RegistrationSnapshot } from '../types'
import { NeedsYouSelect } from './needs-you-select'
import { DOMAIN_OPTIONS, OrcaBotPicker, WebhookField, WebhookReuseHint } from './orca-bot-picker'
import {
  busyAtom,
  cancelAddFlow,
  cancelOneClickRegistration,
  draftsAtom,
  isAddDraftEmpty,
  openBotDetail,
  openExternalUrl,
  refreshingOrcaBotsAtom,
  refreshOrcaBots,
  resetAddDraft,
  setAddMode,
  startOneClickRegistration,
  submitCreateBot,
  updateAddDraft
} from './state'

const NONE_COPY_VALUE = '__none__'

export function AddBotForm(props: {
  bots: readonly BotProfileSnapshot[]
  localOrcaBots: readonly LocalOrcaBot[]
  knownWebhookBots: Record<string, KnownWebhookBotInfo>
  registration: RegistrationSnapshot
}) {
  const { addMode: mode, add: draft, restored } = read(draftsAtom)
  const busy = read(busyAtom)
  const refreshingBots = read(refreshingOrcaBotsAtom)
  const hasDraftInput = !isAddDraftEmpty(draft)
  const reg = props.registration
  const isOneClick = mode === 'one-click'
  const locked = isOneClick && (reg.state === 'waiting' || reg.state === 'starting')

  const knownWebhook = lookupKnownWebhookBot(props.knownWebhookBots, draft.targetBot)
  const willReuseWebhook = Boolean(knownWebhook && !draft.webhookUrl.trim())
  const pairedSources = props.bots.filter((b) => b.ownerStatus === 'paired' && Boolean(b.ownerPairing.ownerUnionId))
  const copyOptions = [
    { value: NONE_COPY_VALUE, label: '不复用（单独认主）' },
    ...pairedSources.map((b) => ({ value: b.id, label: `复用 ${b.name} 的 Owner` }))
  ]

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="xs">
        <Button size="xs" variant="ghost" disabled={busy} onPress={cancelAddFlow}>← 返回</Button>
        <Heading level={3}>添加飞书机器人</Heading>
        {hasDraftInput && !locked ? (
          <Button size="xs" variant="ghost" disabled={busy} onPress={resetAddDraft}>重置</Button>
        ) : (
          <Text size="xs" muted> </Text>
        )}
      </Row>

      <Card>
        <Stack gap="sm">
          <Row justify="between" align="center" wrap>
            <Row gap="xs">
              {(
                [
                  ['one-click', 'zap', '一键创建'],
                  ['manual', 'settings', '手动接入']
                ] as const
              ).map(([id, icon, label]) => (
                <Button
                  key={id}
                  size="xs"
                  variant={mode === id ? 'solid' : 'outline'}
                  tone={mode === id ? 'accent' : 'neutral'}
                  icon={icon}
                  onPress={() => setAddMode(id)}
                >
                  {label}
                </Button>
              ))}
            </Row>
            {restored.add ? <Text size="xs" muted>已恢复未保存草稿</Text> : null}
          </Row>

          <Stack gap="sm">
            <Input
              label="机器人名称"
              value={draft.name}
              placeholder="例如：Coder Bot"
              disabled={locked}
              onChange={(v) => updateAddDraft((d) => ({ ...d, name: v }))}
            />
            {!isOneClick ? (
              <>
                <Input
                  label="Feishu App ID"
                  value={draft.appId}
                  placeholder="cli_xxxx"
                  onChange={(v) => updateAddDraft((d) => ({ ...d, appId: v }))}
                />
                <Input
                  label="Feishu App Secret"
                  type="password"
                  value={draft.appSecret}
                  placeholder="输入 App Secret"
                  onChange={(v) => updateAddDraft((d) => ({ ...d, appSecret: v }))}
                />
                <Select
                  label="开放平台区域"
                  value={draft.domain}
                  options={DOMAIN_OPTIONS}
                  onChange={(v) => updateAddDraft((d) => ({ ...d, domain: v }))}
                />
              </>
            ) : null}
            <OrcaBotPicker
              label="绑定 Orca Bot"
              value={draft.targetBot}
              customMode={Boolean(draft.targetBotCustom)}
              localOrcaBots={props.localOrcaBots}
              knownWebhookBots={props.knownWebhookBots}
              disabled={locked}
              refreshing={refreshingBots}
              onChange={(name, custom) => updateAddDraft((d) => ({ ...d, targetBot: name, targetBotCustom: custom }))}
              onRefresh={refreshOrcaBots}
            />
            {willReuseWebhook && knownWebhook ? <WebhookReuseHint info={knownWebhook} /> : null}

            <Collapsible title="更多选项" defaultOpen={Boolean(draft.webhookUrl.trim() || draft.copyOwnerFromBotId || resolveNeedsYouMode(draft) !== 'off')}>
              <Stack gap="sm">
                <WebhookField
                  label="自定义 Webhook URL（覆盖复用）"
                  value={draft.webhookUrl}
                  knownWebhook={knownWebhook}
                  showReuseHint={false}
                  disabled={locked}
                  onChange={(v) => updateAddDraft((d) => ({ ...d, webhookUrl: v }))}
                />
                <NeedsYouSelect draft={draft} disabled={locked} onChange={settings => updateAddDraft(d => ({ ...d, ...settings }))} />
                {pairedSources.length > 0 ? (
                  <Select
                    label="Owner 复用"
                    value={draft.copyOwnerFromBotId || NONE_COPY_VALUE}
                    options={copyOptions}
                    disabled={locked}
                    onChange={(v) => updateAddDraft((d) => ({ ...d, copyOwnerFromBotId: v === NONE_COPY_VALUE ? '' : v }))}
                  />
                ) : null}
              </Stack>
            </Collapsible>

            {isOneClick ? (
              <>
                {reg.state === 'starting' ? (
                  <Row gap="xs" align="center">
                    <Spinner label="正在发起创建请求" />
                    <Text size="xs" muted>正在生成飞书授权链接…</Text>
                  </Row>
                ) : null}
                {reg.state === 'waiting' && reg.verificationUrl ? (
                  <Callout tone="accent" title="等待飞书确认" icon="link">
                    <Stack gap="xs">
                      <Row gap="xs" align="center" wrap>
                        <Button size="xs" variant="solid" tone="accent" icon="open-external" onPress={() => openExternalUrl(reg.verificationUrl!)}>
                          打开飞书授权页
                        </Button>
                        <Button size="xs" variant="ghost" disabled={busy} onPress={cancelOneClickRegistration}>取消</Button>
                        {reg.expiresAt ? (
                          <Text size="xs" muted>过期 <RelativeTime at={reg.expiresAt} format="short" /></Text>
                        ) : null}
                      </Row>
                      {reg.brand ? <Badge tone="neutral">{reg.brand === 'lark' ? 'Lark' : 'Feishu'}</Badge> : null}
                    </Stack>
                  </Callout>
                ) : null}
                {reg.state === 'succeeded' && reg.createdBotId ? (
                  <Callout tone="success" title="创建成功" icon="check">
                    <Row justify="between" align="center" gap="xs">
                      <Text size="xs">App ID: {reg.createdAppId}</Text>
                      <Button
                        size="xs"
                        variant="outline"
                        onPress={() => {
                          resetAddDraft()
                          openBotDetail(reg.createdBotId!)
                        }}
                      >
                        查看详情
                      </Button>
                    </Row>
                  </Callout>
                ) : null}
                {reg.state === 'failed' && reg.error ? (
                  <Callout tone="danger" icon="error"><Text size="xs">{reg.error}</Text></Callout>
                ) : null}
                {!locked ? (
                  <Row justify="end" gap="xs">
                    <Button variant="solid" tone="accent" icon="zap" disabled={busy} onPress={() => startOneClickRegistration()}>
                      生成飞书创建链接
                    </Button>
                  </Row>
                ) : null}
              </>
            ) : (
              <Row justify="end" gap="xs">
                <Button variant="solid" tone="accent" disabled={busy || !draft.appId.trim() || !draft.appSecret.trim()} onPress={submitCreateBot}>
                  创建机器人
                </Button>
              </Row>
            )}
          </Stack>
        </Stack>
      </Card>
    </Stack>
  )
}
