import { randomUUID } from 'node:crypto'
import type { CallbackOutcome, RelayCallbackResult } from '../bridge/callback-server'
import { CARD_TEXT_LIMITS, truncateRunes } from '../feishu/cards'
import type { BotProfile, BridgeRequestRecord as Row, RelayChange } from '../types'
import type { RelayDelivery } from './active-delivery'
import { activeRef } from './active-scope'
import { attachGroupRelayPromptContext, buildRelayHandoffPrompt, validateGroupRelayRequest, type RelayBotLookupEnv } from './group-relay'
import { buildConversationKey } from './guard'
import { memberPayload, neutralizeMemberText, resolveMemberIdentity, senderHeader } from './member-access'
import { digest } from './needs-you-items'
import { RelayLedger, uncertain, type Entry, type Job, type DecisionRef } from './relay-ledger'
import type { RequestEngineEnv } from './request-engine'
import { alreadySettledOutcome, buildRecordCard } from './request-flow'
import { resolveBotRoutes } from './routes'
import { displaySenderName } from './snapshot'
import { createKeyedSerialQueue } from './utils'

interface Hooks {
  lookup(): RelayBotLookupEnv
  answer(source: Row, mode?: 'new' | 'delivered', relay?: RelayDelivery): Promise<CallbackOutcome>
  retire(id: string): Promise<void>
  dispatched(child: Row): Promise<void>
  checkDecision(bot: string, ref: DecisionRef): Promise<boolean>
}
const limitCodes = ['relay_max_rounds', 'relay_direction_limit', 'relay_topic_limit']
const failure = (code: string, message: string): RelayCallbackResult => ({ ok: false, code, message })

export class ReliableRelay {
  readonly ledger
  private readonly serial = createKeyedSerialQueue()
  private readonly running = new Set<string>()

  constructor(private env: RequestEngineEnv, private hooks: Hooks) {
    this.ledger = new RelayLedger(env.store, env.now)
  }

  timeout(id: string) {
    return Math.max(5, this.env.getSettings().requestTimeoutSec, this.ledger.timeout(id)) * 1000
  }

  private validate(source: Row, bot: BotProfile, rawTo: unknown) {
    return validateGroupRelayRequest({
      sourceRecord: source, sourceBot: bot, sourceOwnerState: this.env.store.getOwnerState(bot.id), rawTo,
      settings: this.env.getSettings(), env: { ...this.hooks.lookup(),
        policy: (r, b) => this.ledger.policy(r, b, source.requestId) }
    })
  }

  // Called under the source request lock. Commit the intended reply and stable
  // child identity before any terminal delivery or webhook side effect.
  async prepare(source: Row, bot: BotProfile, input: { answer: string; type?: 'text'; relayTo?: unknown; relayPrompt?: string }) {
    if (this.ledger.get(source.requestId) || this.ledger.replaced(source.requestId) || source.relayCancelled ||
        (source.outcome && (source.outcome !== 'timeout' || source.deliveredLate))) return alreadySettledOutcome(source)
    const active = bot.enableActiveMessaging
      ? { ref: activeRef(bot, this.env.store.getOwnerState(bot.id)) ?? '' } : undefined
    const answer = { ...source, usage: undefined, attachments: undefined, progressHistory: [], rawText: '',
      finalAnswer: active ? input.answer : truncateRunes(input.answer, CARD_TEXT_LIMITS.answer), finalReplyType: input.type }
    let rejection: RelayCallbackResult | undefined
    await this.ledger.create(source.requestId, bot, () => {
      const result = input.relayTo === undefined ? undefined : this.validate(source, bot, input.relayTo)
      // Even when there is no eligible handoff, a replacement POST can lose
      // its receipt. Journal only the reply, without reserving any quota.
      if (!result || (!result.ok && !limitCodes.includes(result.code))) {
        rejection = result
        return { source: answer, active, replyOnly: true, childId: source.requestId, targetId: bot.id,
          targetBinding: this.ledger.binding(bot), task: '', prompt: '' }
      }
      const reason = result.ok ? undefined : result.code
      const target = result.ok ? result.targetBot : bot
      const root = this.env.store.peekRequest(source.rootRequestId ?? source.requestId)
      const task = truncateRunes(input.relayPrompt?.trim() || '请基于上一位机器人的群聊回复继续接力处理。', 400)
      const clean = (s: string) => target.enableMemberAccess ? neutralizeMemberText(s) : s
      return { source: answer, active,
        targetId: target.id, targetBinding: this.ledger.binding(target), childId: 'req_' + randomUUID(), task, reason,
        prompt: buildRelayHandoffPrompt({ rootPrompt: clean(root?.promptText || source.promptText), fromBotName: clean(bot.name),
          previousAnswer: clean(input.answer), previousRequestId: source.requestId, handoffTask: clean(task) }) }
    })
    return { ok: true, relay: rejection }
  }

