import type { ModelChoice, ProviderKind } from '../../protocol.ts'
import type { ProviderUsage } from './types.ts'

export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type ModelProfile = {
  id: string
  provider: ProviderKind
  displayName: string
  description: string
  maxTokens: number
  defaultMaxOutputTokens: number
  supportsEffort: boolean
  supportedEffortLevels: EffortLevel[]
  supportsFast: boolean
  supportsWebSearch: boolean
  supportsPromptCache: boolean
  supportsVision: boolean
  pricing?: {
    inputPerM: number
    cachedInputPerM?: number
    cacheWritePerM?: number
    outputPerM: number
  }
  aliases?: string[]
}

export const MODEL_CATALOG: readonly ModelProfile[] = [
  // OpenAI Responses
  {
    id: 'gpt-6-luna',
    provider: 'openai-responses',
    displayName: 'GPT-6 Luna',
    description: 'Flagship OpenAI reasoning & coding model with native web search',
    maxTokens: 256_000,
    defaultMaxOutputTokens: 32_768,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'],
    supportsFast: true,
    supportsWebSearch: true,
    supportsPromptCache: true,
    supportsVision: true,
    pricing: { inputPerM: 2.5, cachedInputPerM: 0.625, outputPerM: 15 },
    aliases: ['luna'],
  },
  {
    id: 'gpt-5.4',
    provider: 'openai-responses',
    displayName: 'GPT-5.4',
    description: 'High-capability OpenAI frontier model',
    maxTokens: 256_000,
    defaultMaxOutputTokens: 32_768,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'],
    supportsFast: true,
    supportsWebSearch: true,
    supportsPromptCache: true,
    supportsVision: true,
    pricing: { inputPerM: 2.5, cachedInputPerM: 0.625, outputPerM: 15 },
  },
  {
    id: 'gpt-5.3-codex',
    provider: 'openai-responses',
    displayName: 'GPT-5.3 Codex',
    description: 'Agentic software engineering model',
    maxTokens: 256_000,
    defaultMaxOutputTokens: 32_768,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'],
    supportsFast: true,
    supportsWebSearch: true,
    supportsPromptCache: true,
    supportsVision: true,
    pricing: { inputPerM: 2, cachedInputPerM: 0.5, outputPerM: 12 },
  },
  {
    id: 'gpt-5',
    provider: 'openai-responses',
    displayName: 'GPT-5',
    description: 'General-purpose OpenAI model',
    maxTokens: 200_000,
    defaultMaxOutputTokens: 16_384,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high'],
    supportsFast: false,
    supportsWebSearch: true,
    supportsPromptCache: true,
    supportsVision: true,
    pricing: { inputPerM: 1.25, cachedInputPerM: 0.3125, outputPerM: 10 },
  },
  {
    id: 'gpt-4.1',
    provider: 'openai-responses',
    displayName: 'GPT-4.1',
    description: 'Fast instruction-following OpenAI model',
    maxTokens: 1_000_000,
    defaultMaxOutputTokens: 16_384,
    supportsEffort: false,
    supportedEffortLevels: [],
    supportsFast: false,
    supportsWebSearch: true,
    supportsPromptCache: true,
    supportsVision: true,
    pricing: { inputPerM: 2, cachedInputPerM: 0.5, outputPerM: 8 },
  },
  {
    id: 'o3',
    provider: 'openai-responses',
    displayName: 'o3',
    description: 'Deep reasoning model',
    maxTokens: 200_000,
    defaultMaxOutputTokens: 32_768,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high'],
    supportsFast: false,
    supportsWebSearch: true,
    supportsPromptCache: true,
    supportsVision: true,
    pricing: { inputPerM: 2, cachedInputPerM: 0.5, outputPerM: 8 },
  },
  {
    id: 'o4-mini',
    provider: 'openai-responses',
    displayName: 'o4-mini',
    description: 'Fast, cost-efficient reasoning model',
    maxTokens: 200_000,
    defaultMaxOutputTokens: 32_768,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high'],
    supportsFast: false,
    supportsWebSearch: true,
    supportsPromptCache: true,
    supportsVision: true,
    pricing: { inputPerM: 1.1, cachedInputPerM: 0.275, outputPerM: 4.4 },
  },

  // Krafton AI Raon / OpenAI Chat-compatible
  {
    id: 'raon-1-mini',
    provider: 'openai-chat',
    displayName: 'Raon 1 Mini',
    description: 'Krafton AI fast expressive companion & utility model',
    maxTokens: 128_000,
    defaultMaxOutputTokens: 8_192,
    supportsEffort: false,
    supportedEffortLevels: [],
    supportsFast: false,
    supportsWebSearch: false,
    supportsPromptCache: false,
    supportsVision: true,
    aliases: ['raon'],
  },
  {
    id: 'deepseek-chat',
    provider: 'openai-chat',
    displayName: 'DeepSeek Chat',
    description: 'Fast DeepSeek V3 chat model',
    maxTokens: 128_000,
    defaultMaxOutputTokens: 8_192,
    supportsEffort: false,
    supportedEffortLevels: [],
    supportsFast: false,
    supportsWebSearch: false,
    supportsPromptCache: true,
    supportsVision: false,
    pricing: { inputPerM: 0.27, cachedInputPerM: 0.07, outputPerM: 1.1 },
  },
  {
    id: 'deepseek-reasoner',
    provider: 'openai-chat',
    displayName: 'DeepSeek Reasoner',
    description: 'DeepSeek R1 reasoning model',
    maxTokens: 128_000,
    defaultMaxOutputTokens: 16_384,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high'],
    supportsFast: false,
    supportsWebSearch: false,
    supportsPromptCache: true,
    supportsVision: false,
    pricing: { inputPerM: 0.55, cachedInputPerM: 0.14, outputPerM: 2.19 },
  },

  // Anthropic
  {
    id: 'claude-opus-4-6',
    provider: 'anthropic',
    displayName: 'Claude Opus 4.6',
    description: 'Most capable Anthropic model for complex engineering',
    maxTokens: 200_000,
    defaultMaxOutputTokens: 32_000,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'max'],
    supportsFast: false,
    supportsWebSearch: false,
    supportsPromptCache: true,
    supportsVision: true,
    pricing: { inputPerM: 15, cachedInputPerM: 1.5, cacheWritePerM: 18.75, outputPerM: 75 },
    aliases: ['opus'],
  },
  {
    id: 'claude-sonnet-4-6',
    provider: 'anthropic',
    displayName: 'Claude Sonnet 4.6',
    description: 'Balanced Anthropic model for everyday coding',
    maxTokens: 200_000,
    defaultMaxOutputTokens: 16_384,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high'],
    supportsFast: false,
    supportsWebSearch: false,
    supportsPromptCache: true,
    supportsVision: true,
    pricing: { inputPerM: 3, cachedInputPerM: 0.3, cacheWritePerM: 3.75, outputPerM: 15 },
    aliases: ['sonnet'],
  },
  {
    id: 'claude-haiku-4-5',
    provider: 'anthropic',
    displayName: 'Claude Haiku 4.5',
    description: 'Fastest Anthropic model for quick responses',
    maxTokens: 200_000,
    defaultMaxOutputTokens: 8_192,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high'],
    supportsFast: false,
    supportsWebSearch: false,
    supportsPromptCache: true,
    supportsVision: true,
    pricing: { inputPerM: 0.8, cachedInputPerM: 0.08, cacheWritePerM: 1, outputPerM: 4 },
    aliases: ['haiku'],
  },

  // Gemini
  {
    id: 'gemini-2.5-pro',
    provider: 'gemini',
    displayName: 'Gemini 2.5 Pro',
    description: 'Google Gemini long-context reasoning model',
    maxTokens: 1_048_576,
    defaultMaxOutputTokens: 16_384,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high'],
    supportsFast: false,
    supportsWebSearch: false,
    supportsPromptCache: false,
    supportsVision: true,
    pricing: { inputPerM: 1.25, outputPerM: 10 },
  },
  {
    id: 'gemini-2.5-flash',
    provider: 'gemini',
    displayName: 'Gemini 2.5 Flash',
    description: 'Fast Google Gemini multimodal model',
    maxTokens: 1_048_576,
    defaultMaxOutputTokens: 8_192,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high'],
    supportsFast: false,
    supportsWebSearch: false,
    supportsPromptCache: false,
    supportsVision: true,
    pricing: { inputPerM: 0.15, outputPerM: 0.6 },
  },
]

