import { assert, describe, test } from 'orca/testing'
import { sendOutboundContent } from '../core/outbound-message'
import { FeishuOpenApiClient } from './openapi'
import { retryOutboundRequest } from './outbound-policy'

describe('Outbound Feishu OpenAPI', () => {
  test('uploads multipart files/images and sends typed messages with stable UUIDs', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    let expireOnce = true
    const client = new FeishuOpenApiClient({
      appId: 'cli_test', appSecret: 'test', domain: 'https://open.feishu.cn',
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('/tenant_access_token/')) return new Response(JSON.stringify({ code: 0, tenant_access_token: 'token', expire: 7200 }))
        calls.push({ url, init })
        if (url.endsWith('/files')) {
          if (expireOnce) { expireOnce = false; return new Response(JSON.stringify({ code: 99991663 })) }
          return new Response(JSON.stringify({ code: 0, data: { file_key: 'file_key' } }))
        }
        if (url.endsWith('/images')) return new Response(JSON.stringify({ code: 0, data: { image_key: 'image_key' } }))
        return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_result', thread_id: 'thread' } }))
      }) as typeof fetch
    })
    const bytes = new TextEncoder().encode('document fixture')
    assert.equal(await client.uploadMessageFile({ name: 'legal.pdf', bytes, image: false }), 'file_key')
    assert.equal(calls.length, 2)
    const fileForm = calls[1].init!.body as FormData
    assert.equal(fileForm.get('file_type'), 'pdf')
    assert.equal(fileForm.get('file_name'), 'legal.pdf')
    assert.equal(await (fileForm.get('file') as Blob).text(), 'document fixture')
    assert.equal(new Headers(calls[1].init?.headers).has('Content-Type'), false)
    assert.equal(await client.uploadMessageFile({ name: 'photo.png', bytes, image: true }), 'image_key')
    const imageForm = calls[2].init!.body as FormData
    assert.equal(imageForm.get('image_type'), 'message')
    assert.ok(imageForm.get('image') instanceof Blob)
    assert.equal(imageForm.has('file_type'), false)
    for (const extension of ['mp4', 'opus']) {
      await client.uploadMessageFile({ name: `media.${extension}`, bytes, image: false })
      assert.equal((calls[calls.length - 1].init!.body as FormData).get('file_type'), extension)
    }
    for (const msgType of ['text', 'interactive', 'file', 'image', 'media', 'audio']) {
      const result = await client.replyMessage({ messageId: 'om_source', msgType, content: '{}', replyInThread: true, uuid: `uuid-${msgType}` })
      assert.equal(result.messageId, 'om_result')
      assert.equal(result.repliedInThread, true)
      const call: { url: string; init?: RequestInit } = calls[calls.length - 1]
      assert.ok(call.url.endsWith('/messages/om_source/reply'))
      assert.deepEqual(JSON.parse(call.init!.body as string), { msg_type: msgType, content: '{}', reply_in_thread: true, uuid: `uuid-${msgType}` })
    }
    await client.sendMessage({ target: { receiveIdType: 'chat_id', receiveId: 'oc_group' }, msgType: 'text', content: '{"text":"hello"}', uuid: 'uuid-send' })
    assert.ok(calls[calls.length - 1].url.endsWith('/messages?receive_id_type=chat_id'))
    assert.equal(JSON.parse(calls[calls.length - 1].init!.body as string).receive_id, 'oc_group')
  })

  test('only explicit rate limits retry with bounded backoff', async () => {
    const delays: number[] = []
    let attempts = 0
    const rateLimit = Object.assign(new Error('rate limited'), { feishuCode: 230020, feishuStatus: 400 })
    const wait = async (milliseconds: number) => { delays.push(milliseconds) }
    assert.equal(await retryOutboundRequest(async () => {
      attempts++
      if (attempts < 3) throw rateLimit
      return 'sent'
    }, wait), 'sent')
    assert.deepEqual(delays, [500, 1000])
    attempts = 0
    await assert.rejects(() => retryOutboundRequest(async () => { attempts++; throw rateLimit }, wait), /rate limited/)
    assert.equal(attempts, 3)
    for (const error of [new Error('timeout'), Object.assign(new Error('server'), { feishuCode: 230020, feishuStatus: 503 }), Object.assign(new Error('rejected'), { feishuCode: 230011, feishuStatus: 400 })]) {
      attempts = 0
      await assert.rejects(() => retryOutboundRequest(async () => { attempts++; throw error }, wait))
      assert.equal(attempts, 1)
    }
  })

  test('rate limited send and reply retain the same payload and UUID', async () => {
    const calls: string[] = []
    const delays: number[] = []
    const client = new FeishuOpenApiClient({
      appId: 'cli_test', appSecret: 'test', domain: 'https://open.feishu.cn',
      sleep: async (ms) => { delays.push(ms) },
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes('/tenant_access_token/')) return new Response(JSON.stringify({ code: 0, tenant_access_token: 'token', expire: 7200 }))
        calls.push(init!.body as string)
        return new Response(JSON.stringify(calls.length % 2 ? { code: 230020 } : { code: 0, data: { message_id: 'sent' } }))
      }) as typeof fetch
    })
    await client.sendMessage({ target: { receiveIdType: 'chat_id', receiveId: 'chat' }, msgType: 'text', content: '{}', uuid: 'send-stable' })
    await client.replyMessage({ messageId: 'source', replyInThread: true, msgType: 'text', content: '{}', uuid: 'reply-stable' })
    assert.equal(calls.length, 4)
    assert.deepEqual(delays, [500, 500])
    assert.equal(calls[0], calls[1])
    assert.equal(calls[2], calls[3])
  })

  test('HTTP reply rejection falls back but HTTP server failure never resends', async () => {
    for (const status of [400, 503]) {
      const calls: Array<{ url: string; body: Record<string, unknown> }> = []
      const client = new FeishuOpenApiClient({
        appId: 'cli_test', appSecret: 'test', domain: 'https://open.feishu.cn',
        fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input)
          if (url.includes('/tenant_access_token/')) return new Response(JSON.stringify({ code: 0, tenant_access_token: 'token', expire: 7200 }))
          calls.push({ url, body: JSON.parse(init!.body as string) })
          return url.endsWith('/reply')
            ? new Response(JSON.stringify({ code: calls.length === 1 ? 230071 : 230011 }), { status })
            : new Response(JSON.stringify({ code: 0, data: { message_id: 'direct' } }))
        }) as typeof fetch
      })
      const send = () => sendOutboundContent(client, { chatId: 'chat', messageId: 'source', threadId: 'thread' }, { msgType: 'text', content: '{}' }, 'uuid')
      if (status === 503) {
        await assert.rejects(send, /HTTP 503/)
        assert.equal(calls.length, 1)
      } else {
        assert.equal((await send()).messageId, 'direct')
        assert.equal(calls.length, 3)
        assert.deepEqual(calls.map((call) => call.body.reply_in_thread), [true, false, undefined])
        assert.equal(calls[2].body.receive_id, 'chat')
      }
    }
  })

  test('missing keys/IDs fail closed and uncertain reply errors never fall back', async () => {
    let calls = 0
    let failure = false
    const client = new FeishuOpenApiClient({
      appId: 'cli_test', appSecret: 'test', domain: 'https://open.feishu.cn',
      fetchImpl: (async (input: RequestInfo | URL) => {
        if (String(input).includes('/tenant_access_token/')) return new Response(JSON.stringify({ code: 0, tenant_access_token: 'token', expire: 7200 }))
        calls++
        if (failure) throw new Error('connection reset')
        return new Response(JSON.stringify({ code: 0, data: {} }))
      }) as typeof fetch
    })
    await assert.rejects(() => client.uploadMessageFile({ name: 'a.pdf', bytes: new Uint8Array([1]), image: false }), /resource key/)
    await assert.rejects(() => client.sendMessage({ target: { receiveIdType: 'open_id', receiveId: 'ou_owner' }, msgType: 'text', content: '{}', uuid: 'uuid' }), /message_id/)
    await assert.rejects(() => client.replyMessage({ messageId: 'om_source', msgType: 'text', content: '{}', replyInThread: true, uuid: 'uuid' }), /message_id/)
    failure = true
    await assert.rejects(() => client.replyMessage({ messageId: 'om_source', msgType: 'text', content: '{}', replyInThread: true, uuid: 'uuid' }), /connection reset/)
    assert.equal(calls, 4)
  })
})

test('strict thread replies only fall back on explicit unsupported-topic rejection', async () => {
  for (const [code, status] of [[230071, 400], [230019, 400], [230011, 400], [230071, 503], [230071, 408]]) {
    const attempts: boolean[] = []
    const client = new FeishuOpenApiClient({
      appId: 'example', appSecret: 'test', domain: 'https://example.invalid',
      fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
        if (String(url).includes('/tenant_access_token/')) return new Response(JSON.stringify({ code: 0, tenant_access_token: 'token', expire: 7200 }))
        attempts.push(JSON.parse(String(init?.body)).reply_in_thread)
        if (attempts.length === 1) return new Response(JSON.stringify({ code }), { status })
        return new Response(JSON.stringify({ code: 0, data: { message_id: 'quote' } }))
      }) as typeof fetch
    })
    const send = () => client.replyCard({ messageId: 'root', card: {}, replyInThread: true, strictThread: true })
    if (code === 230071 && status === 400) {
      assert.equal((await send()).repliedInThread, false)
      assert.deepEqual(attempts, [true, false])
    } else {
      await assert.rejects(send)
      assert.deepEqual(attempts, [true])
    }
  }
})
