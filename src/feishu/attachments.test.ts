import { assert, describe, test } from 'orca/testing'
import { attachmentLabel, attachmentManifest, asksAboutAttachments, collectAttachments, extractAttachments, MAX_ATTACHMENT_BYTES, normalizeAttachmentLookback, sanitizeAttachmentName } from './attachments'
import { buildMessageContext, describeMessageContent } from './context'
import { FeishuOpenApiClient } from './openapi'
import type { FeishuClient, FeishuIncomingMessage, FeishuMessageItem } from './types'

const message = (overrides: Partial<FeishuIncomingMessage> = {}): FeishuIncomingMessage => ({
  messageId: 'current', chatId: 'chat', chatType: 'group', senderOpenId: 'member', senderType: 'user',
  messageType: 'text', rawContent: '{}', text: '文件', mentions: [], createTimeMs: 900_000, ...overrides
})
const file = (messageId: string, createTimeMs = 899_000, senderId = 'member'): FeishuMessageItem => ({
  messageId, createTimeMs, senderId, msgType: 'file', content: JSON.stringify({ file_key: messageId, file_name: `${messageId}.pdf` })
})
const collector = (items: FeishuMessageItem[], parents: FeishuMessageItem[] = []) => ({
  getMessage: async () => parents, listAttachmentMessages: async () => ({ items, incomplete: false })
}) as unknown as FeishuClient

