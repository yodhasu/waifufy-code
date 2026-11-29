// Zero-dependency node:http fake multi-provider LLM + PKCE OAuth loopback server for E2E tests.
// Supports OpenAI Responses (/v1/responses), OpenAI Chat Completions (/v1/chat/completions),
// Anthropic Messages (/v1/messages), Gemini (/v1beta/models/:model:*), and PKCE OAuth (/oauth/*).

import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'

export const FAKE_KEYS = {
  work: 'sk-e2e-fake-work-0000',
  casual: 'gw_e2e_fake_casual_0000',
  anthropic: 'sk-ant-e2e-fake-0000',
  gemini: 'AIza-e2e-fake-0000',
}

const DEFAULT_USAGE = {
  input_tokens: 120,
  output_tokens: 32,
  total_tokens: 152,
  input_tokens_details: { cached_tokens: 64 },
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function parseBody(raw, contentType = '') {
  if (!raw) return undefined
  if (contentType.includes('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(raw).entries())
  }
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

function splitChunks(str, size = 16) {
  if (!str) return []
  const out = []
  for (let i = 0; i < str.length; i += size) out.push(str.slice(i, i + size))
  return out
}

function sseWrite(res, event, data) {
  if (event) res.write(`event: ${event}\n`)
  res.write(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`)
}

function jsonWrite(res, status, obj) {
  const payload = JSON.stringify(obj)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
  })
  res.end(payload)
}

function matchRule(matcher, req) {
  if (typeof matcher === 'function') return Boolean(matcher(req))
  if (!matcher || typeof matcher !== 'object') return false
  if (matcher.method && req.method.toUpperCase() !== String(matcher.method).toUpperCase()) return false
  if (matcher.path) {
    if (matcher.path instanceof RegExp ? !matcher.path.test(req.path) : req.path !== matcher.path) return false
  }
  if (matcher.model) {
    const model = String(req.body?.model ?? '')
    if (matcher.model instanceof RegExp ? !matcher.model.test(model) : model !== matcher.model) return false
  }
  if (matcher.bodyIncludes) {
    const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? '')
    if (matcher.bodyIncludes instanceof RegExp ? !matcher.bodyIncludes.test(raw) : !raw.includes(String(matcher.bodyIncludes))) return false
  }
  return true
}

function fakeJwt(payload) {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${h}.${p}.e2e-fake-sig`
}

function normalizeArgs(args) {
  if (typeof args === 'string') return args
  return JSON.stringify(args ?? {})
}

function parseArgsObject(args) {
  if (args && typeof args === 'object' && !Array.isArray(args)) return args
  if (typeof args === 'string') {
    try {
      return JSON.parse(args)
    } catch {
      return {}
    }
  }
  return {}
}

function makeUsage(specUsage) {
  return {
    ...DEFAULT_USAGE,
    ...specUsage,
    input_tokens_details: {
      ...DEFAULT_USAGE.input_tokens_details,
      ...(specUsage?.input_tokens_details ?? {}),
    },
  }
}

async function handleResponses(req, res, spec) {
  const model = req.body?.model ?? 'gpt-6-luna'
  const stream = req.body?.stream === true
  const respId = `resp_${randomBytes(6).toString('hex')}`
  const usage = makeUsage(spec.usage)
  const incompleteDetails = spec.incompleteReason ? { reason: spec.incompleteReason } : spec.status === 'incomplete' ? { reason: 'max_output_tokens' } : null
  const status = spec.status ?? (incompleteDetails ? 'incomplete' : 'completed')

  const output = []
  if (spec.reasoning) {
    output.push({
      id: spec.reasoning.id ?? `rs_${randomBytes(4).toString('hex')}`,
      type: 'reasoning',
      summary: Array.isArray(spec.reasoning.summary)
        ? spec.reasoning.summary
        : [{ type: 'summary_text', text: String(spec.reasoning.text ?? spec.reasoning.summary ?? 'Thinking') }],
      encrypted_content: spec.reasoning.encrypted_content ?? 'enc_e2e_opaque_reasoning_payload',
    })
  }
  if (spec.webSearch) {
    const ws = typeof spec.webSearch === 'object' ? spec.webSearch : {}
    output.push({
      id: ws.id ?? `ws_${randomBytes(4).toString('hex')}`,
      type: 'web_search_call',
      status: 'completed',
      action: ws.action ?? { type: 'search', query: ws.query ?? 'e2e search query' },
    })
  }
  if (spec.text !== undefined && spec.text !== null) {
    output.push({
      id: `msg_${randomBytes(4).toString('hex')}`,
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: String(spec.text), annotations: [] }],
    })
  }
  for (const tc of spec.toolCalls ?? []) {
    const callId = tc.call_id ?? tc.id ?? `call_${randomBytes(4).toString('hex')}`
    output.push({
      id: tc.itemId ?? `fc_${randomBytes(4).toString('hex')}`,
      type: 'function_call',
      call_id: callId,
      name: tc.name,
      arguments: normalizeArgs(tc.arguments),
      status: 'completed',
    })
  }

  if (!stream) {
    return jsonWrite(res, 200, {
      id: respId,
      object: 'response',
      created_at: Math.floor(Date.now() / 1000),
      status,
      incomplete_details: incompleteDetails,
      model,
      output,
      output_text: spec.text ?? '',
      usage,
    })
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  })

  sseWrite(res, 'response.created', {
    type: 'response.created',
    response: { id: respId, object: 'response', status: 'in_progress', model, output: [] },
  })
  sseWrite(res, 'response.in_progress', {
    type: 'response.in_progress',
    response: { id: respId, object: 'response', status: 'in_progress', model },
  })

  let outputIndex = 0
  for (const item of output) {
    if (item.type === 'reasoning') {
      sseWrite(res, 'response.output_item.added', { type: 'response.output_item.added', output_index: outputIndex, item: { ...item, status: 'in_progress' } })
      sseWrite(res, 'response.output_item.done', { type: 'response.output_item.done', output_index: outputIndex, item })
    } else if (item.type === 'web_search_call') {
      sseWrite(res, 'response.output_item.added', { type: 'response.output_item.added', output_index: outputIndex, item: { id: item.id, type: 'web_search_call', status: 'in_progress' } })
      sseWrite(res, 'response.web_search_call.in_progress', { type: 'response.web_search_call.in_progress', output_index: outputIndex, item_id: item.id })
      sseWrite(res, 'response.web_search_call.searching', { type: 'response.web_search_call.searching', output_index: outputIndex, item_id: item.id })
      sseWrite(res, 'response.web_search_call.completed', { type: 'response.web_search_call.completed', output_index: outputIndex, item_id: item.id })
      sseWrite(res, 'response.output_item.done', { type: 'response.output_item.done', output_index: outputIndex, item })
    } else if (item.type === 'message') {
      const fullText = item.content[0].text
      sseWrite(res, 'response.output_item.added', {
        type: 'response.output_item.added',
        output_index: outputIndex,
        item: { id: item.id, type: 'message', role: 'assistant', status: 'in_progress', content: [] },
      })
      sseWrite(res, 'response.content_part.added', {
        type: 'response.content_part.added',
        item_id: item.id,
        output_index: outputIndex,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      })
      for (const delta of splitChunks(fullText, spec.chunkSize ?? 18)) {
        sseWrite(res, 'response.output_text.delta', {
          type: 'response.output_text.delta',
          item_id: item.id,
          output_index: outputIndex,
          content_index: 0,
          delta,
        })
      }
      sseWrite(res, 'response.output_text.done', {
        type: 'response.output_text.done',
        item_id: item.id,
        output_index: outputIndex,
        content_index: 0,
        text: fullText,
      })
      sseWrite(res, 'response.content_part.done', {
        type: 'response.content_part.done',
        item_id: item.id,
        output_index: outputIndex,
        content_index: 0,
        part: item.content[0],
      })
      sseWrite(res, 'response.output_item.done', { type: 'response.output_item.done', output_index: outputIndex, item })
    } else if (item.type === 'function_call') {
      sseWrite(res, 'response.output_item.added', {
        type: 'response.output_item.added',
        output_index: outputIndex,
        item: { id: item.id, type: 'function_call', call_id: item.call_id, name: item.name, arguments: '', status: 'in_progress' },
      })
      for (const delta of splitChunks(item.arguments, spec.chunkSize ?? 24)) {
        sseWrite(res, 'response.function_call_arguments.delta', {
          type: 'response.function_call_arguments.delta',
          item_id: item.id,
          output_index: outputIndex,
          delta,
        })
      }
      sseWrite(res, 'response.function_call_arguments.done', {
        type: 'response.function_call_arguments.done',
        item_id: item.id,
        output_index: outputIndex,
        arguments: item.arguments,
      })
      sseWrite(res, 'response.output_item.done', { type: 'response.output_item.done', output_index: outputIndex, item })
    }
    outputIndex++
  }

  const endType = status === 'incomplete' ? 'response.incomplete' : 'response.completed'
  sseWrite(res, endType, {
    type: endType,
    response: {
      id: respId,
      object: 'response',
      status,
      incomplete_details: incompleteDetails,
      model,
      output,
      usage,
    },
  })
  res.end()
}

async function handleChatCompletions(req, res, spec) {
  const model = req.body?.model ?? 'raon-1-mini'
  const stream = req.body?.stream === true
  const id = `chatcmpl_${randomBytes(6).toString('hex')}`
  const created = Math.floor(Date.now() / 1000)
  const toolCalls = (spec.toolCalls ?? []).map((tc, index) => ({
    index,
    id: tc.id ?? `call_${randomBytes(4).toString('hex')}`,
    type: 'function',
    function: { name: tc.name, arguments: normalizeArgs(tc.arguments) },
  }))
  const finishReason = spec.finishReason ?? (toolCalls.length ? 'tool_calls' : 'stop')
  const u = makeUsage(spec.usage)
  const usage = {
    prompt_tokens: u.input_tokens,
    completion_tokens: u.output_tokens,
    total_tokens: u.total_tokens,
    prompt_tokens_details: { cached_tokens: u.input_tokens_details?.cached_tokens ?? 0 },
  }

  if (!stream) {
    return jsonWrite(res, 200, {
      id,
      object: 'chat.completion',
      created,
      model,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: spec.text ?? null,
            ...(toolCalls.length ? { tool_calls: toolCalls.map(({ index: _i, ...rest }) => rest) } : {}),
            ...(spec.reasoning ? { reasoning_content: String(spec.reasoning.text ?? spec.reasoning) } : {}),
          },
          finish_reason: finishReason,
        },
      ],
      usage,
    })
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  })

  sseWrite(res, null, {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta: { role: 'assistant', ...(spec.reasoning ? { reasoning_content: String(spec.reasoning.text ?? spec.reasoning) } : {}) }, finish_reason: null }],
  })

  if (spec.text) {
    for (const content of splitChunks(String(spec.text), spec.chunkSize ?? 18)) {
      sseWrite(res, null, {
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: { content }, finish_reason: null }],
      })
    }
  }

  for (const tc of toolCalls) {
    const chunks = splitChunks(tc.function.arguments, spec.chunkSize ?? 24)
    sseWrite(res, null, {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: tc.index, id: tc.id, type: 'function', function: { name: tc.function.name, arguments: chunks[0] ?? '' } }],
          },
          finish_reason: null,
        },
      ],
    })
    for (const part of chunks.slice(1)) {
      sseWrite(res, null, {
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: tc.index, function: { arguments: part } }] },
            finish_reason: null,
          },
        ],
      })
    }
  }

  sseWrite(res, null, {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
    usage,
  })
  res.write('data: [DONE]\n\n')
  res.end()
}

