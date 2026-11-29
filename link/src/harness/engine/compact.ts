import type { CanonicalMessage } from '../providers/types.ts'

export const MICROCOMPACT_KEEP_RECENT = 12
export const MICROCOMPACT_MIN_SAVINGS_TOKENS = 20_000
export const MICROCOMPACT_IDLE_MS = 60 * 60_000
export const AUTOCOMPACT_THRESHOLD_RATIO = 0.8
export const CLEARED_TOOL_PLACEHOLDER = '[Old tool result content cleared]'

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4)
}

export function estimateMessagesTokens(messages: CanonicalMessage[]): number {
  let chars = 0
  for (const m of messages) {
    for (const b of m.content) {
      if (b.type === 'text') chars += b.text.length
      else if (b.type === 'tool_use') chars += b.name.length + JSON.stringify(b.input).length
      else if (b.type === 'tool_result') chars += b.output.length
      else if (b.type === 'reasoning') chars += (b.text?.length ?? 0)
      else if (b.type === 'image') chars += 8000
    }
  }
  return Math.ceil(chars / 4)
}

export type MicrocompactResult = {
  applied: boolean
  clearedIds: string[]
  savedTokensEst: number
  messages: CanonicalMessage[]
}

/**
 * Tier 2 zero-LLM Microcompact: replaces old bulky tool result bodies in-place with
 * `[Old tool result content cleared]`, keeping the most recent `keepRecent` tool results.
 * Triggered on context pressure or idle cache expiry so hot prompt caches aren't busted mid-burst.
 */
export function runMicrocompact(
  messages: CanonicalMessage[],
  opts: {
    keepRecent?: number
    minSavingsTokens?: number
    force?: boolean
    idleMs?: number
  } = {},
): MicrocompactResult {
  const keepRecent = opts.keepRecent ?? MICROCOMPACT_KEEP_RECENT
  const minSavings = opts.minSavingsTokens ?? MICROCOMPACT_MIN_SAVINGS_TOKENS
  const isIdle = (opts.idleMs ?? 0) >= MICROCOMPACT_IDLE_MS

  const toolResultRefs: { msgIdx: number; blockIdx: number; id: string; tokens: number }[] = []
  for (let i = 0; i < messages.length; i++) {
    const content = messages[i]!.content
    for (let j = 0; j < content.length; j++) {
      const b = content[j]!
      if (b.type === 'tool_result' && b.output !== CLEARED_TOOL_PLACEHOLDER) {
        toolResultRefs.push({ msgIdx: i, blockIdx: j, id: b.toolUseId, tokens: estimateTokens(b.output) })
      }
    }
  }

  if (toolResultRefs.length <= keepRecent) {
    return { applied: false, clearedIds: [], savedTokensEst: 0, messages }
  }

  const candidates = toolResultRefs.slice(0, toolResultRefs.length - keepRecent)
  const potentialSavings = candidates.reduce((acc, r) => acc + Math.max(0, r.tokens - 10), 0)
  if (!opts.force && !isIdle && potentialSavings < minSavings) {
    return { applied: false, clearedIds: [], savedTokensEst: 0, messages }
  }

  const clearSet = new Set(candidates.map((c) => c.id))
  const next: CanonicalMessage[] = messages.map((m) => ({
    role: m.role,
    content: m.content.map((b) =>
      b.type === 'tool_result' && clearSet.has(b.toolUseId)
        ? { ...b, output: CLEARED_TOOL_PLACEHOLDER }
        : b,
    ),
  }))

  return {
    applied: true,
    clearedIds: [...clearSet],
    savedTokensEst: potentialSavings,
    messages: next,
  }
}

export function buildCompactionPrompt(messages: CanonicalMessage[], focus?: string, keptFiles?: string[]): string {
  const transcript = messages
    .map((m) => {
      const parts = m.content
        .map((b) => {
          if (b.type === 'text') return b.text
          if (b.type === 'tool_use') return `[tool_use ${b.name} ${JSON.stringify(b.input).slice(0, 200)}]`
          if (b.type === 'tool_result') return `[tool_result ${b.name}: ${b.output.slice(0, 400)}]`
          return ''
        })
        .filter(Boolean)
        .join('\n')
      return `${m.role.toUpperCase()}: ${parts}`
    })
    .join('\n\n')
    .slice(-60_000)

  const focusLine = focus?.trim() ? `\nFocus instructions: ${focus.trim()}\n` : ''
  const filesLine = keptFiles?.length ? `\nRecently active files:\n${keptFiles.map((f) => `- ${f}`).join('\n')}\n` : ''

  return `Summarize this conversation into a concise, structured handoff so work can continue seamlessly without losing important context.${focusLine}${filesLine}
Include these sections:
1. Current Goal & Context
2. Completed Work & Files Modified
3. Key Decisions, Preferences & User Details
4. Open Issues / Failing Checks
5. Next Concrete Step

Conversation:
${transcript}`
}
