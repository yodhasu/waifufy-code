// Settings' "Detect models": the model ids a provider offers to the stored key, so nobody has to type (or mistype)
// one, and a retired model shows up as missing from the list.

import type { ProviderAuthMode, ProviderKind } from '../../protocol.ts'
import { defaultBaseUrlFor, resolveAuthForTarget } from './index.ts'

const LIST_TIMEOUT_MS = 15_000
const ANTHROPIC_VERSION = '2023-06-01'

type ModelRow = { id?: unknown; name?: unknown; supportedGenerationMethods?: unknown }

export async function listModels(
  target: { provider: ProviderKind; baseUrl?: string; authMode?: ProviderAuthMode; profileId?: string },
  fetchFn: typeof fetch = fetch,
): Promise<string[]> {
  const auth = await resolveAuthForTarget(target)
  if (!auth.apiKey) {
    throw new Error(
      auth.oauthToken
        ? 'ChatGPT sign-in has no model list. Type the model, or save an API key to detect.'
        : `No API key saved for ${target.profileId || target.provider}. Save one first.`,
    )
  }
  const base = (target.baseUrl || defaultBaseUrlFor(target.provider)).trim().replace(/\/+$/, '')
  const [url, headers]: [string, Record<string, string>] =
    target.provider === 'anthropic'
      ? [`${base}/v1/models?limit=1000`, { 'x-api-key': auth.apiKey, 'anthropic-version': ANTHROPIC_VERSION }]
      : target.provider === 'gemini'
        ? [`${base}/v1beta/models?pageSize=1000`, { 'x-goog-api-key': auth.apiKey }]
        : [`${base}/models`, { Authorization: `Bearer ${auth.apiKey}` }]
  const res = await fetchFn(url, { headers, signal: AbortSignal.timeout(LIST_TIMEOUT_MS) })
  if (!res.ok) throw new Error(`${target.provider} answered ${res.status}: ${(await res.text()).slice(0, 200)}`)
  const body = (await res.json()) as { data?: ModelRow[]; models?: ModelRow[] }
  const ids =
    target.provider === 'gemini'
      ? (body.models ?? [])
          // Embedding-only models can't chat.
          .filter((m) => !Array.isArray(m.supportedGenerationMethods) || m.supportedGenerationMethods.includes('generateContent'))
          .map((m) => String(m.name ?? '').replace(/^models\//, ''))
      : (body.data ?? []).map((m) => (typeof m.id === 'string' ? m.id : ''))
  return [...new Set(ids.filter(Boolean))].sort()
}
