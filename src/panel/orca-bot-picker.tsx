// Reusable local Orca Bot dropdown picker with custom fallback input and on-demand refresh.
// Pure panel UI module (zero Node built-ins).
import { IconButton, Input, Row, Select, Stack, Text } from 'orca'
import type { KnownWebhookBotInfo, LocalOrcaBot } from '../types'

export const CUSTOM_ORCA_BOT_VALUE = '__custom__'

export function OrcaBotPicker(props: {
  label: string
  customLabel?: string
  refreshLabel?: string
  value: string
  customMode: boolean
  localOrcaBots: readonly LocalOrcaBot[]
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
  const showCustomInput = !hasLocalBots || customMode || isUnknownValue

  if (!hasLocalBots) {
    return (
      <Row gap="xs" align="end">
        <Input
          label={label}
          value={value}
          placeholder={placeholder}
          disabled={disabled}
          onChange={(v) => onChange(v, false)}
        />
        <IconButton
          icon="refresh"
          label={refreshLabel}
          tooltip="重新扫描 ~/.orca/bots"
          size="xs"
          variant="ghost"
          disabled={disabled || refreshing}
          onPress={onRefresh}
        />
      </Row>
    )
  }

  const options = [
    ...localOrcaBots.map((b) => ({
      value: b.name,
      label: b.agent ? `${b.name} (${b.agent})` : b.name
    })),
    { value: CUSTOM_ORCA_BOT_VALUE, label: '自定义输入…' }
  ]

  const selectValue =
    customMode || isUnknownValue ? CUSTOM_ORCA_BOT_VALUE : matchedBot ? matchedBot.name : undefined

  return (
    <Stack gap="xs">
      <Row gap="xs" align="end">
        <Select
          label={label}
          value={selectValue}
          placeholder="选择本地 Orca Bot"
          options={options}
          disabled={disabled}
          onChange={(next) => {
            if (next === CUSTOM_ORCA_BOT_VALUE) {
              onChange(value, true)
            } else {
              onChange(next, false)
            }
          }}
        />
        <IconButton
          icon="refresh"
          label={refreshLabel}
          tooltip="重新扫描 ~/.orca/bots"
          size="xs"
          variant="ghost"
          disabled={disabled || refreshing}
          onPress={onRefresh}
        />
      </Row>
      {showCustomInput ? (
        <Input
          label={customLabel}
          value={value}
          placeholder={placeholder}
          disabled={disabled}
          onChange={(v) => onChange(v, true)}
        />
      ) : null}
    </Stack>
  )
}

export function WebhookReuseHint(props: { info: KnownWebhookBotInfo }) {
  const { info } = props
  return (
    <Text size="xs" muted>
      {`将自动复用已保存的「${info.botName}」Webhook URL（来自 ${info.sourceLabel}），留空即可；填写新 URL 则覆盖`}
    </Text>
  )
}