async function handleAnthropic(req, res, spec) {
  const model = req.body?.model ?? 'claude-sonnet-4-6'
  const stream = req.body?.stream === true
  const msgId = `msg_${randomBytes(6).toString('hex')}`
  const u = makeUsage(spec.usage)
  const stopReason = spec.finishReason ?? (spec.toolCalls?.length ? 'tool_use' : 'end_turn')
  const content = []
  if (spec.reasoning) {
    content.push({ type: 'thinking', thinking: String(spec.reasoning.text ?? spec.reasoning), signature: spec.reasoning.signature ?? 'sig_e2e_fake' })
  }
  if (spec.text !== undefined && spec.text !== null) {
    content.push({ type: 'text', text: String(spec.text) })
  }
  for (const tc of spec.toolCalls ?? []) {
    content.push({
      type: 'tool_use',
      id: tc.id ?? `toolu_${randomBytes(4).toString('hex')}`,
      name: tc.name,
      input: parseArgsObject(tc.arguments),
    })
  }

  if (!stream) {
    return jsonWrite(res, 200, {
      id: msgId,
      type: 'message',
      role: 'assistant',
      model,
      content,
      stop_reason: stopReason,
      stop_sequence: null,
      usage: {
        input_tokens: u.input_tokens,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: u.input_tokens_details?.cached_tokens ?? 0,
        output_tokens: u.output_tokens,
      },
    })
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  })

  sseWrite(res, 'message_start', {
    type: 'message_start',
    message: {
      id: msgId,
      type: 'message',
      role: 'assistant',
      content: [],
      model,
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: u.input_tokens,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: u.input_tokens_details?.cached_tokens ?? 0,
        output_tokens: 1,
      },
    },
  })

  let index = 0
  for (const block of content) {
    if (block.type === 'thinking') {
      sseWrite(res, 'content_block_start', { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } })
      sseWrite(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: block.thinking } })
      sseWrite(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: block.signature } })
      sseWrite(res, 'content_block_stop', { type: 'content_block_stop', index })
    } else if (block.type === 'text') {
      sseWrite(res, 'content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
      for (const text of splitChunks(block.text, spec.chunkSize ?? 18)) {
        sseWrite(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text } })
      }
      sseWrite(res, 'content_block_stop', { type: 'content_block_stop', index })
    } else if (block.type === 'tool_use') {
      sseWrite(res, 'content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } })
      const jsonStr = JSON.stringify(block.input)
      for (const partial_json of splitChunks(jsonStr, spec.chunkSize ?? 24)) {
        sseWrite(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json } })
      }
      sseWrite(res, 'content_block_stop', { type: 'content_block_stop', index })
    }
    index++
  }

  sseWrite(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: u.output_tokens },
  })
  sseWrite(res, 'message_stop', { type: 'message_stop' })
  res.end()
}