describe('Attachment metadata and collection', () => {
  test('extracts files, images, original voice and videos, and localized post resources', () => {
    for (const type of ['file', 'image', 'audio', 'media']) {
      const refs = extractAttachments('msg', type, JSON.stringify({ file_key: 'file', image_key: 'image', file_name: '../合同.pdf', duration: 42_000, file_size: 2048 }))
      assert.equal(refs.length, 1)
      assert.equal(refs[0].resourceType, type === 'image' ? 'image' : 'file')
      assert.equal(refs[0].name, '_合同.pdf')
    }
    const post = { content: [[{ tag: 'img', image_key: 'img' }, { tag: 'media', file_key: 'video' }]] }
    assert.equal(extractAttachments('post', 'post', JSON.stringify(post)).length, 2)
    assert.equal(extractAttachments('post', 'post', JSON.stringify({ zh_cn: post })).length, 2)
    for (const bad of ['invalid', 'null', '[]', '{}']) assert.equal(extractAttachments('bad', 'file', bad).length, 0)
  })

  test('cleans traversal, controls and unicode filenames and bounds UTF-8 bytes', () => {
    for (const name of ['../../secret', '..\\secret', '\u0000/a\nb', '／..／evil', '\u202efile.pdf']) {
      const cleaned = sanitizeAttachmentName(name)
      assert.ok(!/[\\/\n\u0000\u202e]/.test(cleaned))
      assert.ok(!cleaned.startsWith('.'))
    }
    assert.equal(sanitizeAttachmentName('...'), 'attachment')
    assert.ok(new TextEncoder().encode(sanitizeAttachmentName('文'.repeat(200))).length <= 180)
  })

  test('uses consistent descriptions, sizes, duration and lazy download instruction', () => {
    assert.equal(attachmentLabel({ type: 'audio', durationMs: 42_000 }), '语音 0:42')
    const raw = JSON.stringify({ file_key: 'key', file_name: '合同.pdf', file_size: 2.1 * 1024 * 1024 })
    const ref = extractAttachments('msg', 'file', raw)[0]
    assert.equal(describeMessageContent('file', raw), `[${attachmentLabel(ref)}]`)
    assert.equal(describeMessageContent('audio', JSON.stringify({ duration: 42_000 })), '[语音 0:42]')
    assert.ok(attachmentManifest('req_1', [ref]).includes('feishu(op="att", id="req_1")'))
    assert.ok(asksAboutAttachments('这个文件是什么') && asksAboutAttachments('read PDF'))
    assert.equal(asksAboutAttachments('你好'), false)
    assert.equal(normalizeAttachmentLookback(undefined), 10)
    assert.equal(normalizeAttachmentLookback(0), 1)
    assert.equal(normalizeAttachmentLookback(60), 60)
  })

  test('orders current post, explicit parent, then chronological history with deduplication', async () => {
    const parent = file('parent', 890_000, 'other')
    const msg = message({ parentId: 'parent', messageType: 'post', rawContent: JSON.stringify({ content: [[{ tag: 'img', image_key: 'inline' }]] }) })
    const result = await collectAttachments({ msg, client: collector([file('later'), parent, file('early', 880_000)], [parent]), owner: false })
    assert.deepEqual(result.refs.map((ref) => ref.key), ['inline', 'parent', 'early', 'later'])
    assert.equal(result.incomplete, false)
  })

  test('members use own ten-minute history; Owner without parent expands to all senders', async () => {
    const history = [file('self'), file('other', 898_000, 'other'), file('old', 299_999), file('future', 900_001), { ...file('deleted'), deleted: true }]
    for (const owner of [false, true]) {
      const result = await collectAttachments({ msg: message(), client: collector(history), owner })
      assert.deepEqual(result.refs.map((ref) => ref.key), owner ? ['other', 'self'] : ['self'])
    }
    const parent = file('parent', 1, 'other')
    const result = await collectAttachments({ msg: message({ parentId: 'parent' }), client: collector(history, [parent]), owner: true })
    assert.deepEqual(result.refs.map((ref) => ref.key), ['parent', 'self'])
  })

  test('p2p never expands to other senders and a custom lookback narrows collection', async () => {
    const result = await collectAttachments({ msg: message({ chatType: 'p2p' }), owner: true, lookbackMinutes: 1,
      client: collector([file('old', 839_999), file('other', 899_000, 'other'), file('self')]) })
    assert.deepEqual(result.refs.map((ref) => ref.key), ['self'])
  })

  test('thread collects all participants strictly after prior processed message and before current', async () => {
    let container: unknown
    const client = collector([])
    client.listAttachmentMessages = async (params) => {
      container = params
      return { items: [file('old', 1), file('cursor', 2), file('new', 3, 'other'), file('current', 900_000)], incomplete: false }
    }
    const result = await collectAttachments({ msg: message({ threadId: 'thread' }), client, owner: false, after: 2 })
    assert.deepEqual(result.refs.map((ref) => ref.key), ['new'])
    assert.deepEqual(container, { containerId: 'thread', thread: true, after: 2, before: 900_000 })
  })

  test('caps at 20 and distinguishes empty history from unavailable or missing parent', async () => {
    const full = await collectAttachments({ msg: message(), client: collector(Array.from({ length: 21 }, (_, index) => file(`file_${index}`))), owner: false })
    assert.equal(full.refs.length, 20)
    assert.equal(full.truncated, true)
    assert.equal((await collectAttachments({ msg: message(), client: collector([]), owner: false })).incomplete, false)
    assert.equal((await collectAttachments({ msg: message({ parentId: 'gone' }), client: collector([]), owner: false })).incomplete, true)
    const unavailable = collector([])
    unavailable.listAttachmentMessages = async () => { throw new Error('offline') }
    assert.equal((await collectAttachments({ msg: message(), client: unavailable, owner: false })).incomplete, true)
  })
})

const api = (handler: (url: URL, init?: RequestInit) => Response | Promise<Response>) => new FeishuOpenApiClient({
  appId: 'fixture', appSecret: 'fixture', domain: 'https://open.feishu.cn', fetchImpl: (async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname.includes('/tenant_access_token/')) return new Response(JSON.stringify({ code: 0, tenant_access_token: 'fixture-token', expire: 7200 }))
    return handler(url, init)
  }) as typeof fetch
})
const resource = { messageId: 'msg/slash', key: 'key/slash', type: 'audio' as const, resourceType: 'file' as const }

