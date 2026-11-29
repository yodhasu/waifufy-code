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

const DEFAULT_ANTHROPIC_BASE = 'https://api.anthropic.com'
const ANTHROPIC_VERSION = '2023-06-01'

type AnthropicBlockState =
  | { kind: 'text'; text: string }
  | { kind: 'tool_use'; id: string; name: string; args: string }
  | { kind: 'thinking'; text: string; signature: string }
  | { kind: 'redacted_thinking'; data: string }

export class AnthropicAdapter implements ProviderAdapter {
  readonly kind = 'anthropic' as const

  buildRequest(req: ProviderRequest): BuiltRequest {
    const cleanBase = (req.baseUrl || DEFAULT_ANTHROPIC_BASE).trim().replace(/\/+$/, '')
    const url = `${cleanBase}/v1/messages`

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-api-key': req.apiKey ?? '',
      'anthropic-version': ANTHROPIC_VERSION,
      ...req.extraHeaders,
    }

    const system: unknown[] = []
    if (req.system.staticPrefix) {
      system.push({ type: 'text', text: req.system.staticPrefix, cache_control: { type: 'ephemeral' } })
    }
    if (req.system.dynamicSuffix.trim()) {
      system.push({ type: 'text', text: req.system.dynamicSuffix })
    }

    const messages = sanitizeMessagesForProvider(req.messages, 'anthropic').map((msg) => {
      const content: unknown[] = []
      for (const b of msg.content) {
        if (b.type === 'text') {
          content.push({ type: 'text', text: b.text })
        } else if (b.type === 'image') {
          content.push({
            type: 'image',
            source: { type: 'base64', media_type: b.mediaType, data: b.data },
          })
        } else if (b.type === 'tool_use') {
          content.push({ type: 'tool_use', id: b.id, name: b.name, input: b.input })
        } else if (b.type === 'tool_result') {
          content.push({
            type: 'tool_result',
            tool_use_id: b.toolUseId,
            content: b.output,
            ...(b.isError ? { is_error: true } : {}),
          })
        } else if (b.type === 'reasoning') {
          if (b.opaque && typeof b.opaque === 'object') {
            content.push(b.opaque)
          } else if (b.text) {
            content.push({ type: 'thinking', thinking: b.text })
          }
        }
      }
      return { role: msg.role, content }
    })

    const tools = req.tools?.length
      ? req.tools.map((t, idx, arr) => ({
          name: t.name,
          description: t.description,
          input_schema: t.inputSchema,
          ...(idx === arr.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
        }))
      : undefined

    const effort = req.reasoningEffort?.trim()
    const thinkingBudget =
      effort === 'low'
        ? 2_048
        : effort === 'medium'
          ? 8_192
          : effort === 'high'
            ? 16_384
            : effort === 'xhigh' || effort === 'max'
              ? 32_000
              : undefined

    const maxTokens = req.maxOutputTokens ?? (thinkingBudget ? thinkingBudget + 8_192 : 8_192)
    const body: Record<string, unknown> = {
      model: req.model,
      max_tokens: maxTokens,
      stream: true,
      ...(system.length > 0 ? { system } : {}),
      messages,
      ...(tools ? { tools } : {}),
      ...(thinkingBudget ? { thinking: { type: 'enabled', budget_tokens: Math.min(thinkingBudget, Math.max(1024, maxTokens - 1024)) } } : {}),
    }

    return { url, method: 'POST', headers, body }
  }

