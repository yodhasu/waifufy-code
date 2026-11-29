import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'

const tempDir = mkdtempSync(join(tmpdir(), 'wc-m1-providers-'))
process.env.WC_DATA_DIR = tempDir

const { estimateCostUsd, getModelProfile, listModelChoices } = await import('../../link/src/harness/providers/catalog.ts')
const {
  classifyHttpError,
  completeProviderTurn,
  parseSseEvents,
  ProviderError,
  safeParseToolJson,
  sanitizeMessagesForProvider,
  streamProviderTurn,
} = await import('../../link/src/harness/providers/types.ts')
const { openAiResponsesAdapter } = await import('../../link/src/harness/providers/openai-responses.ts')
const { openAiChatAdapter } = await import('../../link/src/harness/providers/openai-chat.ts')
const { anthropicAdapter } = await import('../../link/src/harness/providers/anthropic.ts')
const { geminiAdapter } = await import('../../link/src/harness/providers/gemini.ts')

after(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

function sseStream(chunks) {
  const enc = new TextEncoder()
  return new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch))
      c.close()
    },
  })
}

describe('M1 harness providers & catalog', () => {
  test('catalog resolves gpt-6-luna, raon-1-mini, aliases, unknown fallback, and cost', () => {
    const luna = getModelProfile('gpt-6-luna')
    assert.equal(luna.provider, 'openai-responses')
    assert.equal(luna.maxTokens, 256_000)
    assert.equal(luna.supportsWebSearch, true)
    assert.equal(luna.supportsEffort, true)

    const raon = getModelProfile('raon-1-mini')
    assert.equal(raon.provider, 'openai-chat')
    assert.equal(raon.supportsEffort, false)

    assert.equal(getModelProfile('opus').id, 'claude-opus-4-6')

    const custom = getModelProfile('my-local-llama', 'openai-chat')
    assert.equal(custom.maxTokens, 128_000)
    assert.equal(custom.supportsEffort, false)
    assert.equal(custom.provider, 'openai-chat')

    const choices = listModelChoices('openai-responses')
    assert.ok(choices.some((c) => c.value === 'gpt-6-luna' && c.supportsFastMode === true))

    const cost = estimateCostUsd(luna, { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 200_000, cacheWriteTokens: 0 })
    assert.ok(cost > 3 && cost < 4)
  })

  test('sanitizeMessagesForProvider strips foreign reasoning metadata and drops empty assistant turns', () => {
    const msgs = [
      {
        role: 'assistant',
        content: [{ type: 'reasoning', provider: 'anthropic', text: 'secret', opaque: { type: 'thinking', signature: 'sig' } }],
      },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', provider: 'openai-responses', opaque: { id: 'rs_1', type: 'reasoning' } },
          { type: 'text', text: 'hello' },
        ],
      },
    ]
    const forOpenAi = sanitizeMessagesForProvider(msgs, 'openai-responses')
    assert.equal(forOpenAi.length, 1)
    assert.equal(forOpenAi[0].content.length, 2)
    assert.equal(forOpenAi[0].content[0].type, 'reasoning')

    const forRaon = sanitizeMessagesForProvider(msgs, 'openai-chat')
    assert.equal(forRaon.length, 1)
    assert.deepEqual(forRaon[0].content, [{ type: 'text', text: 'hello' }])
  })

  test('parseSseEvents handles split chunks, CRLF, comments, multi-line data, and EOF flush', async () => {
    const stream = sseStream([
      ': ping\r\n',
      'event: message\r\ndata: {"a":',
      '1}\r\ndata: extra\r\n\r\n',
      'data: {"b":2}',
    ])
    const events = []
    for await (const ev of parseSseEvents(stream)) events.push(ev)
    assert.deepEqual(events, [
      { event: 'message', data: '{"a":1}\nextra' },
      { data: '{"b":2}' },
    ])
  })

  test('openai-responses builds store:false + web_search + OAuth backend and parses SSE', async () => {
    const req = openAiResponsesAdapter.buildRequest({
      model: 'gpt-6-luna',
      baseUrl: 'https://api.openai.com/v1',
      oauthToken: { accessToken: 'tok-test', accountId: 'acc-123' },
      system: { staticPrefix: 'sys', dynamicSuffix: '', full: 'sys' },
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'search docs' }] },
        { role: 'assistant', content: [{ type: 'reasoning', provider: 'anthropic', opaque: { sig: 'x' } }, { type: 'text', text: 'ok' }] },
      ],
      tools: [{ name: 'Read', description: 'read', inputSchema: { type: 'object' } }],
      reasoningEffort: 'high',
      fastMode: true,
      webSearch: true,
    })
    assert.equal(req.url, 'https://chatgpt.com/backend-api/codex/responses')
    assert.equal(req.headers['ChatGPT-Account-Id'], 'acc-123')
    assert.equal(req.body.store, false)
    assert.equal(req.body.stream, true)
    assert.deepEqual(req.body.reasoning, { effort: 'high' })
    assert.equal(req.body.service_tier, 'priority')
    assert.ok(req.body.tools.some((t) => t.type === 'web_search'))
    assert.ok(!JSON.stringify(req.body.input).includes('sig'))

    const res = new Response(
      sseStream([
        'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"web_search_call","id":"ws1","action":{"query":"test"}}}\n\n',
        'data: {"type":"response.output_text.delta","delta":"Hi "}\n\n',
        'data: {"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","call_id":"call_1","name":"Read"}}\n\n',
        'data: {"type":"response.function_call_arguments.delta","output_index":1,"delta":"{\\"file\\":"}\n\n',
        'data: {"type":"response.function_call_arguments.delta","output_index":1,"delta":"\\"a.ts\\"}"}\n\n',
        'data: {"type":"response.function_call_arguments.done","output_index":1,"arguments":"{\\"file\\":\\"a.ts\\"}"}\n\n',
        'data: {"type":"response.completed","response":{"usage":{"input_tokens":10,"output_tokens":5,"input_tokens_details":{"cached_tokens":4}}}}\n\n',
      ]),
    )
    const out = []
    for await (const ev of openAiResponsesAdapter.parseStream(res, new AbortController().signal)) out.push(ev)
    assert.equal(out.find((e) => e.t === 'web_search')?.status, 'searching')
    assert.equal(out.find((e) => e.t === 'text_delta')?.text, 'Hi ')
    const toolDone = out.find((e) => e.t === 'tool_call_done')
    assert.deepEqual(toolDone?.input, { file: 'a.ts' })
    assert.equal(out.find((e) => e.t === 'usage')?.usage.cacheReadTokens, 4)
    assert.equal(out.at(-1)?.stopReason, 'tool_use')
  })

  test('openai-chat handles out-of-order tool_calls, malformed JSON, Raon body, and stream_options 400 fallback', async () => {
    const raonReq = openAiChatAdapter.buildRequest({
      model: 'raon-1-mini',
      baseUrl: 'https://raon-api.krafton.ai/v1',
      apiKey: 'gw-fake-test',
      system: { staticPrefix: 'sys', dynamicSuffix: '', full: 'sys' },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      reasoningEffort: 'none',
    })
    assert.equal(raonReq.body.max_tokens, 8192)
    assert.equal(raonReq.body.max_completion_tokens, undefined)
    assert.equal(raonReq.body.reasoning_effort, undefined)
    assert.deepEqual(raonReq.body.stream_options, { include_usage: true })

    // Out-of-order sparse indices (index 2 before index 0) + malformed JSON
    const streamRes = new Response(
      sseStream([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":2,"id":"c2","function":{"name":"B","arguments":"{bad"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c0","function":{"name":"A","arguments":"{\\"x\\":1}"}}]}}]}\n\n',
        'data: {"choices":[{"finish_reason":"tool_calls"}]}\n\n',
        'data: [DONE]\n\n',
      ]),
    )
    const parsedEvents = []
    for await (const ev of openAiChatAdapter.parseStream(streamRes, new AbortController().signal)) parsedEvents.push(ev)
    const doneTools = parsedEvents.filter((e) => e.t === 'tool_call_done')
    assert.equal(doneTools.length, 2)
    assert.equal(doneTools[0].id, 'c2')
    assert.equal(doneTools[0].malformed, true)
    assert.equal(doneTools[1].id, 'c0')
    assert.deepEqual(doneTools[1].input, { x: 1 })

    // stream_options 400 retry fallback
    let calls = 0
    const seenBodies = []
    const fetchMock = async (_url, init) => {
      calls++
      seenBodies.push(JSON.parse(init.body))
      if (calls === 1) {
        return new Response('{"error":"Unrecognized field: stream_options"}', { status: 400 })
      }
      return new Response(sseStream(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']), {
        status: 200,
      })
    }
    const result = await completeProviderTurn(
      openAiChatAdapter,
      {
        model: 'raon-1-mini',
        baseUrl: 'https://raon-api.krafton.ai/v1',
        apiKey: 'gw-fake-test',
        system: { staticPrefix: 'sys', dynamicSuffix: '', full: 'sys' },
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      },
      new AbortController().signal,
      { fetchFn: fetchMock },
    )
    assert.equal(calls, 2)
    assert.ok('stream_options' in seenBodies[0])
    assert.ok(!('stream_options' in seenBodies[1]))
    assert.equal(result.text, 'ok')
  })

  test('anthropic builds cache_control at dynamic boundary and parses thinking + cache usage', async () => {
    const built = anthropicAdapter.buildRequest({
      model: 'claude-sonnet-4-6',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'ant-fake-test',
      system: { staticPrefix: 'STATIC', dynamicSuffix: 'DYNAMIC', full: 'STATIC\nDYNAMIC' },
      messages: [
        { role: 'assistant', content: [{ type: 'reasoning', provider: 'gemini', opaque: { thoughtSignature: 'g' } }] },
        { role: 'user', content: [{ type: 'text', text: 'go' }] },
      ],
      tools: [{ name: 'Read', description: 'read', inputSchema: { type: 'object' } }],
    })
    assert.deepEqual(built.body.system, [
      { type: 'text', text: 'STATIC', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'DYNAMIC' },
    ])
    assert.deepEqual(built.body.tools[0].cache_control, { type: 'ephemeral' })
    assert.equal(built.body.messages.length, 1)

    const res = new Response(
      sseStream([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5,"cache_read_input_tokens":50,"cache_creation_input_tokens":20,"output_tokens":0}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hmm"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig1"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"done"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]),
    )
    const events = []
    for await (const ev of anthropicAdapter.parseStream(res, new AbortController().signal)) events.push(ev)
    const rd = events.find((e) => e.t === 'reasoning_done')
    assert.equal(rd?.provider, 'anthropic')
    assert.deepEqual(rd?.opaque, { type: 'thinking', thinking: 'hmm', signature: 'sig1' })
    const u = events.find((e) => e.t === 'usage')?.usage
    assert.equal(u?.cacheReadTokens, 50)
    assert.equal(u?.cacheWriteTokens, 20)
    assert.equal(u?.outputTokens, 12)
  })

  test('gemini sanitizes JSON schemas and parses SSE candidates + finishReason', async () => {
    const built = geminiAdapter.buildRequest({
      model: 'gemini-2.5-pro',
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKey: 'gem-fake-test',
      system: { staticPrefix: 'sys', dynamicSuffix: '', full: 'sys' },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      tools: [
        {
          name: 'Edit',
          description: 'edit',
          inputSchema: {
            $schema: 'http://json-schema.org/draft-07/schema#',
            type: 'object',
            additionalProperties: false,
            properties: { path: { type: 'string', default: 'a.ts' } },
          },
        },
      ],
    })
    assert.ok(built.url.includes('streamGenerateContent?alt=sse'))
    const decl = built.body.tools[0].functionDeclarations[0]
    assert.equal('$schema' in decl.parameters, false)
    assert.equal('additionalProperties' in decl.parameters, false)
    assert.equal('default' in decl.parameters.properties.path, false)

    const res = new Response(
      sseStream([
        'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"plan"},{"text":"hello"},{"functionCall":{"name":"Edit","args":{"path":"x.ts"}}}]}}]}\n\n',
        'data: {"candidates":[{"finishReason":"STOP","content":{"parts":[]}}],"usageMetadata":{"promptTokenCount":9,"candidatesTokenCount":4}}\n\n',
      ]),
    )
    const events = []
    for await (const ev of geminiAdapter.parseStream(res, new AbortController().signal)) events.push(ev)
    assert.equal(events.find((e) => e.t === 'reasoning_delta')?.text, 'plan')
    assert.equal(events.find((e) => e.t === 'text_delta')?.text, 'hello')
    assert.equal(events.find((e) => e.t === 'tool_call_done')?.name, 'Edit')
    assert.equal(events.at(-1)?.stopReason, 'tool_use')
  })

  test('classifyHttpError & safeParseToolJson handle all error kinds', async () => {
    assert.equal(classifyHttpError('openai-responses', 401, 'bad key').kind, 'auth_error')
    const rl = classifyHttpError('openai-chat', 429, 'slow down', new Headers({ 'retry-after': '2' }))
    assert.equal(rl.kind, 'rate_limit')
    assert.equal(rl.retryAfterMs, 2000)
    assert.equal(classifyHttpError('anthropic', 400, 'prompt is too long').kind, 'prompt_too_long')
    assert.equal(classifyHttpError('openai-chat', 400, 'bad param').kind, 'invalid_request')
    assert.equal(classifyHttpError('anthropic', 529, 'overloaded').kind, 'overloaded')
    assert.equal(classifyHttpError('gemini', 503, 'service overloaded').kind, 'overloaded')

    assert.deepEqual(safeParseToolJson(''), { ok: true, input: {} })
    assert.equal(safeParseToolJson('[1,2]').ok, false)
    assert.equal(safeParseToolJson('{"a":').ok, false)

    await assert.rejects(
      async () => {
        for await (const _ of streamProviderTurn(
          openAiChatAdapter,
          {
            model: 'raon-1-mini',
            baseUrl: 'https://raon-api.krafton.ai/v1',
            system: { staticPrefix: '', dynamicSuffix: '', full: '' },
            messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
          },
          new AbortController().signal,
          { fetchFn: async () => new Response('unauthorized', { status: 401 }) },
        )) {
          // noop
        }
      },
      (e) => e instanceof ProviderError && e.kind === 'auth_error',
    )
  })
})