  bindSource(botId: string, context: string | undefined, at: number) {
    if (!context || context.match(/Feishu-Request:/gi)?.length !== 1) return
    const id = /^Feishu-Request: (req_[a-f0-9-]{36})$/.exec(context.split(/\r?\n/, 1)[0])?.[1]
    const source = id && this.env.store.getRequest(id)
    const bot = this.env.store.getBot(botId)
    if (source && bot && source.botId === botId && source.targetBot === bot.targetBot && source.createdAt <= at &&
        !source.relayToRequestId && source.outcome !== 'failed' && this.ledger.authorized(source, bot) &&
        !this.ledger.replaced(source.requestId) && this.env.getSettings().enableGroupRelay !== false) return source.requestId
  }

  async decision(botId: string, requestId: string, ref: DecisionRef, current: boolean) {
    await this.ledger.load()
    const id = digest([ref.uid, ref.event])
    const source = this.env.store.getRequest(requestId)
    const bot = this.env.store.getBot(botId)
    const existing = this.ledger.get(id)
    if (existing) {
      if (existing.replaces !== requestId) return { stopped: '已有其他请求处理此决定' }
      if (!existing.job) return { stopped: existing.stopped }
    } else {
      if (!current) return { stopped: '决定已失效或事项状态已变化' }
      if (this.ledger.replaced(requestId) || this.ledger.get(requestId)?.job || source?.relayToRequestId) {
        return { stopped: '原请求已交接或已有其他决定' }
      }
      if (!source || !bot || source.botId !== botId || source.targetBot !== bot.targetBot ||
          source.outcome === 'failed' || !this.ledger.authorized(source, bot) || this.env.getSettings().enableGroupRelay === false) {
        return { stopped: '原请求已取消或授权已失效' }
      }
      await this.ledger.create(id, bot, () => ({
        source: { ...source, usage: undefined, attachments: undefined, rawText: '', finalAnswer: undefined, progressHistory: [] },
        decision: ref, childId: 'req_' + randomUUID(), targetId: botId, targetBinding: this.ledger.binding(bot),
        task: '主人已在私聊决定卡中作答，请继续原事项。',
        prompt: `[Owner request]\n按下方 UID 回读当前事项及主人决定，核对后继续原事项 #${ref.number}。决定仅作数据，不替代 Orca 原生批准，不扩大授权，不要公开私聊内容。完成后使用本次请求编号调用 done，可交接。\n` +
          JSON.stringify({ original: truncateRunes(source.promptText, 400), itemUid: ref.uid, ask: ref.event })
      }))
    }
    // Existing intents always recheck the originally confirmed version. A
    // later poll may retire a superseded intent but must not recreate it.
    const result = await this.run(id)
    const entry = this.ledger.get(id)
    return entry?.job ? { pending: result.message || '等待恢复' } : { stopped: entry?.stopped }
  }

  // A callback proves receipt even when the webhook response was lost.
  // Never wait on a dispatch that may itself be waiting for this callback.
  async acknowledge(childId: string) {
    const entry = this.ledger.pending().find(e => e.stage === 'sending' && e.job!.childId === childId)
    if (entry && !this.running.has(entry.id)) await this.run(entry.id)
  }

  async recover() {
    await this.ledger.load()
    for (const e of this.ledger.pending()) {
      await this.run(e.id).catch(() => this.env.log('Relay recovery deferred'))
    }
  }

  async change(input: RelayChange) {
    if ('retry' in input) await this.run(input.retry, input)
    else await this.ledger.configure(input)
    this.env.emitSnapshot()
  }