describe('Attachment OpenAPI', () => {
  test('degrades denied history to current and quoted attachments and skips later history calls', async () => {
    for (const denied of [{ code: 230027, status: 400 }, { code: 99991672, status: 400 }, { code: 999, status: 403 }]) {
      let queries = 0, parentReads = 0
      const logs: string[] = []
      const client = api((url) => {
        if (url.pathname.endsWith('/messages/parent')) { parentReads++; return Response.json({ code: 0, data: { items: [{ message_id: 'parent', msg_type: 'file', body: { content: JSON.stringify({ file_key: 'quoted', file_name: 'quoted.pdf' }) } }] } }) }
        queries++
        return Response.json({ code: denied.code, msg: 'secret-token' }, { status: denied.status })
      })
      const msg = message({ parentId: 'parent', messageType: 'post', rawContent: JSON.stringify({ content: [[{ tag: 'img', image_key: 'inline' }]] }) })
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await collectAttachments({ msg, client: client as unknown as FeishuClient, owner: true, log: (line) => logs.push(line) })
        assert.deepEqual(result.refs.map((ref) => ref.key), ['inline', 'quoted'])
        assert.equal(result.historyUnavailable, true)
        assert.equal(result.incomplete, true)
        const manifest = attachmentManifest('req_denied', result.refs, result.incomplete, result.truncated, 'history_unavailable')
        assert.ok(manifest.includes('仅登记本条消息与可读取的引用消息'))
        assert.ok(manifest.includes('长按文件点回复再 @'))
      }
      assert.equal(queries, 1)
      assert.equal(parentReads, 2)
      assert.equal(logs.length, 1)
      assert.ok(!logs.join('').includes('secret-token'))
    }
  })

  test('logs transient history failures without caching them as permission failures', async () => {
    let queries = 0
    const logs: string[] = []
    const client = collector([])
    client.listAttachmentMessages = async () => {
      if (++queries === 1) throw new Error('offline secret-token')
      return { items: [file('recovered')], incomplete: false }
    }
    const first = await collectAttachments({ msg: message(), client, owner: false, log: (line) => logs.push(line) })
    assert.equal(first.incomplete, true)
    assert.equal(first.historyUnavailable, undefined)
    assert.equal(logs.length, 1)
    assert.ok(!logs[0].includes('secret-token'))
    assert.deepEqual((await collectAttachments({ msg: message(), client, owner: false })).refs.map((ref) => ref.key), ['recovered'])
    assert.equal(queries, 2)
  })

  test('retries denied history after one minute and resumes collection when permission is restored', async () => {
    let queries = 0
    const logs: string[] = []
    const client = collector([])
    client.listAttachmentMessages = async () => {
      if (++queries === 1) throw Object.assign(new Error('denied'), { feishuCode: 230027 })
      return { items: [file('recovered')], incomplete: false }
    }
    const collect = (now: number) => collectAttachments({ msg: message(), client, owner: false, now, log: (line) => logs.push(line) })
    assert.equal((await collect(1000)).historyUnavailable, true)
    assert.equal((await collect(60_999)).historyUnavailable, true)
    assert.equal(queries, 1)
    const recovered = await collect(61_000)
    assert.equal(recovered.historyUnavailable, undefined)
    assert.equal(recovered.incomplete, false)
    assert.deepEqual(recovered.refs.map((ref) => ref.key), ['recovered'])
    assert.equal(queries, 2)
    assert.equal(logs.length, 1)
  })

  test('does not disable history when a quoted message returns 403', async () => {
    let queries = 0
    const logs: string[] = []
    const client = collector([file('history-file')])
    client.getMessage = async () => { throw Object.assign(new Error('private secret-token'), { feishuStatus: 403 }) }
    client.listAttachmentMessages = async () => { queries++; return { items: [file('history-file')], incomplete: false } }
    const first = await collectAttachments({ msg: message({ parentId: 'private' }), client, owner: false, log: (line) => logs.push(line) })
    assert.equal(first.incomplete, true)
    assert.equal(first.historyUnavailable, undefined)
    assert.deepEqual(first.refs.map((ref) => ref.key), ['history-file'])
    const second = await collectAttachments({ msg: message(), client, owner: false })
    assert.equal(second.incomplete, false)
    assert.deepEqual(second.refs.map((ref) => ref.key), ['history-file'])
    assert.equal(queries, 2)
    assert.equal(logs.length, 1)
    assert.ok(!logs[0].includes('secret-token'))
  })

  test('rejects empty resources and exposes bounded error metadata', async () => {
    await assert.rejects(() => api(() => new Response(new Uint8Array())).downloadAttachment(resource))
    try {
      await api(() => Response.json({ code: 230027, msg: 'secret-token' }, { status: 403 })).downloadAttachment(resource)
      assert.fail('expected permission rejection')
    } catch (error) {
      const details = error as Error & { feishuCode: number; feishuStatus: number }
      assert.equal(details.feishuCode, 230027)
      assert.equal(details.feishuStatus, 403)
      assert.ok(!details.message.includes('secret-token'))
    }
  })

  test('paginates history and omits unsupported time range on thread containers', async () => {
    for (const thread of [false, true]) {
      const calls: URL[] = []
      const client = api((url) => {
        calls.push(url)
        return Response.json({ code: 0, data: { items: [], has_more: calls.length === 1, page_token: 'next' } })
      })
      const result = await client.listAttachmentMessages({ containerId: 'container', thread, after: 1001, before: 2001 })
      assert.equal(result.incomplete, false)
      assert.equal(calls.length, 2)
      assert.equal(calls[1].searchParams.get('page_token'), 'next')
      assert.equal(calls[0].searchParams.get('container_id_type'), thread ? 'thread' : 'chat')
      assert.equal(calls[0].searchParams.get('start_time'), thread ? null : '1')
      assert.equal(calls[0].searchParams.get('end_time'), thread ? null : '3')
    }
  })

  test('marks malformed or looping pagination incomplete', async () => {
    for (const data of [{}, { items: [], has_more: true, page_token: 'same' }]) {
      const result = await api(() => Response.json({ code: 0, data })).listAttachmentMessages({ containerId: 'chat', thread: false, after: 0, before: 1 })
      assert.equal(result.incomplete, true)
    }
  })

  test('uses encoded message resource path, tenant token, correct type and original bytes', async () => {
    const bytes = new Uint8Array([79, 103, 103, 83])
    const client = api((url, init) => {
      assert.ok(url.pathname.endsWith('/messages/msg%2Fslash/resources/key%2Fslash'))
      assert.equal(url.searchParams.get('type'), 'file')
      assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer fixture-token')
      assert.equal(init?.redirect, 'error')
      return new Response(bytes)
    })
    assert.deepEqual(Array.from(await client.downloadAttachment(resource)), Array.from(bytes))
    await api((url) => { assert.equal(url.searchParams.get('type'), 'image'); return new Response(bytes) })
      .downloadAttachment({ ...resource, type: 'image', resourceType: 'image' })
  })

  test('refreshes an expired token once, never loops on persistent errors', async () => {
    let calls = 0
    const client = api(() => ++calls === 1 ? Response.json({ code: 99991663 }) : new Response('bytes'))
    assert.equal(new TextDecoder().decode(await client.downloadAttachment(resource)), 'bytes')
    assert.equal(calls, 2)
    calls = 0
    await assert.rejects(() => api(() => { calls++; return Response.json({ code: 99991663 }) }).downloadAttachment(resource))
    assert.equal(calls, 2)
  })

  test('preserves JSON attachments and bounds error responses', async () => {
    const content = '{"records":[1,2]}'
    assert.equal(new TextDecoder().decode(await api(() => new Response(content, { headers: { 'content-type': 'application/json' } })).downloadAttachment(resource)), content)
    const file = '{"code":99991663,"msg":"data"}'
    assert.equal(new TextDecoder().decode(await api(() => new Response(file, { headers: { 'content-type': 'application/json', 'content-disposition': 'attachment; filename=data.json' } })).downloadAttachment(resource)), file)
    await assert.rejects(() => api(() => new Response(new Uint8Array(65537), { status: 500 })).downloadAttachment(resource))
  })

  test('enforces declared, content-length and streamed limits', async () => {
    let calls = 0
    const client = api(() => { calls++; return new Response('x', { headers: { 'content-length': String(MAX_ATTACHMENT_BYTES + 1) } }) })
    await assert.rejects(() => client.downloadAttachment({ ...resource, size: MAX_ATTACHMENT_BYTES + 1 }))
    assert.equal(calls, 0)
    await assert.rejects(() => client.downloadAttachment(resource))
    const oversized = api(() => new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new Uint8Array(MAX_ATTACHMENT_BYTES))
      controller.enqueue(new Uint8Array(1))
      controller.close()
    } })))
    await assert.rejects(() => oversized.downloadAttachment(resource))
  })

  test('shares getMessage(parentId) across same-turn context + attachment resolution with isolated AbortSignal and no cross-turn recall cache', async () => {
    let parentReads = 0
    let deleted = false
    let releaseRead: (() => void) | null = null
    const client = collector([])
    client.getMessage = async (id, signal) => {
      parentReads++
      if (releaseRead) {
        await new Promise<void>((resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
          const prev = releaseRead!
          releaseRead = () => { prev(); resolve() }
        })
      }
      return [{
        messageId: id,
        createTimeMs: 890_000,
        senderId: 'other',
        senderType: 'user',
        deleted: deleted || undefined,
        msgType: 'file',
        content: JSON.stringify({ file_key: 'fk_shared', file_name: 'shared.pdf' })
      }]
    }

    // 1. Same-turn sequential: buildMessageContext -> collectAttachments uses 1 getMessage call.
    const msgSeq = message({ parentId: 'om_parent' })
    const ctxSeq = await buildMessageContext({ client, msg: msgSeq, ownerOpenId: 'owner' })
    const attSeq = await collectAttachments({ msg: msgSeq, client, owner: true })
    assert.ok(ctxSeq.quoted?.includes('[shared.pdf]'))
    assert.deepEqual(attSeq.refs.map((r) => r.key), ['fk_shared'])
    assert.equal(parentReads, 1)

    // 2. Same-turn concurrent with isolated AbortSignal: context timeout does not abort attachment fetch.
    const msgConc = message({ messageId: 'current_2', parentId: 'om_parent' })
    releaseRead = () => undefined
    const ctxPromise = buildMessageContext({ client, msg: msgConc, ownerOpenId: 'owner', timeoutMs: 20 })
    const attPromise = collectAttachments({ msg: msgConc, client, owner: true })
    const ctxTimedOut = await ctxPromise
    assert.ok(ctxTimedOut.quoted?.includes('超时'))
    releaseRead!()
    releaseRead = null
    const attConc = await attPromise
    assert.deepEqual(attConc.refs.map((r) => r.key), ['fk_shared'])
    assert.equal(parentReads, 2)

    // 3. Cross-turn recall safety: new msg object fetches fresh and sees deleted: true.
    deleted = true
    const msgNext = message({ messageId: 'current_3', parentId: 'om_parent' })
    const ctxNext = await buildMessageContext({ client, msg: msgNext, ownerOpenId: 'owner' })
    const attNext = await collectAttachments({ msg: msgNext, client, owner: true })
    assert.ok(ctxNext.quoted?.includes('[消息已撤回]'))
    assert.equal(attNext.refs.length, 0)
    assert.equal(attNext.incomplete, true)
    assert.equal(parentReads, 3)
  })
})
