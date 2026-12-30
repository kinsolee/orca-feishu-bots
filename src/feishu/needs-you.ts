// Adapted from yakwu/orca-feishu-bots 0.9.1, © 2026 yakwu, MIT (see LICENSE).
import { isPlainObject } from '../core/utils'
import { truncateRunes } from './cards'

export interface Decision {
  question: string
  replies?: { label: string; recommended?: boolean; detail?: string }[]
  multi?: boolean
}
export interface Question {
  number: number
  title: string
  context: string
  decisions: Decision[]
}
export interface QuestionAction {
  appId: string
  operator: string
  messageId: string
  chatId: string
  nonce: string
  choice?: unknown
  form?: Record<string, unknown>
}
export type QuestionHandler = (action: QuestionAction) => { type: 'info' | 'error'; content: string }

export function parseQuestionAction(raw: Uint8Array): QuestionAction | undefined {
  let body
  try { body = JSON.parse(new TextDecoder().decode(raw)) } catch { return }
  if (body?.header?.event_type !== 'card.action.trigger') return
  const event = body.event, action = event?.action, value = action?.value
  if (value?.action !== 'needs-you') return
  const appId = body.header.app_id, operator = event.operator?.open_id
  const messageId = event.context?.open_message_id, chatId = event.context?.open_chat_id
  if (![appId, operator, messageId, chatId, value.nonce].every(v => typeof v === 'string' && v.length > 0)) return
  return { appId, operator, messageId, chatId, nonce: value.nonce, choice: value.choice,
    form: isPlainObject(action.form_value) ? action.form_value : undefined }
}

const plain = (content: string) => ({ tag: 'plain_text', content })
const paragraph = (content: string) => ({ tag: 'div', text: plain(content) })
const card = (title: string, elements: object[]) => ({
  schema: '2.0', config: { update_multi: true, enable_forward: false },
  header: { title: plain(title) }, body: { elements }
})

export function statusCard(number: number, status: string) {
  return card('#' + number + ' · Orca', [paragraph(truncateRunes(status, 4000))])
}

export function topicStatus(status: '已处理' | '已处理，未续跑' | '已处理，等待续跑' | '已处理，正在续跑' | '卡片已失效' |
  '内容过长，未提交，请在 Orca 作答' | '尚未确认写入，请在 Orca 核对。' | '已提交，正在写入') {
  return card('待决定', [paragraph(status)])
}

export function topicFields(item: Question) {
  return item.decisions.map(d => [d.question, ...(d.replies ?? []).map(r => r.label)])
}

export function topicCard(item: Question, nonceFor: (choice?: number) => string) {
  // Never pass title, context, reply details or arbitrary fields to the shared renderer.
  return controls('待决定', '', item.decisions.map(({ question, replies, multi }) =>
    ({ question, multi, replies: replies?.map(({ label }) => ({ label })) })), nonceFor)
}

export function questionCard(item: Question, nonceFor: (choice?: number) => string) {
  return controls('#' + item.number + ' · ' + truncateRunes(item.title, 120), item.context, item.decisions, nonceFor)
}

function controls(title: string, context: string, decisions: Decision[], nonceFor: (choice?: number) => string) {
  const callback = (choice?: number) => [{ type: 'callback', value: { action: 'needs-you', nonce: nonceFor(choice), choice } }]
  const elements: object[] = [], fields: object[] = []
  if (context) elements.push(paragraph(truncateRunes(context, 480)))
  decisions.forEach(({ question, replies, multi }, index) => {
    const label = decisions.length > 1 ? String(index + 1) + '. ' + question : question
    if (decisions.length === 1 && replies?.length && !multi) {
      elements.push(paragraph(label))
      replies.forEach((reply, choice) => {
        if (reply.detail) elements.push(paragraph(reply.detail))
        elements.push({ tag: 'button', text: plain(reply.label), type: reply.recommended ? 'primary' : 'default',
          behaviors: callback(choice) })
      })
      return
    }
    const name = 'q' + index
    fields.push(paragraph(label))
    if (replies?.length) {
      fields.push({
        tag: multi ? 'multi_select_static' : 'select_static', name, width: 'fill', required: true,
        placeholder: plain('请选择'),
        options: replies.map((reply, i) => ({
          text: plain(reply.label + (reply.recommended ? '（推荐）' : '')), value: String(i)
        }))
      })
    } else {
      fields.push({ tag: 'input', name, width: 'fill', required: true, placeholder: plain('输入回复') })
    }
  })
  if (fields.length) {
    fields.push({ tag: 'button', name: 'submit', type: 'primary', form_action_type: 'submit',
      text: plain('确认提交'), behaviors: callback() })
    elements.push({ tag: 'form', name: 'answers', elements: fields })
  }
  return card(title, elements)
}

// Never trust labels supplied by a callback. Resolve indices against the freshly verified question.
export function readAnswers({ decisions }: Question, action: QuestionAction): string[] | undefined {
  const answers: string[] = []
  for (const [i, { replies, multi }] of decisions.entries()) {
    const value = action.form?.['q' + i]
    if (!replies?.length) {
      if (typeof value !== 'string' || !value.trim()) return
      answers.push(value.trim())
      continue
    }
    const choices = multi ? value : [decisions.length === 1 ? action.choice : value]
    if (!Array.isArray(choices) || !choices.length || choices.length > replies.length) return
    const selected = new Set<string>()
    for (const choice of choices) {
      if ((typeof choice !== 'number' && typeof choice !== 'string') || !/^(0|[1-9]\d*)$/.test(String(choice))) return
      const label = replies[Number(choice)]?.label
      if (!label || selected.has(label)) return
      selected.add(label)
    }
    answers.push([...selected].join('、'))
  }
  return answers
}