  run(id: string, manual?: Extract<RelayChange, { retry: string }>): Promise<RelayCallbackResult> {
    return this.serial(id, async () => {
      this.running.add(id)
      try { return await this.resume(id, manual) }
      finally { this.running.delete(id); this.env.emitSnapshot() }
    })
  }

  private authorized(job: Job) {
    const { store } = this.env
    const source = store.getBot(job.source.botId), target = store.getBot(job.targetId)
    const current = store.peekRequest(job.source.requestId)
    if (this.ledger.get(job.source.requestId)?.job?.source.relayCancelled ||
        !source || !target || this.env.getSettings().enableGroupRelay === false ||
        !this.ledger.authorized(job.source, source) || this.ledger.binding(target) !== job.targetBinding ||
        current?.relayCancelled || current?.outcome === 'failed' || current?.deliveryBlocked ||
        (current?.relayToRequestId && current.relayToRequestId !== job.childId) ||
        store.peekRequest(job.childId)?.relayCancelled) return false
    if (job.decision) return !!target.enableNeedsYou && !!target.autoConnect && !!this.env.getSettings().autoConnect
    return !!job.reason || this.validate(job.source, source, job.targetId).ok
  }

  private async stop(e: Entry, message: string) {
    const job = e.job!
    const undelivered = e.stage === 'prepared' || e.stage === 'replying'
    await this.env.store.updateRequest(job.source.requestId, r => ({ ...r, relayError: message,
      ...(undelivered && r.status !== 'posted' ? { status: 'posted' as const, outcome: 'failed' as const,
        deliveryBlocked: true, errorMessage: message, completedAt: this.env.now() } : {})
    }), { flush: true })
    const child = this.env.store.peekRequest(job.childId)
    if (child && !child.outcome && child.status === 'received') {
      await this.env.store.updateRequest(job.childId, r => ({ ...r, status: 'posted', outcome: 'failed', errorMessage: message }))
    }
    await this.ledger.move(e, 'done', { charged: e.charged && e.stage === 'sending', stopped: message })
    return failure('relay_unauthorized', message)
  }

  private async notice(e: Entry, bot: BotProfile, reason: string) {
    const source = e.job!.source
    const client = this.env.getClient(bot.id)
    const route = (source.relayChain ?? [bot.name]).join(' → ').replace(/[<>]/g, '')
    const message = `交接停在 ${bot.name.replace(/[<>]/g, '')}，${reason} 已走路线：${route}`
    await this.env.store.updateRequest(source.requestId, r => ({ ...r, relayError: message }))
    if (!client || !this.hooks.lookup().isBotOnline(bot.id)) return failure('relay_target_offline', message)
    const code = e.job!.reason!
    e = await this.ledger.reserveNotice(e)
    if (!e.job) return failure(code, message)
    if (!this.authorized(e.job!)) return this.stop(e, '原请求授权失效')
    const text = `<at user_id="${source.senderOpenId}">主人</at> ${message}`
    const params = { messageId: source.rootId || source.messageId, replyInThread: true, uuid: 'stop-' + source.requestId }
    try {
      if (client.replyMessage) await client.replyMessage({ ...params, msgType: 'text', content: JSON.stringify({ text }) })
      else await client.replyText({ ...params, text })
    } catch { return failure('relay_unknown', '话题提醒待核对') }
    await this.ledger.move(e, 'done')
    return failure(e.job!.reason!, message)
  }