  async *parseStream(res: Response, signal: AbortSignal): AsyncGenerator<StreamEvent> {
    if (!res.body) return
    const blocks = new Map<number, AnthropicBlockState>()
    const usage: ProviderUsage = emptyUsage()
    let stopReason: StopReason = 'end_turn'
    let emittedDone = false

    for await (const sse of parseSseEvents(res.body, signal)) {
      if (sse.data === '[DONE]') break
      let ev: Record<string, unknown>
      try {
        ev = JSON.parse(sse.data) as Record<string, unknown>
      } catch {
        continue
      }
      const type = typeof ev.type === 'string' ? ev.type : sse.event ?? ''

      if (type === 'message_start') {
        const msg = ev.message as Record<string, unknown> | undefined
        const u = msg?.usage as Record<string, unknown> | undefined
        if (u) {
          usage.inputTokens = typeof u.input_tokens === 'number' ? u.input_tokens : 0
          usage.cacheReadTokens = typeof u.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : 0
          usage.cacheWriteTokens = typeof u.cache_creation_input_tokens === 'number' ? u.cache_creation_input_tokens : 0
          usage.outputTokens = typeof u.output_tokens === 'number' ? u.output_tokens : 0
        }
      } else if (type === 'content_block_start') {
        const idx = typeof ev.index === 'number' ? ev.index : blocks.size
        const cb = ev.content_block as Record<string, unknown> | undefined
        if (cb?.type === 'text') {
          blocks.set(idx, { kind: 'text', text: '' })
        } else if (cb?.type === 'tool_use') {
          const id = typeof cb.id === 'string' ? cb.id : `toolu_${idx}`
          const name = typeof cb.name === 'string' ? cb.name : ''
          blocks.set(idx, { kind: 'tool_use', id, name, args: '' })
          yield { t: 'tool_call_start', index: idx, id, name }
        } else if (cb?.type === 'thinking') {
          blocks.set(idx, { kind: 'thinking', text: '', signature: '' })
        } else if (cb?.type === 'redacted_thinking') {
          blocks.set(idx, { kind: 'redacted_thinking', data: typeof cb.data === 'string' ? cb.data : '' })
        }
      } else if (type === 'content_block_delta') {
        const idx = typeof ev.index === 'number' ? ev.index : 0
        const delta = ev.delta as Record<string, unknown> | undefined
        const b = blocks.get(idx)
        if (!b || !delta) continue
        if (delta.type === 'text_delta' && b.kind === 'text') {
          const text = typeof delta.text === 'string' ? delta.text : ''
          if (text) {
            b.text += text
            yield { t: 'text_delta', text }
          }
        } else if (delta.type === 'input_json_delta' && b.kind === 'tool_use') {
          const part = typeof delta.partial_json === 'string' ? delta.partial_json : ''
          if (part) {
            b.args += part
            yield { t: 'tool_call_delta', index: idx, argsDelta: part }
          }
        } else if (delta.type === 'thinking_delta' && b.kind === 'thinking') {
          const part = typeof delta.thinking === 'string' ? delta.thinking : ''
          if (part) {
            b.text += part
            yield { t: 'reasoning_delta', text: part }
          }
        } else if (delta.type === 'signature_delta' && b.kind === 'thinking') {
          const sig = typeof delta.signature === 'string' ? delta.signature : ''
          if (sig) b.signature += sig
        }
      } else if (type === 'content_block_stop') {
        const idx = typeof ev.index === 'number' ? ev.index : 0
        const b = blocks.get(idx)
        if (!b) continue
        if (b.kind === 'tool_use') {
          const parsed = safeParseToolJson(b.args)
          yield {
            t: 'tool_call_done',
            index: idx,
            id: b.id,
            name: b.name,
            input: parsed.ok ? parsed.input : {},
            rawArgs: b.args,
            ...(parsed.ok ? {} : { malformed: true, parseError: parsed.error }),
          }
        } else if (b.kind === 'thinking') {
          yield {
            t: 'reasoning_done',
            provider: 'anthropic',
            text: b.text,
            opaque: { type: 'thinking', thinking: b.text, ...(b.signature ? { signature: b.signature } : {}) },
          }
        } else if (b.kind === 'redacted_thinking') {
          yield {
            t: 'reasoning_done',
            provider: 'anthropic',
            opaque: { type: 'redacted_thinking', data: b.data },
          }
        }
      } else if (type === 'message_delta') {
        const delta = ev.delta as Record<string, unknown> | undefined
        const sr = typeof delta?.stop_reason === 'string' ? delta.stop_reason : ''
        if (sr === 'tool_use') stopReason = 'tool_use'
        else if (sr === 'max_tokens') stopReason = 'max_tokens'
        else if (sr === 'stop_sequence') stopReason = 'stop_sequence'
        else if (sr === 'end_turn') stopReason = 'end_turn'
        const u = ev.usage as Record<string, unknown> | undefined
        if (u && typeof u.output_tokens === 'number') {
          usage.outputTokens = u.output_tokens
        }
      } else if (type === 'message_stop') {
        yield { t: 'usage', usage: { ...usage } }
        emittedDone = true
        yield { t: 'done', stopReason }
      } else if (type === 'error') {
        const err = ev.error as Record<string, unknown> | undefined
        const errType = typeof err?.type === 'string' ? err.type : ''
        const msg = typeof err?.message === 'string' ? err.message : 'Anthropic stream error'
        const kind =
          errType === 'overloaded_error'
            ? 'overloaded'
            : errType === 'rate_limit_error'
              ? 'rate_limit'
              : errType === 'authentication_error' || errType === 'permission_error'
                ? 'auth_error'
                : /prompt is too long|too many tokens/i.test(msg)
                  ? 'prompt_too_long'
                  : 'invalid_request'
        throw new ProviderError(msg, {
          kind,
          provider: 'anthropic',
          retryable: kind === 'overloaded' || kind === 'rate_limit',
        })
      }
    }

    if (!emittedDone) {
      yield { t: 'usage', usage: { ...usage } }
      yield { t: 'done', stopReason }
    }
  }
}

export const anthropicAdapter = new AnthropicAdapter()
