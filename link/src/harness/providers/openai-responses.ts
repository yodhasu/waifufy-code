import {
  emptyUsage,
  parseSseEvents,
  ProviderError,
  safeParseToolJson,
  sanitizeMessagesForProvider,
  type BuiltRequest,
  type ProviderAdapter,
  type ProviderRequest,
  type ProviderUsage,
  type StopReason,
  type StreamEvent,
} from './types.ts'

const DEFAULT_OPENAI_BASE = 'https://api.openai.com/v1'
const CHATGPT_CODEX_URL = 'https://chatgpt.com/backend-api/codex/responses'

type PendingCall = {
  id: string
  name: string
  args: string
  started: boolean
  done: boolean
}

export class OpenAiResponsesAdapter implements ProviderAdapter {
  readonly kind = 'openai-responses' as const

  buildRequest(req: ProviderRequest): BuiltRequest {
    const cleanBase = (req.baseUrl || DEFAULT_OPENAI_BASE).trim().replace(/\/+$/, '')
    const useCodexBackend = !!req.oauthToken && !req.apiKey && cleanBase === DEFAULT_OPENAI_BASE
    const url = useCodexBackend ? CHATGPT_CODEX_URL : `${cleanBase}/responses`

    const token = req.apiKey || req.oauthToken?.accessToken || ''
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(useCodexBackend && req.oauthToken?.accountId ? { 'ChatGPT-Account-Id': req.oauthToken.accountId } : {}),
      ...req.extraHeaders,
    }

    const input: unknown[] = []
    for (const msg of sanitizeMessagesForProvider(req.messages, 'openai-responses')) {
      if (msg.role === 'user') {
        const parts: unknown[] = []
        const flushUserParts = () => {
          if (parts.length > 0) {
            input.push({ role: 'user', content: parts.splice(0, parts.length) })
          }
        }
        for (const b of msg.content) {
          if (b.type === 'text') {
            parts.push({ type: 'input_text', text: b.text })
          } else if (b.type === 'image') {
            parts.push({ type: 'input_image', image_url: `data:${b.mediaType};base64,${b.data}` })
          } else if (b.type === 'tool_result') {
            flushUserParts()
            input.push({ type: 'function_call_output', call_id: b.toolUseId, output: b.output })
          }
        }
        flushUserParts()
      } else {
        const textParts: unknown[] = []
        const flushTextParts = () => {
          if (textParts.length > 0) {
            input.push({ role: 'assistant', content: textParts.splice(0, textParts.length) })
          }
        }
        for (const b of msg.content) {
          if (b.type === 'reasoning') {
            flushTextParts()
            if (b.opaque && typeof b.opaque === 'object') {
              input.push(b.opaque)
            }
          } else if (b.type === 'text') {
            textParts.push({ type: 'output_text', text: b.text })
          } else if (b.type === 'tool_use') {
            flushTextParts()
            input.push({
              type: 'function_call',
              call_id: b.id,
              name: b.name,
              arguments: JSON.stringify(b.input),
            })
          }
        }
        flushTextParts()
      }
    }

    const tools: unknown[] = [
      ...(req.tools ?? []).map((t) => ({
        type: 'function',
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      })),
      ...(req.webSearch ? [{ type: 'web_search' }] : []),
    ]

    const effort = req.reasoningEffort?.trim()
    const body: Record<string, unknown> = {
      model: req.model,
      instructions: req.system.staticPrefix || req.system.full,
      input,
      stream: true,
      store: false,
      ...(req.promptCacheKey && !useCodexBackend ? { prompt_cache_key: req.promptCacheKey } : {}),
      ...(tools.length > 0 ? { tools } : {}),
      ...(req.maxOutputTokens && !useCodexBackend ? { max_output_tokens: req.maxOutputTokens } : {}),
      ...(effort && effort !== 'none' && effort !== 'auto' ? { reasoning: { effort } } : {}),
      ...(req.fastMode ? { service_tier: 'priority' } : {}),
    }

