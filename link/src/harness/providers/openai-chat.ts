import { getModelProfile } from './catalog.ts'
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
const STREAM_OPTIONS_HOSTS = /(api\.openai\.com|raon-api\.krafton\.ai|openrouter\.ai|api\.deepseek\.com|api\.groq\.com)/i

type PendingChatCall = {
  order: number
  id: string
  name: string
  args: string
}

export class OpenAiChatAdapter implements ProviderAdapter {
  readonly kind = 'openai-chat' as const

  buildRequest(req: ProviderRequest): BuiltRequest {
    const cleanBase = (req.baseUrl || DEFAULT_OPENAI_BASE).trim().replace(/\/+$/, '')
    const url = `${cleanBase}/chat/completions`

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(req.apiKey ? { Authorization: `Bearer ${req.apiKey}` } : {}),
      ...req.extraHeaders,
    }

    const messages: unknown[] = []
    if (req.system.full.trim()) {
      messages.push({ role: 'system', content: req.system.full })
    }

    for (const msg of sanitizeMessagesForProvider(req.messages, 'openai-chat')) {
      if (msg.role === 'user') {
        const toolResults = msg.content.filter((b) => b.type === 'tool_result')
        for (const b of toolResults) {
          if (b.type === 'tool_result') {
            messages.push({ role: 'tool', tool_call_id: b.toolUseId, content: b.output })
          }
        }
        const others = msg.content.filter((b) => b.type === 'text' || b.type === 'image')
        if (others.length === 1 && others[0]!.type === 'text') {
          messages.push({ role: 'user', content: others[0]!.text })
        } else if (others.length > 0) {
          messages.push({
            role: 'user',
            content: others.map((b) =>
              b.type === 'image'
                ? { type: 'image_url', image_url: { url: `data:${b.mediaType};base64,${b.data}` } }
                : { type: 'text', text: b.type === 'text' ? b.text : '' },
            ),
          })
        }
      } else {
        const texts: string[] = []
        const toolCalls: unknown[] = []
        for (const b of msg.content) {
          if (b.type === 'text' && b.text) texts.push(b.text)
          else if (b.type === 'tool_use') {
            toolCalls.push({
              id: b.id,
              type: 'function',
              function: { name: b.name, arguments: JSON.stringify(b.input) },
            })
          }
        }
        const joined = texts.join('')
        messages.push({
          role: 'assistant',
          content: joined || null,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        })
      }
    }

    const tools = req.tools?.length
      ? req.tools.map((t) => ({
          type: 'function',
          function: { name: t.name, description: t.description, parameters: t.inputSchema },
        }))
      : undefined

    const usesMaxCompletionTokens =
      /api\.openai\.com/i.test(cleanBase) || /^(o[134]|gpt-5|gpt-6)/i.test(req.model.trim())
    const maxTokens = req.maxOutputTokens ?? getModelProfile(req.model, 'openai-chat').defaultMaxOutputTokens
    const effort = req.reasoningEffort?.trim()
    const profile = getModelProfile(req.model, 'openai-chat')
    const includeStreamOptions =
      headers['x-waifufy-no-stream-options'] !== '1' &&
      (STREAM_OPTIONS_HOSTS.test(cleanBase) || headers['x-waifufy-stream-options'] === '1')
    delete headers['x-waifufy-no-stream-options']
    delete headers['x-waifufy-stream-options']

