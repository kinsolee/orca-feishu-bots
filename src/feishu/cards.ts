// Feishu Interactive Card (JSON 2.0) builders with UTF-8 size fitting (<= 28 KiB).
import type { ProgressEntry } from '../types'

/** Safe ceiling below Feishu's 30 KiB card limit. */
export const MAX_CARD_BYTES = 28 * 1024
export const MAX_BOT_NAME_RUNES = 64
export const MAX_REQUEST_ID_RUNES = 80
export const MAX_SOURCE_CHAT_ID_RUNES = 128

export const CARD_TEXT_LIMITS = {
  prompt: 180,
  progressEntries: 5,
  progressStage: 80,
  progressText: 2000,
  answer: 12000,
  error: 2000
} as const

/** Zero-allocation Unicode code-point count matching `Array.from(text).length`. */
export function runeLength(text: string): number {
  let count = 0
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!
    count++
    i += cp > 0xffff ? 2 : 1
  }
  return count
}

/** Truncates by Unicode code points in O(maxRunes) with zero array allocation. */
export function truncateRunes(text: string, maxRunes: number): string {
  if (!(maxRunes > 0)) return text.length === 0 && maxRunes === 0 ? '' : '…'
  if (text.length <= maxRunes) return text
  const keep = maxRunes - 1
  let count = 0
  let cutIdx = 0
  for (const ch of text) {
    if (count < keep) cutIdx += ch.length
    count++
    if (count > maxRunes) return `${text.slice(0, cutIdx)}…`
  }
  return text
}

/** Zero-allocation UTF-8 byte length calculation via codePointAt. */
export function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!
    if (cp <= 0x7f) bytes += 1
    else if (cp <= 0x7ff) bytes += 2
    else if (cp <= 0xffff) bytes += 3
    else bytes += 4
    i += cp > 0xffff ? 2 : 1
  }
  return bytes
}

export function jsonByteLength(value: unknown): number {
  return utf8ByteLength(JSON.stringify(value))
}

/** Truncates to at most `maxBytes` UTF-8 bytes (including `…`) on code-point boundaries with zero per-rune allocation. */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (utf8ByteLength(text) <= maxBytes) return text
  if (maxBytes < 3) return ''
  const budget = maxBytes - 3
  let used = 0
  let cutIndex = 0
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!
    const size = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
    if (used + size > budget) break
    used += size
    i += cp > 0xffff ? 2 : 1
    cutIndex = i
  }
  return `${text.slice(0, cutIndex)}…`
}

function countTripleBackticks(text: string): number {
  let count = 0
  for (let idx = text.indexOf('```'); idx !== -1; idx = text.indexOf('```', idx + 3)) {
    count++
  }
  return count
}

function ensureBalancedFences(text: string): string {
  return countTripleBackticks(text) % 2 === 1 ? `${text}\n\`\`\`` : text
}

function snapCodePointBoundary(text: string, idx: number): number {
  if (idx <= 0) return 0
  if (idx >= text.length) return text.length
  const code = text.charCodeAt(idx)
  if (code >= 0xdc00 && code <= 0xdfff) {
    const prev = text.charCodeAt(idx - 1)
    if (prev >= 0xd800 && prev <= 0xdbff) return idx - 1
  }
  return idx
}

function buildTruncatedBody(text: string, endIdx: number): string {
  const prefix = text.slice(0, snapCodePointBoundary(text, endIdx))
  const suffix = countTripleBackticks(prefix) % 2 === 1 ? '\n…\n```' : '…'
  return `${prefix}${suffix}`
}

function fitCard(text: string, render: (body: string) => Record<string, unknown>): Record<string, unknown> {
  const balanced = ensureBalancedFences(text)
  const fullCard = render(balanced)
  if (jsonByteLength(fullCard) <= MAX_CARD_BYTES) return fullCard

  let lo = 0
  let hi = text.length
  let bestCard: Record<string, unknown> | null = null

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const candidateBody = buildTruncatedBody(text, mid)
    const candidateCard = render(candidateBody)
    if (jsonByteLength(candidateCard) <= MAX_CARD_BYTES) {
      bestCard = candidateCard
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }

  if (bestCard) return bestCard
  const fallback = render('…')
  if (jsonByteLength(fallback) <= MAX_CARD_BYTES) return fallback
  return render('')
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
  return `https://${host}/client/chat/open?openChatId=${encodeURIComponent(trimTrunc(chatId, MAX_SOURCE_CHAT_ID_RUNES))}`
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

export function buildLocalCommandCard(params: {
  botName: string
  title: string
  markdown: string
  source?: { chatId: string; domain: string }
}): Record<string, unknown> {
  const botName = trimTrunc(params.botName, MAX_BOT_NAME_RUNES)
  const title = trimTrunc(params.title, 64)
  const source = params.source
    ? { chatId: trimTrunc(params.source.chatId, MAX_SOURCE_CHAT_ID_RUNES), domain: params.source.domain }
    : undefined
  return fitCard(trimTrunc(params.markdown, CARD_TEXT_LIMITS.answer), (content) => {
    const elements: Record<string, unknown>[] = [{ tag: 'markdown', content }]
    if (source) elements.push(...sourceElements(source))
    elements.push({ tag: 'hr' })
    elements.push({ tag: 'markdown', content: `<font color="grey">Bot: ${botName} · Local Command · 0 Token</font>` })
    return {
      schema: '2.0',
      config: { wide_screen_mode: true, update_multi: true },
      header: { template: 'turquoise', title: { tag: 'plain_text', content: `${botName} · ${title}` } },
      body: { elements }
    }
  })
}

export function buildStageCard(input: BuildStageCardParams): Record<string, unknown> {
  const params = {
    ...input,
    botName: trimTrunc(input.botName, MAX_BOT_NAME_RUNES),
    requestId: trimTrunc(input.requestId.replace(/`/g, ''), MAX_REQUEST_ID_RUNES),
    source: input.source
      ? { chatId: trimTrunc(input.source.chatId, MAX_SOURCE_CHAT_ID_RUNES), domain: input.source.domain }
      : undefined
  }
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
      elements.push({
        tag: 'markdown',
        content: `<font color="grey">${ensureBalancedFences(trimTrunc(params.note, 300))}</font>`
      })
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
  source?: { chatId: string; domain: string }
}): Record<string, unknown> {
  const botName = trimTrunc(params.botName, MAX_BOT_NAME_RUNES)
  const notifyId = trimTrunc(params.notifyId.replace(/`/g, ''), MAX_REQUEST_ID_RUNES)
  const source = params.source
    ? { chatId: trimTrunc(params.source.chatId, MAX_SOURCE_CHAT_ID_RUNES), domain: params.source.domain }
    : undefined
  return fitCard(trimTrunc(params.text, CARD_TEXT_LIMITS.answer), (content) => {
    const elements: Record<string, unknown>[] = [{ tag: 'markdown', content }]
    if (source) {
      elements.push(...sourceElements(source))
    }
    elements.push({ tag: 'hr' })
    elements.push({
      tag: 'markdown',
      content: `<font color="grey">Bot: ${botName} · Notify: \`${notifyId}\` · Status: NOTIFY</font>`
    })
    return {
      schema: '2.0',
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        template: 'indigo',
        title: { tag: 'plain_text', content: `${botName} · 消息推送` }
      },
      body: { elements }
    }
  })
}