async function handleGemini(req, res, spec, action) {
  const u = makeUsage(spec.usage)
  const parts = []
  if (spec.text) parts.push({ text: String(spec.text) })
  for (const tc of spec.toolCalls ?? []) {
    parts.push({ functionCall: { name: tc.name, args: parseArgsObject(tc.arguments) } })
  }
  const payload = {
    candidates: [
      {
        content: { role: 'model', parts },
        finishReason: spec.finishReason ?? 'STOP',
        index: 0,
      },
    ],
    usageMetadata: {
      promptTokenCount: u.input_tokens,
      candidatesTokenCount: u.output_tokens,
      totalTokenCount: u.total_tokens,
      cachedContentTokenCount: u.input_tokens_details?.cached_tokens ?? 0,
    },
  }

  const sse = action === 'streamGenerateContent' && (req.query.alt === 'sse' || req.headers.accept?.includes('text/event-stream'))
  if (sse) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    })
    if (spec.text && !(spec.toolCalls?.length)) {
      for (const chunk of splitChunks(String(spec.text), spec.chunkSize ?? 18)) {
        sseWrite(res, null, { candidates: [{ content: { role: 'model', parts: [{ text: chunk }] }, index: 0 }] })
      }
      sseWrite(res, null, {
        candidates: [{ content: { role: 'model', parts: [] }, finishReason: spec.finishReason ?? 'STOP', index: 0 }],
        usageMetadata: payload.usageMetadata,
      })
    } else {
      sseWrite(res, null, payload)
    }
    res.end()
    return
  }

  if (action === 'streamGenerateContent') return jsonWrite(res, 200, [payload])
  return jsonWrite(res, 200, payload)
}

