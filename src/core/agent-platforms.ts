// Pure agent platform display metadata and plugin asset icon mapping (zero Node built-ins).
import type { LocalOrcaBot } from '../types'

export type AgentPlatformKey = 'claude' | 'antigravity' | 'codex' | 'gemini' | 'opencode' | 'default'

export interface AgentPlatformInfo {
  key: AgentPlatformKey
  label: string
  iconSrc: string
}

export const AGENT_PLATFORMS: Readonly<Record<AgentPlatformKey, AgentPlatformInfo>> = {
  claude: { key: 'claude', label: 'Claude', iconSrc: 'assets/agents/claude.png' },
  antigravity: { key: 'antigravity', label: 'Antigravity', iconSrc: 'assets/agents/antigravity.png' },
  codex: { key: 'codex', label: 'Codex', iconSrc: 'assets/agents/codex.png' },
  gemini: { key: 'gemini', label: 'Gemini', iconSrc: 'assets/agents/gemini.png' },
  opencode: { key: 'opencode', label: 'OpenCode', iconSrc: 'assets/agents/opencode.png' },
  default: { key: 'default', label: 'Orca Bot', iconSrc: 'assets/agents/default.png' }
}

const PLATFORM_ALIASES: Readonly<Record<string, Exclude<AgentPlatformKey, 'default'>>> = {
  claude: 'claude',
  'claude-code': 'claude',
  antigravity: 'antigravity',
  codex: 'codex',
  gemini: 'gemini',
  'gemini-cli': 'gemini',
  opencode: 'opencode',
  'open-code': 'opencode'
}

/**
 * Resolves a raw `bot.json` agent identifier (case-insensitive) to a formatted platform
 * label and plugin-relative PNG icon path.
 */
export function resolveAgentPlatform(agent: string | undefined): AgentPlatformInfo {
  const raw = typeof agent === 'string' ? agent.trim() : ''
  if (!raw) return AGENT_PLATFORMS.default
  const normalized = raw.toLowerCase()
  const matchedKey = Object.prototype.hasOwnProperty.call(PLATFORM_ALIASES, normalized)
    ? PLATFORM_ALIASES[normalized]
    : undefined
  if (matchedKey) return AGENT_PLATFORMS[matchedKey]
  return {
    key: 'default',
    label: raw,
    iconSrc: AGENT_PLATFORMS.default.iconSrc
  }
}

/**
 * Formats an option label for `OrcaBotPicker` dropdown items:
 * - With agent + reusable webhook: `主理人 · Claude · 可复用 Webhook`
 * - With agent only: `Issue 管家 · Antigravity`
 * - Without agent + reusable webhook: `主理人 · 可复用 Webhook`
 * - Without agent or reusable webhook: `Issue 管家`
 */
export function formatOrcaBotOptionLabel(
  bot: Pick<LocalOrcaBot, 'name' | 'agent'>,
  hasReusableWebhook: boolean
): string {
  const parts: string[] = [bot.name]
  if (typeof bot.agent === 'string' && bot.agent.trim()) {
    parts.push(resolveAgentPlatform(bot.agent).label)
  }
  if (hasReusableWebhook) {
    parts.push('可复用 Webhook')
  }
  return parts.join(' · ')
}
