import { assert, describe, test } from 'orca/testing'
import { FeishuOpenApiClient } from './openapi'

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
    for (const msgType of ['text', 'interactive', 'file', 'image']) {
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
