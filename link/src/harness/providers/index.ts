import type { HarnessRoleTarget, ProviderAuthMode, ProviderKind, Settings } from '../../protocol.ts'
import { anthropicAdapter } from './anthropic.ts'
import { geminiAdapter } from './gemini.ts'
import { getProviderKey, getValidChatGptToken } from './oauth.ts'
import { openAiChatAdapter } from './openai-chat.ts'
import { openAiResponsesAdapter } from './openai-responses.ts'
import {
  classifyHttpError,
  ProviderError,
  sanitizeMessagesForProvider,
  type CanonicalMessage,
  type ProviderAdapter,
  type ProviderRequest,
  type StreamEvent,
} from './types.ts'

const ADAPTERS: Record<ProviderKind, ProviderAdapter> = {
  'openai-responses': openAiResponsesAdapter,
  'openai-chat': openAiChatAdapter,
  anthropic: anthropicAdapter,
  gemini: geminiAdapter,
}

export function getAdapter(kind: ProviderKind): ProviderAdapter {
  return ADAPTERS[kind] ?? openAiChatAdapter
}

export function defaultBaseUrlFor(kind: ProviderKind): string {
  switch (kind) {
    case 'openai-responses':
    case 'openai-chat':
      return 'https://api.openai.com/v1'
    case 'anthropic':
      return 'https://api.anthropic.com'
    case 'gemini':
      return 'https://generativelanguage.googleapis.com'
  }
}

export async function resolveAuthForTarget(target: {
  provider: ProviderKind
  authMode?: ProviderAuthMode
  profileId?: string
}): Promise<{ apiKey?: string; oauthToken?: { accessToken: string; accountId?: string } }> {
  if (target.provider === 'openai-responses' && target.authMode === 'chatgpt-oauth') {
    const tok = await getValidChatGptToken()
    if (tok?.accessToken) {
      return { oauthToken: { accessToken: tok.accessToken, ...(tok.accountId ? { accountId: tok.accountId } : {}) } }
    }
  }
  const candidates = [
    ...(target.profileId ? [target.profileId] : []),
    target.provider,
    target.provider === 'openai-responses' || target.provider === 'openai-chat' ? 'openai' : '',
  ].filter(Boolean)

  for (const id of candidates) {
    const k = await getProviderKey(id)
    if (k) return { apiKey: k }
  }
  return {}
}

export function resolveRoleTarget(
  settings: Settings,
  role: 'work' | 'casual' | 'utility',
): HarnessRoleTarget {
  const h = settings.harness
  if (role === 'work') {
    return {
      provider: h.work.provider,
      baseUrl: h.work.baseUrl || defaultBaseUrlFor(h.work.provider),
      model: h.work.model || 'gpt-6-luna',
      reasoningEffort: h.work.reasoningEffort || 'medium',
      authMode: h.work.authMode,
      webSearch: h.work.webSearch ?? h.work.provider === 'openai-responses',
      fastMode: h.work.fastMode,
      profileId: h.work.profileId || 'work',
    }
  }
  if (role === 'utility' && h.utility.enabled && h.utility.model) {
    return {
      provider: h.utility.provider,
      baseUrl: h.utility.baseUrl || defaultBaseUrlFor(h.utility.provider),
      model: h.utility.model,
      reasoningEffort: 'none',
      profileId: h.utility.profileId || 'utility',
    }
  }
  return {
    provider: h.casual.provider,
    baseUrl: h.casual.baseUrl || settings.casual.baseUrl || defaultBaseUrlFor(h.casual.provider),
    model: h.casual.model || settings.casual.model || 'raon-1-mini',
    reasoningEffort: h.casual.reasoningEffort || 'none',
    profileId: h.casual.profileId || 'casual',
  }
}

export async function* streamProvider(
  kind: ProviderKind,
  req: ProviderRequest,
  signal: AbortSignal,
  fetchFn: typeof fetch = fetch,
): AsyncGenerator<StreamEvent> {
  const adapter = getAdapter(kind)
  const sanitized: ProviderRequest = {
    ...req,
    messages: sanitizeMessagesForProvider(req.messages, kind),
  }
  const built = adapter.buildRequest(sanitized)
  let res: Response
  try {
    res = await fetchFn(built.url, {
      method: built.method,
      headers: built.headers,
      body: JSON.stringify(built.body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
    })
  } catch (e) {
    if (signal.aborted || (e instanceof Error && e.name === 'AbortError')) {
      throw new ProviderError('Request aborted', { kind: 'aborted', provider: kind, retryable: false, cause: e })
    }
    throw new ProviderError(`Network error calling ${kind}: ${e instanceof Error ? e.message : String(e)}`, {
      kind: 'network_error',
      provider: kind,
      retryable: true,
      cause: e,
    })
  }

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '')
    throw classifyHttpError(kind, res.status, bodyText, res.headers)
  }

  for await (const ev of adapter.parseStream(res, signal)) {
    yield ev
  }
}

/**
 * Plain non-tool single completion (used by compaction, async post-turn appraisal, Dreamer, Sleeper).
 */
export async function completePlainText(opts: {
  target: HarnessRoleTarget
  system: string
  user: string
  maxOutputTokens?: number
  signal?: AbortSignal
}): Promise<string> {
  const auth = await resolveAuthForTarget(opts.target)
  const ac = new AbortController()
  const signal = opts.signal ? AbortSignal.any([opts.signal, ac.signal]) : ac.signal
  const messages: CanonicalMessage[] = [{ role: 'user', content: [{ type: 'text', text: opts.user }] }]
  let out = ''
  for await (const ev of streamProvider(
    opts.target.provider,
    {
      model: opts.target.model,
      baseUrl: opts.target.baseUrl,
      ...auth,
      system: { staticPrefix: opts.system, dynamicSuffix: '', full: opts.system },
      messages,
      maxOutputTokens: opts.maxOutputTokens ?? 2048,
      reasoningEffort: 'none',
    },
    signal,
  )) {
    if (ev.t === 'text_delta') out += ev.text
  }
  return out.trim()
}