export function getModelProfile(modelId: string, providerHint?: ProviderKind): ModelProfile {
  const clean = modelId.trim()
  const lower = clean.toLowerCase()
  const exact = MODEL_CATALOG.find(
    (m) => m.id.toLowerCase() === lower && (!providerHint || m.provider === providerHint),
  ) ?? MODEL_CATALOG.find((m) => m.id.toLowerCase() === lower)
  if (exact) return exact

  const aliased = MODEL_CATALOG.find(
    (m) => m.aliases?.some((a) => a.toLowerCase() === lower) && (!providerHint || m.provider === providerHint),
  ) ?? MODEL_CATALOG.find((m) => m.aliases?.some((a) => a.toLowerCase() === lower))
  if (aliased) return aliased

  return {
    id: clean || 'unknown',
    provider: providerHint ?? 'openai-chat',
    displayName: clean || 'Custom model',
    description: 'Custom model',
    maxTokens: 128_000,
    defaultMaxOutputTokens: 8_192,
    supportsEffort: false,
    supportedEffortLevels: [],
    supportsFast: false,
    supportsWebSearch: false,
    supportsPromptCache: false,
    supportsVision: true,
  }
}

export function listModelChoices(provider?: ProviderKind): ModelChoice[] {
  const list = provider ? MODEL_CATALOG.filter((m) => m.provider === provider) : MODEL_CATALOG
  return list.map((m) => ({
    value: m.id,
    displayName: m.displayName,
    description: m.description,
    resolved: m.id,
    resolvedModel: m.id,
    supportsEffort: m.supportsEffort,
    supportedEffortLevels: m.supportsEffort ? [...m.supportedEffortLevels] : undefined,
    supportsFastMode: m.supportsFast,
  }))
}

export function estimateCostUsd(profile: ModelProfile, usage: ProviderUsage): number {
  const p = profile.pricing
  if (!p) return 0
  const uncachedInput = Math.max(0, usage.inputTokens - usage.cacheReadTokens)
  const cachedCost = (usage.cacheReadTokens / 1_000_000) * (p.cachedInputPerM ?? p.inputPerM)
  const writeCost = (usage.cacheWriteTokens / 1_000_000) * (p.cacheWritePerM ?? p.inputPerM)
  const inCost = (uncachedInput / 1_000_000) * p.inputPerM
  const outCost = (usage.outputTokens / 1_000_000) * p.outputPerM
  return inCost + cachedCost + writeCost + outCost
}
