// Add Bot view: supports official one-click OAuth Device Grant creation and manual configuration.
import {
  Badge,
  Button,
  Callout,
  Card,
  Input,
  read,
  RelativeTime,
  Row,
  Select,
  Spinner,
  Stack,
  Text
} from 'orca'
import { lookupKnownWebhookBot } from '../core/routes'
import {
  FEISHU_OPEN_DOMAIN,
  LARK_OPEN_DOMAIN,
  type BotProfileSnapshot,
  type KnownWebhookBotInfo,
  type LocalOrcaBot,
  type RegistrationSnapshot
} from '../types'
import { OrcaBotPicker, WebhookReuseHint } from './orca-bot-picker'
import {
  addDraftAtom,
  addModeAtom,
  busyAtom,
  cancelAddFlow,
  cancelOneClickRegistration,
  isAddDraftEmpty,
  openExternalUrl,
  refreshingOrcaBotsAtom,
  refreshOrcaBots,
  resetAddDraft,
  restoredDraftScopesAtom,
  selectBot,
  setActiveTab,
  setAddMode,
  startOneClickRegistration,
  submitCreateBot,
  updateAddDraft
} from './state'

const NONE_COPY_VALUE = '__none__'

const DOMAIN_OPTIONS = [
  { value: FEISHU_OPEN_DOMAIN, label: 'Feishu (open.feishu.cn)' },
  { value: LARK_OPEN_DOMAIN, label: 'Lark (open.larksuite.com)' }
] as const

