import { Select } from 'orca'
import { isNeedsYouMode, needsYouSettings, resolveNeedsYouMode, type BotCoreFields } from '../types'

const options = [
  { value: 'off', label: '关闭（默认）' },
  { value: 'urgent-only', label: '仅紧急' },
  { value: 'all', label: '全部' }
] as const

export function NeedsYouSelect(props: {
  draft: Pick<BotCoreFields, 'needsYouMode' | 'enableNeedsYou'>
  disabled?: boolean
  onChange: (settings: ReturnType<typeof needsYouSettings>) => void
}) {
  return (
    <Select
      label="Needs you 决定卡片（仅主 Bot，默认主人私聊，需自动连接和卡片回调）"
      options={options}
      value={resolveNeedsYouMode(props.draft)}
      disabled={props.disabled}
      onChange={value => { if (isNeedsYouMode(value)) props.onChange(needsYouSettings(value)) }}
    />
  )
}
