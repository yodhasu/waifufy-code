import type { Image, ProviderKind } from '../../protocol.ts'

export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'auto'

export type ProviderErrorKind =
  | 'auth_error'
  | 'rate_limit'
  | 'overloaded'
  | 'server_error'
  | 'invalid_request'
  | 'prompt_too_long'
  | 'network_error'
  | 'aborted'

export class ProviderError extends Error {
  readonly kind: ProviderErrorKind
  readonly provider: ProviderKind
  readonly status?: number
  readonly retryAfterMs?: number
  readonly retryable: boolean

  constructor(
    message: string,
    opts: {
      kind: ProviderErrorKind
      provider: ProviderKind
      status?: number
      retryAfterMs?: number
      retryable: boolean
      cause?: unknown
    },
  ) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined)
    this.name = 'ProviderError'
    this.kind = opts.kind
    this.provider = opts.provider
    this.status = opts.status
    this.retryAfterMs = opts.retryAfterMs
    this.retryable = opts.retryable
  }
}

export type CanonicalContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mediaType: Image['mediaType']; data: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; toolUseId: string; name: string; output: string; isError: boolean }
  | { type: 'reasoning'; provider: ProviderKind; text?: string; opaque?: unknown }

export type CanonicalMessage = {
  role: 'user' | 'assistant'
  content: CanonicalContentBlock[]
}

export type ProviderToolDef = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export type SystemPromptParts = {
  staticPrefix: string
  dynamicSuffix: string
  full: string
}

export type ProviderRequest = {
  model: string
  baseUrl: string
  apiKey?: string
  oauthToken?: { accessToken: string; accountId?: string }
  system: SystemPromptParts
  messages: CanonicalMessage[]
  tools?: ProviderToolDef[]
  maxOutputTokens?: number
  reasoningEffort?: string
  fastMode?: boolean
  webSearch?: boolean
  promptCacheKey?: string
  extraHeaders?: Record<string, string>
}

export type ProviderUsage = {
  /** Uncached input tokens (consistent with Anthropic & UI stats cache-hit denominator). */
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

export type StopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence' | 'safety' | 'unknown'

export type StreamEvent =
  | { t: 'text_delta'; text: string }
  | { t: 'reasoning_delta'; text: string }
  | { t: 'reasoning_done'; provider: ProviderKind; text?: string; opaque?: unknown }
  | { t: 'tool_call_start'; index: number; id: string; name: string }
  | { t: 'tool_call_delta'; index: number; argsDelta: string }
  | {
      t: 'tool_call_done'
      index: number
      id: string
      name: string
      input: Record<string, unknown>
      rawArgs: string
      malformed?: boolean
      parseError?: string
    }
  | { t: 'web_search'; id: string; query?: string; status: 'searching' | 'completed'; results?: string }
  | { t: 'usage'; usage: ProviderUsage }
  | { t: 'done'; stopReason: StopReason }

export type BuiltRequest = {
  url: string
  method: 'POST'
  headers: Record<string, string>
  body: unknown
}

export interface ProviderAdapter {
  readonly kind: ProviderKind
  buildRequest(req: ProviderRequest): BuiltRequest
  parseStream(res: Response, signal: AbortSignal): AsyncIterable<StreamEvent>
}

export function emptyUsage(): ProviderUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
}

/**
 * Strips provider-tagged reasoning blocks (including opaque signatures/encrypted reasoning tokens)
 * belonging to a different provider so mid-session provider switches never produce wire-format 400s.
 */
export function sanitizeMessagesForProvider(messages: CanonicalMessage[], targetProvider: ProviderKind): CanonicalMessage[] {
  const out: CanonicalMessage[] = []
  for (const msg of messages) {
    const content = msg.content.filter((b) => b.type !== 'reasoning' || b.provider === targetProvider)
    if (content.length === 0) continue
    out.push({ role: msg.role, content })
  }
  return out
}

export function safeParseToolJson(raw: string): { ok: true; input: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, input: {} }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'Tool arguments must be a JSON object.' }
    }
    return { ok: true, input: parsed as Record<string, unknown> }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

export type SseEvent = {
  event?: string
  data: string
}

/**
 * Spec-compliant SSE parser: handles arbitrary chunk splits, CRLF/LF, comments (`:...`),
 * `event:` headers, multi-line `data:` blocks joined with `\n`, blank-line dispatch, and EOF flush.
 */
export async function* parseSseEvents(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<SseEvent> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let currentEvent: string | undefined
  let dataLines: string[] = []

  const flushEvent = (): SseEvent | undefined => {
    if (!dataLines.length && currentEvent === undefined) return undefined
    const evt: SseEvent = { ...(currentEvent !== undefined ? { event: currentEvent } : {}), data: dataLines.join('\n') }
    currentEvent = undefined
    dataLines = []
    return evt.data !== '' || evt.event !== undefined ? evt : undefined
  }

  const processLine = (rawLine: string): SseEvent | undefined => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === '') return flushEvent()
    if (line.startsWith(':')) return undefined
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') currentEvent = value
    else if (field === 'data') dataLines.push(value)
    return undefined
  }

  try {
    for (;;) {
      if (signal?.aborted) {
        const err = new Error('Stream aborted')
        err.name = 'AbortError'
        throw err
      }
      const { value, done } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let nl: number
      while ((nl = buf.indexOf('\n')) !== -1) {
        const rawLine = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        const evt = processLine(rawLine)
        if (evt) yield evt
      }
    }
    buf += decoder.decode()
    if (buf.length > 0) {
      for (const rawLine of buf.split('\n')) {
        const evt = processLine(rawLine)
        if (evt) yield evt
      }
    }
    const trailing = flushEvent()
    if (trailing) yield trailing
  } finally {
    reader.releaseLock()
  }
}