export function AddBotForm(props: {
  bots: readonly BotProfileSnapshot[]
  localOrcaBots: readonly LocalOrcaBot[]
  knownWebhookBots: Record<string, KnownWebhookBotInfo>
  registration: RegistrationSnapshot
}) {
  const mode = read(addModeAtom)
  const draft = read(addDraftAtom)
  const busy = read(busyAtom)
  const refreshingBots = read(refreshingOrcaBotsAtom)
  const restored = read(restoredDraftScopesAtom).add
  const hasDraftInput = !isAddDraftEmpty(draft)
  const reg = props.registration
  const regLocked = reg.state === 'waiting' || reg.state === 'starting'

  const knownWebhook = lookupKnownWebhookBot(props.knownWebhookBots, draft.targetBot)
  const willReuseWebhook = Boolean(knownWebhook && !draft.webhookUrl.trim())
  const webhookPlaceholder =
    willReuseWebhook && knownWebhook ? `将自动复用 (${knownWebhook.maskedUrl})` : 'https://...'

  const pairedSources = props.bots.filter((b) => b.ownerStatus === 'paired' && Boolean(b.ownerPairing.ownerUnionId))
  const copyOptions = [
    { value: NONE_COPY_VALUE, label: '不复用（单独认主）' },
    ...pairedSources.map((b) => ({ value: b.id, label: `复用 ${b.name} 的 Owner` }))
  ]
  const copyValue = draft.copyOwnerFromBotId || NONE_COPY_VALUE
  const onCopyChange = (v: string) =>
    updateAddDraft((d) => ({ ...d, copyOwnerFromBotId: v === NONE_COPY_VALUE ? '' : v }))

  return (
    <Card title="添加飞书机器人">
      <Stack gap="sm">
        <Row justify="between" align="center" wrap>
          <Row gap="xs">
            <Button
              size="xs"
              variant={mode === 'one-click' ? 'solid' : 'outline'}
              tone={mode === 'one-click' ? 'accent' : 'neutral'}
              icon="zap"
              onPress={() => setAddMode('one-click')}
            >
              一键创建
            </Button>
            <Button
              size="xs"
              variant={mode === 'manual' ? 'solid' : 'outline'}
              tone={mode === 'manual' ? 'accent' : 'neutral'}
              icon="settings"
              onPress={() => setAddMode('manual')}
            >
              手动添加
            </Button>
          </Row>
          {restored ? (
            <Text size="xs" muted>
              已恢复未保存草稿
            </Text>
          ) : null}
        </Row>

        {mode === 'one-click' ? (
          <Stack gap="sm">
            <Input
              label="机器人名称"
              value={draft.name}
              placeholder="例如：Coder Bot"
              disabled={regLocked}
              onChange={(v) => updateAddDraft((d) => ({ ...d, name: v }))}
            />
            <OrcaBotPicker
              label="绑定 Orca Bot"
              value={draft.targetBot}
              customMode={Boolean(draft.targetBotCustom)}
              localOrcaBots={props.localOrcaBots}
              knownWebhookBots={props.knownWebhookBots}
              disabled={regLocked}
              refreshing={refreshingBots}
              onChange={(name, custom) => updateAddDraft((d) => ({ ...d, targetBot: name, targetBotCustom: custom }))}
              onRefresh={refreshOrcaBots}
            />
            <Stack gap="xs">
              <Input
                label="Orca Webhook URL（可选，稍后可补填）"
                type="password"
                value={draft.webhookUrl}
                placeholder={webhookPlaceholder}
                disabled={regLocked}
                onChange={(v) => updateAddDraft((d) => ({ ...d, webhookUrl: v }))}
              />
              {willReuseWebhook && knownWebhook ? <WebhookReuseHint info={knownWebhook} /> : null}
            </Stack>
            {pairedSources.length > 0 ? (
              <Select
                label="Owner 复用"
                value={copyValue}
                options={copyOptions}
                disabled={regLocked}
                onChange={onCopyChange}
              />
            ) : null}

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
                    <Button
                      size="xs"
                      variant="solid"
                      tone="accent"
                      icon="open-external"
                      onPress={() => openExternalUrl(reg.verificationUrl!)}
                    >
                      打开飞书授权页
                    </Button>
                    <Button size="xs" variant="ghost" disabled={busy} onPress={cancelOneClickRegistration}>
                      取消
                    </Button>
                    {reg.expiresAt ? (
                      <Text size="xs" muted>
                        过期 <RelativeTime at={reg.expiresAt} format="short" />
                      </Text>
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
                      selectBot(reg.createdBotId!)
                      setActiveTab('bots')
                    }}
                  >
                    查看详情
                  </Button>
                </Row>
              </Callout>
            ) : null}

            {reg.state === 'failed' && reg.error ? (
              <Callout tone="danger" icon="error">
                <Text size="xs">{reg.error}</Text>
              </Callout>
            ) : null}

            {reg.state !== 'waiting' && reg.state !== 'starting' ? (
              <Row justify="end" gap="xs">
                {hasDraftInput ? (
                  <Button variant="ghost" disabled={busy} onPress={resetAddDraft}>
                    重置
                  </Button>
                ) : null}
                <Button
                  variant="solid"
                  tone="accent"
                  icon="zap"
                  disabled={busy}
                  onPress={() => startOneClickRegistration()}
                >
                  生成飞书创建链接
                </Button>
              </Row>
            ) : null}
          </Stack>
        ) : (
          <Stack gap="sm">
            <Input
              label="机器人名称"
              value={draft.name}
              placeholder="例如：Coder Bot"
              onChange={(v) => updateAddDraft((d) => ({ ...d, name: v }))}
            />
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
            <OrcaBotPicker
              label="绑定 Orca Bot"
              value={draft.targetBot}
              customMode={Boolean(draft.targetBotCustom)}
              localOrcaBots={props.localOrcaBots}
              knownWebhookBots={props.knownWebhookBots}
              refreshing={refreshingBots}
              onChange={(name, custom) => updateAddDraft((d) => ({ ...d, targetBot: name, targetBotCustom: custom }))}
              onRefresh={refreshOrcaBots}
            />
            <Stack gap="xs">
              <Input
                label="Orca Webhook URL（可选）"
                type="password"
                value={draft.webhookUrl}
                placeholder={webhookPlaceholder}
                onChange={(v) => updateAddDraft((d) => ({ ...d, webhookUrl: v }))}
              />
              {willReuseWebhook && knownWebhook ? <WebhookReuseHint info={knownWebhook} /> : null}
            </Stack>
            {pairedSources.length > 0 ? (
              <Select
                label="Owner 复用"
                value={copyValue}
                options={copyOptions}
                onChange={onCopyChange}
              />
            ) : null}
            <Row justify="end" gap="xs">
              {hasDraftInput ? (
                <Button variant="ghost" disabled={busy} onPress={resetAddDraft}>
                  重置
                </Button>
              ) : null}
              {props.bots.length > 0 ? (
                <Button variant="ghost" disabled={busy} onPress={cancelAddFlow}>
                  返回
                </Button>
              ) : null}
              <Button
                variant="solid"
                tone="accent"
                disabled={busy || !draft.appId.trim() || !draft.appSecret.trim()}
                onPress={submitCreateBot}
              >
                创建机器人
              </Button>
            </Row>
          </Stack>
        )}
      </Stack>
    </Card>
  )
}
