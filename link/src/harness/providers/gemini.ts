import {
  emptyUsage,
  parseSseEvents,
  ProviderError,
  sanitizeMessagesForProvider,
  type BuiltRequest,
  type ProviderAdapter,
  type ProviderRequest,
  type ProviderUsage,
  type StopReason,
  type StreamEvent,
} from './types.ts'

const DEFAULT_GEMINI_BASE = 'https://generativelanguage.googleapis.com'
const STRIP_SCHEMA_KEYS = new Set(['$schema', 'additionalProperties', '$defs', 'definitions', '$id', 'default'])

function sanitizeGeminiSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(sanitizeGeminiSchema)
  if (!node || typeof node !== 'object') return node
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (STRIP_SCHEMA_KEYS.has(k)) continue
    out[k] = sanitizeGeminiSchema(v)
  }
  return out
}

export class GeminiAdapter implements ProviderAdapter {
  readonly kind = 'gemini' as const

  buildRequest(req: ProviderRequest): BuiltRequest {
    const cleanBase = (req.baseUrl || DEFAULT_GEMINI_BASE).trim().replace(/\/+$/, '')
    const url = `${cleanBase}/v1beta/models/${encodeURIComponent(req.model)}:streamGenerateContent?alt=sse`

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-goog-api-key': req.apiKey ?? '',
      ...req.extraHeaders,
    }

    const contents: unknown[] = []
    for (const msg of sanitizeMessagesForProvider(req.messages, 'gemini')) {
      const role = msg.role === 'assistant' ? 'model' : 'user'
      const parts: unknown[] = []
      for (const b of msg.content) {
        if (b.type === 'text') {
          parts.push({ text: b.text })
        } else if (b.type === 'image') {
          parts.push({ inlineData: { mimeType: b.mediaType, data: b.data } })
        } else if (b.type === 'tool_use') {
          parts.push({ functionCall: { name: b.name, args: b.input } })
        } else if (b.type === 'tool_result') {
          parts.push({
            functionResponse: {
              name: b.name,
              response: { output: b.output, isError: b.isError },
            },
          })
        } else if (b.type === 'reasoning') {
          if (b.opaque && typeof b.opaque === 'object') {
            parts.push(b.opaque)
          }
        }
      }
      if (parts.length > 0) contents.push({ role, parts })
    }

    const tools = req.tools?.length
      ? [
          {
            functionDeclarations: req.tools.map((t) => ({
              name: t.name,
              description: t.description,
              parameters: sanitizeGeminiSchema(t.inputSchema),
            })),
          },
        ]
      : undefined

    const effort = req.reasoningEffort?.trim()
    const thinkingBudget =
      effort === 'low' ? 1024 : effort === 'medium' ? 8192 : effort === 'high' || effort === 'xhigh' || effort === 'max' ? 24576 : undefined

    const body: Record<string, unknown> = {
      ...(req.system.full.trim() ? { systemInstruction: { parts: [{ text: req.system.full }] } } : {}),
      contents,
      ...(tools ? { tools } : {}),
      generationConfig: {
        ...(req.maxOutputTokens ? { maxOutputTokens: req.maxOutputTokens } : {}),
        ...(thinkingBudget ? { thinkingConfig: { thinkingBudget } } : {}),
      },
    }

    return { url, method: 'POST', headers, body }
  }

  async *parseStream(res: Response, signal: AbortSignal): AsyncGenerator<StreamEvent> {
    if (!res.body) return
    let toolCounter = 0
    let sawToolCall = false
    let latestUsage: ProviderUsage = emptyUsage()
    let finishReason: string | undefined

    for await (const sse of parseSseEvents(res.body, signal)) {
      if (sse.data === '[DONE]') break
      let chunk: {
        error?: { code?: number; message?: string; status?: string }
        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; cachedContentTokenCount?: number }
        candidates?: {
          finishReason?: string
          content?: {
            parts?: {
              text?: string
              thought?: boolean
              thoughtSignature?: string
              functionCall?: { name?: string; args?: Record<string, unknown> }
            }[]
          }
        }[]
      }
      try {
        chunk = JSON.parse(sse.data) as typeof chunk
      } catch {
        continue
      }

      if (chunk.error) {
        throw new ProviderError(chunk.error.message || 'Gemini stream error', {
          kind: chunk.error.code === 429 ? 'rate_limit' : 'server_error',
          provider: 'gemini',
          status: chunk.error.code,
          retryable: chunk.error.code === 429 || (chunk.error.code ?? 500) >= 500,
        })
      }

      if (chunk.usageMetadata) {
        const rawInput = chunk.usageMetadata.promptTokenCount ?? 0
        const cacheRead = chunk.usageMetadata.cachedContentTokenCount ?? 0
        latestUsage = {
          inputTokens: Math.max(0, rawInput - cacheRead),
          outputTokens: chunk.usageMetadata.candidatesTokenCount ?? 0,
          cacheReadTokens: cacheRead,
          cacheWriteTokens: 0,
        }
      }

      const cand = chunk.candidates?.[0]
      if (!cand) continue
      if (cand.finishReason) finishReason = cand.finishReason

      for (const part of cand.content?.parts ?? []) {
        if (part.thought && typeof part.text === 'string' && part.text) {
          yield { t: 'reasoning_delta', text: part.text }
        } else if (typeof part.text === 'string' && part.text) {
          yield { t: 'text_delta', text: part.text }
        }
        if (part.thoughtSignature) {
          yield {
            t: 'reasoning_done',
            provider: 'gemini',
            opaque: { thoughtSignature: part.thoughtSignature },
          }
        }
        if (part.functionCall && typeof part.functionCall.name === 'string') {
          const idx = toolCounter++
          const id = `gemini_call_${idx + 1}`
          const name = part.functionCall.name
          const input = part.functionCall.args && typeof part.functionCall.args === 'object' ? part.functionCall.args : {}
          sawToolCall = true
          yield { t: 'tool_call_start', index: idx, id, name }
          yield {
            t: 'tool_call_done',
            index: idx,
            id,
            name,
            input,
            rawArgs: JSON.stringify(input),
          }
        }
      }
    }

    yield { t: 'usage', usage: latestUsage }
    const mappedStop: StopReason =
      finishReason === 'MAX_TOKENS'
        ? 'max_tokens'
        : finishReason === 'SAFETY' || finishReason === 'RECITATION' || finishReason === 'BLOCKLIST'
          ? 'safety'
          : sawToolCall
            ? 'tool_use'
            : 'end_turn'
    yield { t: 'done', stopReason: mappedStop }
  }
}

export const geminiAdapter = new GeminiAdapter()