function parseRetryAfter(headers?: Headers): number | undefined {
  const raw = headers?.get('retry-after')?.trim()
  if (!raw) return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  const dateMs = Date.parse(raw)
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now())
  return undefined
}

const CONTEXT_TOO_LONG_RE =
  /context_length_exceeded|prompt is too long|maximum context length|token limit|too many tokens|input is too long|exceeds the maximum number of tokens/i

export function classifyHttpError(provider: ProviderKind, status: number, bodyText: string, headers?: Headers): ProviderError {
  const snippet = bodyText.trim().slice(0, 400)
  const msg = `${provider} HTTP ${status}${snippet ? `: ${snippet}` : ''}`
  if (status === 401 || status === 403) {
    return new ProviderError(msg, { kind: 'auth_error', provider, status, retryable: false })
  }
  if (status === 429) {
    return new ProviderError(msg, { kind: 'rate_limit', provider, status, retryAfterMs: parseRetryAfter(headers), retryable: true })
  }
  if (status === 529) {
    return new ProviderError(msg, { kind: 'overloaded', provider, status, retryAfterMs: parseRetryAfter(headers), retryable: true })
  }
  if (status >= 500 && status <= 599) {
    const overloaded = /overloaded|capacity|busy/i.test(bodyText)
    return new ProviderError(msg, {
      kind: overloaded ? 'overloaded' : 'server_error',
      provider,
      status,
      retryAfterMs: parseRetryAfter(headers),
      retryable: true,
    })
  }
  if (status === 400 || status === 413 || status === 422) {
    const tooLong = status === 413 || CONTEXT_TOO_LONG_RE.test(bodyText)
    return new ProviderError(msg, {
      kind: tooLong ? 'prompt_too_long' : 'invalid_request',
      provider,
      status,
      retryable: false,
    })
  }
  return new ProviderError(msg, { kind: 'invalid_request', provider, status, retryable: false })
}

const DEFAULT_TIMEOUT_MS = 120_000

export async function* streamProviderTurn(
  adapter: ProviderAdapter,
  req: ProviderRequest,
  signal: AbortSignal,
  opts?: { timeoutMs?: number; fetchFn?: typeof fetch },
): AsyncGenerator<StreamEvent> {
  const fetchFn = opts?.fetchFn ?? fetch
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const built = adapter.buildRequest(req)

  const doFetch = async (body: unknown): Promise<Response> => {
    const combinedSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    try {
      return await fetchFn(built.url, {
        method: built.method,
        headers: built.headers,
        body: JSON.stringify(body),
        signal: combinedSignal,
      })
    } catch (e) {
      if (signal.aborted) {
        throw new ProviderError('Request aborted', { kind: 'aborted', provider: adapter.kind, retryable: false, cause: e })
      }
      throw new ProviderError(e instanceof Error ? e.message : String(e), {
        kind: 'network_error',
        provider: adapter.kind,
        retryable: true,
        cause: e,
      })
    }
  }

  let res = await doFetch(built.body)
  if (!res.ok) {
    const bodyText = await res.text().catch(() => '')
    if (
      res.status === 400 &&
      built.body &&
      typeof built.body === 'object' &&
      'stream_options' in built.body &&
      /stream_options|unrecognized|extra_forbidden|unknown field/i.test(bodyText)
    ) {
      const stripped = { ...(built.body as Record<string, unknown>) }
      delete stripped.stream_options
      res = await doFetch(stripped)
      if (!res.ok) {
        const retryText = await res.text().catch(() => '')
        throw classifyHttpError(adapter.kind, res.status, retryText, res.headers)
      }
    } else {
      throw classifyHttpError(adapter.kind, res.status, bodyText, res.headers)
    }
  }

  if (!res.body) {
    throw new ProviderError(`${adapter.kind} returned an empty response body`, {
      kind: 'server_error',
      provider: adapter.kind,
      retryable: true,
    })
  }

  try {
    for await (const event of adapter.parseStream(res, signal)) {
      yield event
    }
  } catch (e) {
    if (e instanceof ProviderError) throw e
    if (signal.aborted || (e instanceof Error && e.name === 'AbortError')) {
      throw new ProviderError('Stream aborted', { kind: 'aborted', provider: adapter.kind, retryable: false, cause: e })
    }
    throw new ProviderError(e instanceof Error ? e.message : String(e), {
      kind: 'network_error',
      provider: adapter.kind,
      retryable: true,
      cause: e,
    })
  }
}

export async function completeProviderTurn(
  adapter: ProviderAdapter,
  req: ProviderRequest,
  signal: AbortSignal,
  opts?: { timeoutMs?: number; fetchFn?: typeof fetch },
): Promise<{ text: string; usage: ProviderUsage; stopReason: StopReason }> {
  let text = ''
  let usage = emptyUsage()
  let stopReason: StopReason = 'unknown'
  for await (const ev of streamProviderTurn(adapter, req, signal, opts)) {
    if (ev.t === 'text_delta') text += ev.text
    else if (ev.t === 'usage') usage = ev.usage
    else if (ev.t === 'done') stopReason = ev.stopReason
  }
  return { text, usage, stopReason }
}