    return { url, method: 'POST', headers, body }
  }

  async *parseStream(res: Response, signal: AbortSignal): AsyncGenerator<StreamEvent> {
    if (!res.body) return
    const calls = new Map<number, PendingCall>()
    let sawToolCall = false
    let emittedDone = false
    let latestUsage: ProviderUsage = emptyUsage()

    for await (const sse of parseSseEvents(res.body, signal)) {
      if (sse.data === '[DONE]') break
      let ev: Record<string, unknown>
      try {
        ev = JSON.parse(sse.data) as Record<string, unknown>
      } catch {
        continue
      }
      const type = typeof ev.type === 'string' ? ev.type : sse.event ?? ''

      if (type === 'response.output_text.delta') {
        const delta = typeof ev.delta === 'string' ? ev.delta : ''
        if (delta) yield { t: 'text_delta', text: delta }
      } else if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
        const delta = typeof ev.delta === 'string' ? ev.delta : ''
        if (delta) yield { t: 'reasoning_delta', text: delta }
      } else if (type === 'response.output_item.added') {
        const idx = typeof ev.output_index === 'number' ? ev.output_index : calls.size
        const item = ev.item as Record<string, unknown> | undefined
        if (item?.type === 'function_call') {
          const id = typeof item.call_id === 'string' ? item.call_id : typeof item.id === 'string' ? item.id : `call_${idx}`
          const name = typeof item.name === 'string' ? item.name : ''
          const initialArgs = typeof item.arguments === 'string' ? item.arguments : ''
          calls.set(idx, { id, name, args: initialArgs, started: true, done: false })
          sawToolCall = true
          yield { t: 'tool_call_start', index: idx, id, name }
          if (initialArgs) yield { t: 'tool_call_delta', index: idx, argsDelta: initialArgs }
        } else if (item?.type === 'web_search_call') {
          const id = typeof item.id === 'string' ? item.id : `ws_${idx}`
          const action = item.action as Record<string, unknown> | undefined
          const query = typeof action?.query === 'string' ? action.query : undefined
          yield { t: 'web_search', id, ...(query ? { query } : {}), status: 'searching' }
        }
      } else if (type === 'response.function_call_arguments.delta') {
        const idx = typeof ev.output_index === 'number' ? ev.output_index : 0
        const delta = typeof ev.delta === 'string' ? ev.delta : ''
        const pending = calls.get(idx)
        if (pending && delta) {
          pending.args += delta
          yield { t: 'tool_call_delta', index: idx, argsDelta: delta }
        }
      } else if (type === 'response.function_call_arguments.done') {
        const idx = typeof ev.output_index === 'number' ? ev.output_index : 0
        const pending = calls.get(idx)
        const rawArgs = typeof ev.arguments === 'string' ? ev.arguments : pending?.args ?? ''
        if (pending && !pending.done) {
          pending.args = rawArgs
          pending.done = true
          const parsed = safeParseToolJson(rawArgs)
          yield {
            t: 'tool_call_done',
            index: idx,
            id: pending.id,
            name: pending.name,
            input: parsed.ok ? parsed.input : {},
            rawArgs,
            ...(parsed.ok ? {} : { malformed: true, parseError: parsed.error }),
          }
        }
      } else if (type === 'response.output_item.done') {
        const idx = typeof ev.output_index === 'number' ? ev.output_index : 0
        const item = ev.item as Record<string, unknown> | undefined
        if (item?.type === 'function_call') {
          const pending = calls.get(idx) ?? {
            id: typeof item.call_id === 'string' ? item.call_id : typeof item.id === 'string' ? item.id : `call_${idx}`,
            name: typeof item.name === 'string' ? item.name : '',
            args: typeof item.arguments === 'string' ? item.arguments : '',
            started: false,
            done: false,
          }
          if (!pending.started) {
            pending.started = true
            sawToolCall = true
            yield { t: 'tool_call_start', index: idx, id: pending.id, name: pending.name }
          }
          if (!pending.done) {
            pending.done = true
            const rawArgs = typeof item.arguments === 'string' ? item.arguments : pending.args
            const parsed = safeParseToolJson(rawArgs)
            yield {
              t: 'tool_call_done',
              index: idx,
              id: pending.id,
              name: pending.name,
              input: parsed.ok ? parsed.input : {},
              rawArgs,
              ...(parsed.ok ? {} : { malformed: true, parseError: parsed.error }),
            }
          }
        } else if (item?.type === 'web_search_call') {
          const id = typeof item.id === 'string' ? item.id : `ws_${idx}`
          const action = item.action as Record<string, unknown> | undefined
          const query = typeof action?.query === 'string' ? action.query : undefined
          yield { t: 'web_search', id, ...(query ? { query } : {}), status: 'completed' }
        } else if (item?.type === 'reasoning') {
          const summary = Array.isArray(item.summary)
            ? (item.summary as { text?: string }[]).map((s) => s.text ?? '').filter(Boolean).join('\n')
            : undefined
          yield {
            t: 'reasoning_done',
            provider: 'openai-responses',
            ...(summary ? { text: summary } : {}),
            opaque: item,
          }
        }
      } else if (type === 'response.completed' || type === 'response.incomplete') {
        const resp = (ev.response as Record<string, unknown> | undefined) ?? ev
        const u = resp.usage as Record<string, unknown> | undefined
        if (u) {
          const details = u.input_tokens_details as Record<string, unknown> | undefined
          const rawInput = typeof u.input_tokens === 'number' ? u.input_tokens : 0
          const cacheRead = typeof details?.cached_tokens === 'number' ? details.cached_tokens : 0
          latestUsage = {
            inputTokens: Math.max(0, rawInput - cacheRead),
            outputTokens: typeof u.output_tokens === 'number' ? u.output_tokens : 0,
            cacheReadTokens: cacheRead,
            cacheWriteTokens: 0,
          }
          yield { t: 'usage', usage: latestUsage }
        }
        const inc = resp.incomplete_details as Record<string, unknown> | undefined
        const stopReason: StopReason =
          type === 'response.incomplete' && inc?.reason === 'max_output_tokens'
            ? 'max_tokens'
            : sawToolCall
              ? 'tool_use'
              : 'end_turn'
        emittedDone = true
        yield { t: 'done', stopReason }
      } else if (type === 'response.failed' || type === 'error') {
        const resp = (ev.response as Record<string, unknown> | undefined) ?? ev
        const errObj = (resp.error as Record<string, unknown> | undefined) ?? ev
        const msg = typeof errObj?.message === 'string' ? errObj.message : 'OpenAI Responses stream error'
        const code = typeof errObj?.code === 'string' ? errObj.code : ''
        const kind = /context_length|too_many_tokens/i.test(code + ' ' + msg)
          ? 'prompt_too_long'
          : /rate_limit/i.test(code + ' ' + msg)
            ? 'rate_limit'
            : /auth|invalid_api_key/i.test(code)
              ? 'auth_error'
              : 'server_error'
        throw new ProviderError(msg, {
          kind,
          provider: 'openai-responses',
          retryable: kind === 'rate_limit' || kind === 'server_error',
        })
      }
    }

    if (!emittedDone) {
      yield { t: 'done', stopReason: sawToolCall ? 'tool_use' : 'end_turn' }
    }
  }
}

export const openAiResponsesAdapter = new OpenAiResponsesAdapter()
