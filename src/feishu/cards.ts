// Feishu Interactive Card (JSON 2.0) builders with UTF-8 size fitting (<= 28 KiB).
import type { ProgressEntry } from '../types'

/** Safe ceiling below Feishu's 30 KiB card limit. */
export const MAX_CARD_BYTES = 28 * 1024
export const MAX_BOT_NAME_RUNES = 64

export const CARD_TEXT_LIMITS = {
  prompt: 180,
  progressEntries: 5,
  progressStage: 80,
  progressText: 2000,
  answer: 12000,
  error: 2000
} as const

const encoder = new TextEncoder()

/** Truncates by Unicode code points so CJK/emoji never split mid-surrogate. */
export function truncateRunes(text: string, maxRunes: number): string {
  const runes = Array.from(text)
  if (runes.length <= maxRunes) return text
  return `${runes.slice(0, Math.max(0, maxRunes - 1)).join('')}…`
}

export function jsonByteLength(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).length
}

/** Truncates to at most `maxBytes` UTF-8 bytes (including `…`) on code-point boundaries. */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (encoder.encode(text).length <= maxBytes) return text
  const budget = Math.max(0, maxBytes - 3)
  let used = 0
  let out = ''
  for (const rune of text) {
    const size = encoder.encode(rune).length
    if (used + size > budget) break
    used += size
    out += rune
  }
  return `${out}…`
}

function fitCard(text: string, render: (body: string) => Record<string, unknown>): Record<string, unknown> {
  let body = text
  let card = render(body)
  for (let i = 0; i < 4; i++) {
    const over = jsonByteLength(card) - MAX_CARD_BYTES
    if (over <= 0) break
    body = truncateUtf8(body, Math.max(0, encoder.encode(body).length - over - 16))
    card = render(body)
  }
  return card
}

export type CardStage = 'received' | 'processing' | 'completed' | 'failed' | 'timeout'

export interface BuildStageCardParams {
  stage: CardStage
  botName: string
  requestId: string
  promptPreview: string
  progressHistory?: readonly ProgressEntry[]
  finalAnswer?: string
  errorMessage?: string
  note?: string
  /** Set for group requests answered privately in Owner DM: adds source note + AppLink button. */
  source?: { chatId: string; domain: string }
}

export function buildChatAppLink(domain: string, chatId: string): string {
  const host = /larksuite\.com/i.test(domain) ? 'applink.larksuite.com' : 'applink.feishu.cn'
  return `https://${host}/client/chat/open?openChatId=${encodeURIComponent(chatId)}`
}

const STAGE_META: Record<CardStage, { title: string; template: string; badge: string }> = {
  received: { title: '已收到请求', template: 'wathet', badge: 'QUEUED' },
  processing: { title: '正在处理中', template: 'blue', badge: 'WORKING' },
  completed: { title: '处理完成', template: 'green', badge: 'DONE' },
  failed: { title: '处理失败', template: 'red', badge: 'FAILED' },
  timeout: { title: '处理超时', template: 'orange', badge: 'TIMEOUT' }
}

function trimTrunc(text: string, maxRunes: number): string {
  return truncateRunes(text.trim(), maxRunes)
}

function sourceElements(source: { chatId: string; domain: string }): Record<string, unknown>[] {
  return [
    {
      tag: 'markdown',
      content: '<font color="grey">来源：白名单群聊 · 私密回复（群内不展示进度与结果）</font>'
    },
    {
      tag: 'button',
      text: { tag: 'plain_text', content: '回到来源群聊' },
      type: 'default',
      size: 'small',
      behaviors: [{ type: 'open_url', default_url: buildChatAppLink(source.domain, source.chatId) }]
    }
  ]
}

export function buildNoticeCard(text: string, source: { chatId: string; domain: string }): Record<string, unknown> {
  return fitCard(trimTrunc(text, 2000), (content) => ({
    schema: '2.0',
    body: { elements: [{ tag: 'markdown', content }, ...sourceElements(source)] }
  }))
}

export function buildStageCard(input: BuildStageCardParams): Record<string, unknown> {
  const params = { ...input, botName: trimTrunc(input.botName, MAX_BOT_NAME_RUNES) }
  const meta = STAGE_META[params.stage]
  let mainText: string

  if (params.stage === 'received') {
    mainText = `**${params.botName}** 已接收请求，正在派发处理…\n> ${trimTrunc(params.promptPreview, CARD_TEXT_LIMITS.prompt)}`
  } else if (params.stage === 'processing') {
    const recentSteps = (params.progressHistory ?? []).slice(-CARD_TEXT_LIMITS.progressEntries)
    const lines =
      recentSteps.length > 0
        ? recentSteps.map((entry) => {
            const text = trimTrunc(entry.text, CARD_TEXT_LIMITS.progressText)
            return entry.stage ? `- **${trimTrunc(entry.stage, CARD_TEXT_LIMITS.progressStage)}**：${text}` : `- ${text}`
          })
        : [`- 已交由 **${params.botName}** 推进中，等待阶段汇报…`]
    mainText = `**当前进展**\n${lines.join('\n')}`
  } else if (params.stage === 'completed') {
    mainText = trimTrunc(params.finalAnswer?.trim() || '（Bot 已完成处理，但未返回正文）', CARD_TEXT_LIMITS.answer)
  } else if (params.stage === 'timeout') {
    mainText = trimTrunc(
      params.errorMessage?.trim() ||
        `等待 **${params.botName}** 回传结果超时。可在 Orca 中检查对应自动化运行记录，或重新发送消息重试。`,
      CARD_TEXT_LIMITS.error
    )
  } else {
    mainText = `**执行出错**：${trimTrunc(params.errorMessage?.trim() || '未知错误', CARD_TEXT_LIMITS.error)}`
  }

  return fitCard(mainText, (content) => {
    const elements: Record<string, unknown>[] = []
    if (params.note?.trim()) {
      elements.push({ tag: 'markdown', content: `<font color="grey">${trimTrunc(params.note, 300)}</font>` })
    }
    elements.push({ tag: 'markdown', content })
    if (params.source) {
      elements.push(...sourceElements(params.source))
    }
    elements.push({ tag: 'hr' })
    elements.push({
      tag: 'markdown',
      content: `<font color="grey">Bot: ${params.botName} · Request: \`${params.requestId}\` · Status: ${meta.badge}</font>`
    })
    return {
      schema: '2.0',
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        template: meta.template,
        title: { tag: 'plain_text', content: `${params.botName} · ${meta.title}` }
      },
      body: { elements }
    }
  })
}

export function buildNotifyCard(params: {
  botName: string
  notifyId: string
  text: string
}): Record<string, unknown> {
  const botName = trimTrunc(params.botName, MAX_BOT_NAME_RUNES)
  return fitCard(trimTrunc(params.text, CARD_TEXT_LIMITS.answer), (content) => ({
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: 'indigo',
      title: { tag: 'plain_text', content: `${botName} · 消息推送` }
    },
    body: {
      elements: [
        { tag: 'markdown', content },
        { tag: 'hr' },
        {
          tag: 'markdown',
          content: `<font color="grey">Bot: ${botName} · Notify: \`${params.notifyId}\` · Status: NOTIFY</font>`
        }
      ]
    }
  }))
}