export async function startFakeLlm({ defaultReply = 'Fake LLM reply.' } = {}) {
  const requests = []
  const queue = []
  const rules = []
  const oauthCodes = new Map()

  const pickSpec = async (req) => {
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i]
      if (matchRule(rule.matcher, req)) {
        if (rule.once) rules.splice(i, 1)
        const s = typeof rule.spec === 'function' ? await rule.spec(req) : rule.spec
        return s ?? { text: defaultReply }
      }
    }
    if (queue.length) {
      const next = queue.shift()
      const s = typeof next === 'function' ? await next(req) : next
      return s ?? { text: defaultReply }
    }
    return { text: defaultReply }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    const query = Object.fromEntries(url.searchParams.entries())

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': '*',
      })
      return void res.end()
    }

    const rawBody = await readBody(req)
    const body = parseBody(rawBody, req.headers['content-type'] ?? '')
    const captured = {
      method: req.method ?? 'GET',
      path,
      query,
      headers: { ...req.headers },
      body,
      at: Date.now(),
    }
    requests.push(captured)

    if (req.method === 'GET' && path === '/health') return jsonWrite(res, 200, { ok: true })
    if (req.method === 'GET' && (path === '/v1/models' || path === '/models')) {
      return jsonWrite(res, 200, {
        object: 'list',
        data: [
          { id: 'gpt-6-luna', object: 'model' },
          { id: 'raon-1-mini', object: 'model' },
          { id: 'claude-sonnet-4-6', object: 'model' },
          { id: 'gemini-2.5-flash', object: 'model' },
        ],
      })
    }

    if (req.method === 'GET' && (path === '/oauth/authorize' || path === '/oauth2/authorize')) {
      const spec = await pickSpec(captured)
      const redirectUri = query.redirect_uri
      const state = query.state ?? ''
      if (spec.error) return jsonWrite(res, spec.error.status ?? 400, spec.error.body ?? { error: 'oauth_error' })
      if (spec.oauthError) {
        if (redirectUri) {
          const dest = new URL(redirectUri)
          dest.searchParams.set('error', spec.oauthError)
          if (state) dest.searchParams.set('state', state)
          res.writeHead(302, { Location: dest.toString() })
          return void res.end()
        }
        return jsonWrite(res, 400, { error: spec.oauthError, state })
      }
      const code = `e2e_code_${randomBytes(6).toString('hex')}`
      oauthCodes.set(code, {
        codeChallenge: query.code_challenge,
        codeChallengeMethod: query.code_challenge_method ?? 'S256',
        redirectUri,
        state,
      })
      if (redirectUri) {
        const dest = new URL(redirectUri)
        dest.searchParams.set('code', code)
        if (state) dest.searchParams.set('state', state)
        res.writeHead(302, { Location: dest.toString() })
        return void res.end()
      }
      return jsonWrite(res, 200, { code, state })
    }

    if (req.method === 'POST' && (path === '/oauth/token' || path === '/oauth2/token')) {
      const spec = await pickSpec(captured)
      if (spec.error) return jsonWrite(res, spec.error.status ?? 400, spec.error.body ?? { error: 'invalid_grant' })
      const params = body && typeof body === 'object' ? body : {}
      const grant = params.grant_type
      if (grant === 'authorization_code') {
        const saved = oauthCodes.get(params.code)
        if (!saved) return jsonWrite(res, 400, { error: 'invalid_grant', error_description: 'unknown code' })
        oauthCodes.delete(params.code)
        if (saved.codeChallenge) {
          const verifier = String(params.code_verifier ?? '')
          const computed =
            saved.codeChallengeMethod === 'plain'
              ? verifier
              : createHash('sha256').update(verifier).digest('base64url')
          if (computed !== saved.codeChallenge) {
            return jsonWrite(res, 400, { error: 'invalid_grant', error_description: 'PKCE verifier mismatch' })
          }
        }
      }
      const idToken = fakeJwt({
        email: 'e2e-chatgpt@waifufy.test',
        sub: 'user_e2e_0000',
        'https://api.openai.com/auth': { chatgpt_account_id: 'acct_e2e_0000', chatgpt_plan_type: 'plus' },
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
      return jsonWrite(res, 200, {
        access_token: 'e2e-oauth-access-token',
        refresh_token: 'e2e-oauth-refresh-token',
        id_token: idToken,
        token_type: 'Bearer',
        expires_in: 3600,
      })
    }

    const spec = await pickSpec(captured)
    if (spec.delayMs) await sleep(spec.delayMs)
    if (spec.error) {
      return jsonWrite(res, spec.error.status ?? 500, spec.error.body ?? { error: { message: 'Fake LLM error' } })
    }
    if (spec.rawSse !== undefined) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      })
      const chunks = Array.isArray(spec.rawSse) ? spec.rawSse : [spec.rawSse]
      for (const c of chunks) res.write(String(c))
      return void res.end()
    }

    if (req.method === 'POST' && (path === '/v1/responses' || path === '/responses')) {
      return await handleResponses(captured, res, spec)
    }
    if (req.method === 'POST' && (path === '/v1/chat/completions' || path === '/chat/completions')) {
      return await handleChatCompletions(captured, res, spec)
    }
    if (req.method === 'POST' && (path === '/v1/messages' || path === '/messages')) {
      return await handleAnthropic(captured, res, spec)
    }
    const gem = /^\/(?:v1beta\/)?models\/([^/:]+):(streamGenerateContent|generateContent)$/.exec(path)
    if (req.method === 'POST' && gem) {
      return await handleGemini(captured, res, spec, gem[2])
    }

    return jsonWrite(res, 404, { error: { message: `Fake LLM unhandled route: ${req.method} ${path}` } })
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  return {
    port,
    baseUrl,
    openaiV1: `${baseUrl}/v1`,
    anthropicV1: baseUrl,
    geminiV1: `${baseUrl}/v1beta`,
    oauthBase: `${baseUrl}/oauth`,
    key: FAKE_KEYS.work,
    requests,
    reset() {
      requests.length = 0
      queue.length = 0
      rules.length = 0
      oauthCodes.clear()
    },
    enqueue(...specs) {
      queue.push(...specs)
    },
    when(matcher, spec, { once = false } = {}) {
      rules.push({ matcher, spec, once })
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()))
    },
  }
}