    const body: Record<string, unknown> = {
      model: req.model,
      messages,
      stream: true,
      ...(includeStreamOptions ? { stream_options: { include_usage: true } } : {}),
      ...(usesMaxCompletionTokens ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }),
      ...(effort && effort !== 'none' && effort !== 'auto' && profile.supportsEffort ? { reasoning_effort: effort } : {}),
      ...(tools ? { tools } : {}),
    }

    return { url, method: 'POST', headers, body }
  }

  async *parseStream(res: Response, signal: AbortSignal): AsyncGenerator<StreamEvent> {
    if (!res.body) return
    const callMap = new Map<number, PendingChatCall>()
    let orderSeq = 0
    let flushedCalls = false
    let finishReason: string | null = null
    let reasoningBuf = ''

    const flushToolCalls = function* (): Generator<StreamEvent> {
      if (flushedCalls || callMap.size === 0) return
      flushedCalls = true
      const ordered = [...callMap.entries()].sort(([aIdx, a], [bIdx, b]) => a.order - b.order || aIdx - bIdx)
      for (const [idx, call] of ordered) {
        const parsed = safeParseToolJson(call.args)
        yield {
          t: 'tool_call_done',
          index: idx,
          id: call.id,
          name: call.name,
          input: parsed.ok ? parsed.input : {},
          rawArgs: call.args,
          ...(parsed.ok ? {} : { malformed: true, parseError: parsed.error }),
        }
      }
    }

    for await (const sse of parseSseEvents(res.body, signal)) {
      if (sse.data === '[DONE]') break
      let chunk: {
        error?: { message?: string; code?: string; type?: string }
        usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } }
        choices?: {
          finish_reason?: string | null
          delta?: {
            content?: string | null
            reasoning_content?: string | null
            reasoning?: string | null
            tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[]
          }
        }[]
      }
      try {
        chunk = JSON.parse(sse.data) as typeof chunk
      } catch {
        continue
      }

      if (chunk.error) {
        const msg = chunk.error.message || 'OpenAI Chat stream error'
        throw new ProviderError(msg, { kind: 'server_error', provider: 'openai-chat', retryable: true })
      }

      if (chunk.usage) {
        const rawInput = chunk.usage.prompt_tokens ?? 0
        const cacheRead = chunk.usage.prompt_tokens_details?.cached_tokens ?? 0
        const usage: ProviderUsage = {
          inputTokens: Math.max(0, rawInput - cacheRead),
          outputTokens: chunk.usage.completion_tokens ?? 0,
          cacheReadTokens: cacheRead,
          cacheWriteTokens: 0,
        }
        yield { t: 'usage', usage }
      }

      const choice = chunk.choices?.[0]
      if (!choice) continue
      const delta = choice.delta
      if (delta) {
        const reasoningDelta = delta.reasoning_content ?? delta.reasoning
        if (typeof reasoningDelta === 'string' && reasoningDelta) {
          reasoningBuf += reasoningDelta
          yield { t: 'reasoning_delta', text: reasoningDelta }
        }
        if (typeof delta.content === 'string' && delta.content) {
          yield { t: 'text_delta', text: delta.content }
        }
        for (const tc of delta.tool_calls ?? []) {
          const idx = typeof tc.index === 'number' ? tc.index : callMap.size
          let entry = callMap.get(idx)
          const isNew = !entry
          if (!entry) {
            entry = { order: orderSeq++, id: tc.id || `call_${idx}`, name: '', args: '' }
            callMap.set(idx, entry)
          }
          if (tc.id) entry.id = tc.id
          if (tc.function?.name) entry.name += tc.function.name
          if (isNew) {
            yield { t: 'tool_call_start', index: idx, id: entry.id, name: entry.name }
          }
          if (tc.function?.arguments) {
            entry.args += tc.function.arguments
            yield { t: 'tool_call_delta', index: idx, argsDelta: tc.function.arguments }
          }
        }
      }

      if (choice.finish_reason) {
        finishReason = choice.finish_reason
        yield* flushToolCalls()
      }
    }

    if (reasoningBuf) {
      yield { t: 'reasoning_done', provider: 'openai-chat', text: reasoningBuf }
    }
    yield* flushToolCalls()

    const stopReason: StopReason =
      finishReason === 'tool_calls' || (callMap.size > 0 && finishReason !== 'length')
        ? 'tool_use'
        : finishReason === 'length'
          ? 'max_tokens'
          : finishReason === 'content_filter'
            ? 'safety'
            : 'end_turn'
    yield { t: 'done', stopReason }
  }
}

export const openAiChatAdapter = new OpenAiChatAdapter()