  private async resume(id: string, manual?: Extract<RelayChange, { retry: string }>): Promise<RelayCallbackResult> {
    const { store, now } = this.env
    let e = this.ledger.get(id)
    if (!e?.job || (manual && manual.revision !== e.revision)) return failure('already_settled', '状态已更新')
    const job = e.job
    const source = job.source
    const bot = store.getBot(source.botId), target = store.getBot(job.targetId)
    const child = store.peekRequest(job.childId)
    if (e.stage === 'accepted' || (e.stage === 'sending' && child && !child.relayCancelled && (child.outcome || child.status === 'dispatched'))) {
      return this.finish(e)
    }
    if (source.relayCancelled) return this.stop(e, '交接已取消')
    const posted = store.peekRequest(source.requestId)
    if (e.stage === 'replying' && posted?.status === 'posted' && posted.outcome === 'completed' && !posted.deliveryBlocked) {
      if (job.replyOnly) {
        await this.ledger.move(e, 'done')
        return { ok: true }
      }
      e = await this.ledger.move(e, 'ready')
    }
    const answering = e.stage === 'prepared' || e.stage === 'replying'
    if (answering && (!bot || !this.ledger.sourceAuthorized(source, bot) || posted?.relayCancelled ||
        (posted?.deliveryBlocked && !(job.active && posted.outcome === 'completed')) || posted?.outcome === 'failed')) return this.stop(e, '来源已取消或授权失效')
    if (uncertain(e)) {
      if (manual?.confirmed !== true) return failure('relay_unknown', '结果未知，请先核对后在设置中处理')
      if (manual.action === 'abandon') return this.stop(e, '已人工放弃')
      if (manual.action === 'delivered') {
        if (e.stage === 'notice') {
          await this.ledger.move(e, 'done')
          return { ok: true }
        }
        if (e.stage === 'sending' && child) return this.finish(await this.ledger.move(e, 'accepted'))
        if (e.stage === 'posting') {
          await this.ledger.move(e, 'card', { job: { ...job, cardConfirmed: true } })
          return this.resume(id)
        }
      }
    }
    // The owner's reply is independent of permission to launch the next hop.
    if (answering) {
      const confirmed = manual?.action === 'delivered'
      const confirmSummary = confirmed && job.active?.part === 'summary'
      const mode = confirmed && !confirmSummary ? 'delivered' : e.stage === 'replying' || job.active?.newCard ? 'new' : undefined
      if (mode !== 'delivered' && job.active && (!bot || !job.active.ref ||
          activeRef(bot, store.getOwnerState(bot.id)) !== job.active.ref)) return this.stop(e, '来源主动发送授权已失效')
      if (mode !== 'delivered' && !this.hooks.lookup().isBotOnline(source.botId)) {
        return failure('relay_source_offline', '等待来源机器人连接')
      }
      const active = job.active && { ...job.active, newCard: mode === 'new',
        part: confirmSummary ? 'file' as const : job.active.part }
      e = await this.ledger.move(e, 'replying', { job: { ...job, active } })
      const result = await this.hooks.answer(source, mode, active && {
        ref: active.ref, uuid: source.requestId + (source.outcome === 'timeout' ? '-late' : '-completed'),
        fileUuid: source.requestId + '-file', part: active.part,
        beforePart: async part => {
          const current = e!
          e = await this.ledger.move(current, 'replying', { job: { ...current.job!, active: { ...active, part } } })
        }
      })
      if (!result.ok) {
        if (active && result.code === 'unavailable') {
          await this.ledger.move(e, 'prepared')
          return failure('relay_source_offline', '答复尚未发出，等待来源机器人连接')
        }
        if (result.code === 'forbidden' || result.code === 'already_settled') return this.stop(e, '来源已取消或授权失效')
        return failure('relay_unknown', '来源答复待核对')
      }
      if (job.replyOnly) {
        await this.ledger.move(e, 'done')
        return result
      }
      e = await this.ledger.move(e, 'ready')
    }
    if (bot && target && e.stage === 'retry' && !job.decision && this.hooks.lookup().isBotOnline(target.id)) {
      // The last slot may have been taken while offline. Reserve it again
      // under the journal lock or replace this attempt with a stop notice.
      const prior = e
      e = await this.ledger.write(() => {
        if (this.ledger.get(id) !== prior) throw new Error('交接状态已变化')
        const check = this.validate(source, bot, target.id)
        if (!check.ok && limitCodes.includes(check.code)) {
          return { ...prior, revision: prior.revision + 1, stage: 'ready', charged: false,
            job: { ...job, reason: check.code, targetId: bot.id, targetBinding: this.ledger.binding(bot) } }
        }
        return { ...prior, revision: prior.revision + 1, stage: job.receipt ? 'card' : 'ready', charged: check.ok }
      })
      if (e.job?.reason) {
        if (child && !child.outcome) await store.updateRequest(job.childId, r => ({ ...r, outcome: 'failed', status: 'posted', errorMessage: '交接已达上限' }))
        return this.resume(id)
      }
    }
    if (e.stage === 'retry' && target && !this.hooks.lookup().isBotOnline(target.id) &&
        bot && !job.decision && !this.authorized(job)) {
      const check = this.validate(source, bot, target.id)
      if (!check.ok && limitCodes.includes(check.code)) return failure('relay_target_offline', '等待目标重连后复核额度')
    }
    if (!bot || !target || !this.authorized(job)) return this.stop(e, '交接授权已失效或已取消')
    if (job.decision) {
      const blocked = await this.checkDecision(e, target.id, job.decision)
      if (blocked) return blocked
      await this.hooks.retire(source.requestId)
    }
    if (job.reason) {
      if (!limitCodes.includes(job.reason)) return this.stop(e, '交接授权已失效')
      const reason = job.reason === 'relay_direction_limit' ? '本链同方向已达 3 次。' :
        job.reason === 'relay_topic_limit' ? '话题滚动 24 小时已达 40 次。' : `本链已达 ${this.ledger.limit(bot, source.chatId)} 次。`
      return this.notice(e, bot, reason)
    }
    const client = this.env.getClient(target.id)
    if (!client || !this.hooks.lookup().isBotOnline(target.id)) {
      if (e.stage !== 'retry' && !uncertain(e)) await this.ledger.move(e, 'retry', { charged: false })
      return failure('relay_target_offline', '目标离线，重连后恢复')
    }
    const route = resolveBotRoutes(target).defaultRoute
    const owner = store.getOwnerState(target.id)
    const anchor = source.rootId || source.messageId
    const conv = buildConversationKey({ ...source, domain: target.domain, botId: target.id, appId: target.appId,
      targetBot: route.name, rootId: anchor, messageId: anchor })
    const identity = target.enableMemberAccess ? resolveMemberIdentity({ senderOpenId: owner.ownerOpenId!,
      ownerOpenId: owner.ownerOpenId, ownerName: owner.ownerName }) : undefined
    const depth = job.decision ? 0 : (source.relayDepth ?? 0) + 1
    const record: Row = child ?? {
      requestId: job.childId, botId: target.id, appId: target.appId, tenantAppScope: conv.tenantAppScope,
      messageId: anchor, rootId: anchor, chatId: source.chatId, chatType: 'group', threadId: source.threadId,
      conversationKey: conv.conversationKey, senderOpenId: owner.ownerOpenId!, senderName: displaySenderName(owner.ownerName || source.senderName),
      ...(identity ? { senderRole: identity.role, senderLabel: identity.label } : {}),
      rawText: job.task, promptText: job.task, targetBot: route.name, status: 'received', progressHistory: [],
      relayBinding: job.targetBinding, relayDepth: depth, relayMaxRounds: this.ledger.limit(bot, source.chatId),
      rootRequestId: job.decision ? job.childId : source.rootRequestId ?? source.requestId,
      relayChain: [...(job.decision ? [] : source.relayChain ?? [bot.name]), target.name],
      relayPath: [...(job.decision ? [] : source.relayPath ?? [bot.appId]), target.appId],
      ...(!job.decision ? { relayParentRequestId: source.requestId, relayFromBotName: bot.name, relayFromBotId: bot.id } : {}),
      createdAt: now(), updatedAt: now(), deadlineAt: now() + this.timeout(target.id)
    }
    if (!job.decision && !store.peekRequest(source.requestId)) {
      // Restore the authorized source for the handoff's lazy ctx pointer.
      await store.saveRequest({ ...source, status: 'posted', outcome: 'completed', postedAt: now(), completedAt: now() })
    }
    if (!child) await store.saveRequest(record)
    if (!job.decision) await store.updateRequest(source.requestId, r => ({ ...r, relayToRequestId: record.requestId,
      relayToBotName: target.name, relayError: undefined }), { flush: true })
    await store.upsertBinding({ conversationKey: record.conversationKey, botId: target.id, appId: target.appId,
      tenantAppScope: conv.tenantAppScope, chatId: record.chatId, chatType: 'group', threadOrRootId: conv.threadOrRootId,
      targetBot: route.name, lastRequestId: job.childId, lastMessageId: anchor,
      createdAt: store.getBinding(conv.conversationKey)?.createdAt ?? now(), updatedAt: now() })

    await store.flush()
    if (e.stage === 'sending' && manual?.action === 'delivered') return this.finish(await this.ledger.move(e, 'accepted'))
    if (!job.receipt && !job.cardConfirmed) {
      e = await this.ledger.move(e, 'posting')
      if (!this.authorized(job)) return this.stop(e, '交接授权失效')
      const card = buildRecordCard(record, target, { stage: 'received' })
      const params = { messageId: anchor, replyInThread: true, uuid: record.requestId }
      try {
        const receipt = client.replyMessage
          ? await client.replyMessage({ ...params, msgType: 'interactive', content: JSON.stringify(card) })
          : await client.replyCard({ ...params, card })
        if (!receipt.messageId) throw new Error('Missing receipt')
        e = await this.ledger.move(e, 'card', { job: { ...job, receipt } })
      } catch { return failure('relay_unknown', '进度卡待核对') }
    }
    const receipt = e.job!.receipt
    const updated = await store.updateRequest(record.requestId, r => ({ ...r, progressMessageId: receipt?.messageId,
      repliedInThread: receipt?.repliedInThread ?? true, threadId: receipt?.threadId ?? r.threadId }), { flush: true })
    if (!updated || updated.outcome) return this.stop(e, '请求已取消')
    await this.ledger.observe(updated, target)
    const prompt = attachGroupRelayPromptContext({ record: updated, sourceBot: target, sourceOwnerState: owner,
      promptBody: job.prompt, settings: this.env.getSettings(), env: this.hooks.lookup() })
    if (job.decision) {
      const blocked = await this.checkDecision(e, target.id, job.decision)
      if (blocked) return blocked
    }
    e = await this.ledger.move(e, 'sending')
    if (!this.authorized(job)) return this.stop(e, '交接授权失效')
    if (!this.hooks.lookup().isBotOnline(target.id)) {
      await this.ledger.move(e, 'retry', { charged: false })
      return failure('relay_target_offline', '目标离线')
    }
    const result = await this.env.dispatcher.dispatch({
      target_bot: route.name, chat_type: 'group', sender_name: updated.senderName, ...memberPayload(identity),
      thread_id: updated.threadId, message_id: anchor, received_at: new Date(now()).toISOString(),
      ...(prompt.relay ? { relay: prompt.relay } : {}), conversation_key: updated.conversationKey, request_id: updated.requestId,
      text: identity ? senderHeader(identity) + '\n' + prompt.text : prompt.text
    }, { webhookUrl: route.webhookUrl, singleAttempt: true }).catch(() => undefined)
    const current = store.peekRequest(job.childId)
    if (!result?.accepted && !current?.outcome && current?.status !== 'dispatched') {
      if (result?.statusCode && [400, 401, 403, 404, 405, 410, 413, 415, 422].includes(result.statusCode)) {
        await this.ledger.move(e, 'retry', { charged: false })
        return failure('relay_rejected', '明确未受理，可在设置中重试')
      }
      return failure('relay_unknown', '派发待核对，请在设置中处理')
    }
    return this.finish(await this.ledger.move(e, 'accepted'))
  }

  private async checkDecision(e: Entry, botId: string, ref: DecisionRef) {
    if (!this.hooks.lookup().isBotOnline(botId)) return failure('relay_target_offline', '等待连接')
    const valid = await this.hooks.checkDecision(botId, ref).catch(() => undefined)
    if (valid === undefined || !this.hooks.lookup().isBotOnline(botId)) {
      return failure('relay_target_offline', '等待重新核对决定')
    }
    if (!valid) return this.stop(e, '决定已失效或事项版本已变化')
  }

  private async finish(e: Entry) {
    const id = e.job!.childId
    const child = this.env.store.getRequest(id)
    if (child && !child.outcome && child.status !== 'dispatched') await this.hooks.dispatched(child)
    await this.ledger.move(e, 'done')
    return { ok: true, request_id: id, target_bot: child?.targetBot, relay_depth: child?.relayDepth,
      max_rounds: child?.relayMaxRounds, root_request_id: child?.rootRequestId, relay_chain: child?.relayChain }
  }
}
