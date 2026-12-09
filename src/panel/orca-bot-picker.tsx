// Reusable local Orca Bot dropdown picker, shared WebhookField, and domain options. Pure UI module.
import { Box, IconButton, Image, Input, Row, Select, Stack, Text } from 'orca'
import { formatOrcaBotOptionLabel, resolveAgentPlatform } from '../core/agent-platforms'
import { lookupKnownWebhookBot } from '../core/routes'
import { FEISHU_OPEN_DOMAIN, LARK_OPEN_DOMAIN, type KnownWebhookBotInfo, type LocalOrcaBot } from '../types'

export const CUSTOM_ORCA_BOT_VALUE = '__custom__'

export const DOMAIN_OPTIONS = [
  { value: FEISHU_OPEN_DOMAIN, label: 'Feishu (open.feishu.cn)' },
  { value: LARK_OPEN_DOMAIN, label: 'Lark (open.larksuite.com)' }
] as const

export function OrcaBotPicker(props: {
  label: string
  customLabel?: string
  refreshLabel?: string
  value: string
  customMode: boolean
  localOrcaBots: readonly LocalOrcaBot[]
  knownWebhookBots?: Record<string, KnownWebhookBotInfo>
  placeholder?: string
  disabled?: boolean
  refreshing?: boolean
  onChange: (name: string, customMode: boolean) => void
  onRefresh: () => void
}) {
  const {
    label,
    customLabel = '自定义 Orca Bot 名称',
    refreshLabel = '刷新本地 Orca Bot 列表',
    value,
    customMode,
    localOrcaBots,
    knownWebhookBots,
    placeholder = 'MyBot',
    disabled,
    refreshing,
    onChange,
    onRefresh
  } = props

  const trimmed = value.trim()
  const hasLocalBots = localOrcaBots.length > 0
  const matchedBot = trimmed ? localOrcaBots.find((b) => b.name === trimmed) : undefined
  const isUnknownValue = Boolean(trimmed && !matchedBot)
  const refreshBtn = (
    <IconButton
      icon="refresh"
      label={refreshLabel}
      tooltip="重新扫描 ~/.orca/bots"
      size="xs"
      variant="ghost"
      disabled={disabled || refreshing}
      onPress={onRefresh}
    />
  )

  if (!hasLocalBots) {
    return (
      <Row gap="xs" align="end">
        <Input label={label} value={value} placeholder={placeholder} disabled={disabled} onChange={(v) => onChange(v, false)} />
        {refreshBtn}
      </Row>
    )
  }

  const options = [
    ...localOrcaBots.map((b) => ({
      value: b.name,
      label: formatOrcaBotOptionLabel(b, Boolean(lookupKnownWebhookBot(knownWebhookBots, b.name)))
    })),
    { value: CUSTOM_ORCA_BOT_VALUE, label: '自定义输入…' }
  ]
  const selectValue = customMode || isUnknownValue ? CUSTOM_ORCA_BOT_VALUE : matchedBot?.name
  const selectedBot = !customMode ? matchedBot : undefined
  const platform = selectedBot ? resolveAgentPlatform(selectedBot.agent) : undefined

  return (
    <Stack gap="xs">
      <Row gap="xs" align="end">
        <Select
          label={label}
          value={selectValue}
          placeholder="选择本地 Orca Bot"
          options={options}
          disabled={disabled}
          onChange={(next) => onChange(next === CUSTOM_ORCA_BOT_VALUE ? value : next, next === CUSTOM_ORCA_BOT_VALUE)}
        />
        {refreshBtn}
      </Row>
      {selectedBot && platform ? (
        <Row gap="sm" align="center">
          <Text size="xs" weight="medium" truncate>{selectedBot.name}</Text>
          <Box direction="row" gap="xs" align="center" shrink={false}>
            {/* Image's smallest size is 48px; a 12px box (≈1em of xs text) caps it via max-width. */}
            <Box width={12} height={12} shrink={false}><Image src={platform.iconSrc} alt="" size="xs" /></Box>
            <Text size="xs" muted>{platform.label}</Text>
          </Box>
        </Row>
      ) : null}
      {customMode || isUnknownValue ? (
        <Input label={customLabel} value={value} placeholder={placeholder} disabled={disabled} onChange={(v) => onChange(v, true)} />
      ) : null}
    </Stack>
  )
}

export function WebhookReuseHint(props: { info: KnownWebhookBotInfo }) {
  const { info } = props
  const detail = info.maskedUrl ? `${info.sourceLabel} · ${info.maskedUrl}` : info.sourceLabel
  return (
    <Box paddingX="sm" paddingY="xs" radius="sm" border="success" background="success">
      <Text size="xs" tone="success">
        {`✓ 已匹配「${info.botName}」保存的 Webhook URL（来自 ${detail}），留空提交即可自动复用；填写新 URL 则覆盖`}
      </Text>
    </Box>
  )
}

export function WebhookField(props: {
  label: string
  value: string
  knownWebhook?: KnownWebhookBotInfo
  showReuseHint: boolean
  fallbackPlaceholder?: string
  disabled?: boolean
  onChange: (value: string) => void
}) {
  const { label, value, knownWebhook, showReuseHint, fallbackPlaceholder = 'https://...', disabled, onChange } = props
  const placeholder = showReuseHint && knownWebhook ? `将自动复用 (${knownWebhook.maskedUrl})` : fallbackPlaceholder
  return (
    <Stack gap="xs">
      <Input label={label} type="password" value={value} placeholder={placeholder} disabled={disabled} onChange={onChange} />
      {showReuseHint && knownWebhook ? <WebhookReuseHint info={knownWebhook} /> : null}
    </Stack>
  )
}
