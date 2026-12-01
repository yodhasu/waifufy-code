import { randomUUID } from 'node:crypto'
import type { ChatMode, SessionEvent, Settings } from '../../protocol.ts'
import { estimateCostUsd, getModelProfile } from '../providers/catalog.ts'
import { completePlainText, resolveAuthForTarget, resolveRoleTarget, streamProvider } from '../providers/index.ts'
import {
  emptyUsage,
  ProviderError,
  type CanonicalContentBlock,
  type CanonicalMessage,
  type ProviderUsage,
  type StopReason,
  type SystemPromptParts,
} from '../providers/types.ts'
import type { HookEntry } from '../capabilities/hooks.ts'
import type { PermissionGate } from '../capabilities/permissions.ts'
import type { ToolContext, ToolRegistry } from '../capabilities/registry.ts'
import { recordTurnTrace, type ToolTrace } from '../store/traces.ts'
import {
  TranscriptWriter,
  type TranscriptAssistantRecord,
  type TranscriptCompactRecord,
  type TranscriptMicrocompactRecord,
  type TranscriptRecord,
  type TranscriptToolResultRecord,
  type TranscriptToolUseRecord,
} from '../store/transcript.ts'
import {
  AUTOCOMPACT_THRESHOLD_RATIO,
  buildCompactionPrompt,
  estimateMessagesTokens,
  runMicrocompact,
} from './compact.ts'
import { StreamingToolExecutor } from './executor.ts'
import type { ModePolicy } from '../profiles/types.ts'

export type LoopTurnInput = {
  sessionId: string
  promptUuid: string
  mode: ChatMode
  policy: ModePolicy
  settings: Settings
  system: SystemPromptParts
  messages: CanonicalMessage[]
  writer: TranscriptWriter
  registry: ToolRegistry
  permissions: PermissionGate
  hooks: HookEntry[]
  toolCtx: ToolContext
  signal: AbortSignal
  lastTurnAt?: number
  onTextDelta: (delta: string) => void
  onEmit: (e: SessionEvent) => void
  onRecord?: (rec: TranscriptRecord) => void
  onConsumeSteer?: () => string | undefined
}

export type LoopTurnResult = {
  ok: boolean
  interrupted: boolean
  assistantText: string
  usage: ProviderUsage
  costUsd: number
  turns: number
  retries: number
  errorKind?: string
  errorMessage?: string
  messages: CanonicalMessage[]
}

const MAX_TRANSIENT_RETRIES = 3
const MAX_CONTINUATIONS = 2
const RAPID_REFILL_LIMIT = 6

function addUsage(acc: ProviderUsage, u: ProviderUsage): void {
  acc.inputTokens += u.inputTokens
  acc.outputTokens += u.outputTokens
  acc.cacheReadTokens += u.cacheReadTokens
  acc.cacheWriteTokens += u.cacheWriteTokens
}

export async function runTurnLoop(opts: LoopTurnInput): Promise<LoopTurnResult> {
  const startedAt = Date.now()
  const target = opts.policy.resolveTarget(opts.settings)
  const profile = getModelProfile(target.model, target.provider)
  const auth = await resolveAuthForTarget(target)
  const totalUsage = emptyUsage()
  const allToolTraces: ToolTrace[] = []
  let messages = [...opts.messages]
  let assistantText = ''
  let retries = 0
  let continuations = 0
  let emptyToolStreak = 0
  let compactedKind: 'micro' | 'full' | undefined
  let errorKind: string | undefined
  let errorMessage: string | undefined
  let turns = 0

  const useNativeWebSearch =
    opts.policy.enableWebSearch && target.webSearch !== false && profile.supportsWebSearch && target.provider === 'openai-responses'
  const allowedTools = opts.registry.list((t) => {
    if (useNativeWebSearch && t.name === 'WebSearch') return false
    return opts.policy.allowTool(t, opts.settings)
  })
  const allowedToolNames = new Set(allowedTools.map((t) => t.name))
  const providerTools = allowedTools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
  }))

  const persist = async (rec: TranscriptRecord) => {
    await opts.writer.append(rec)
    opts.onRecord?.(rec)
  }

  const doFullCompact = async (trigger: 'auto' | 'manual', focus?: string): Promise<boolean> => {
    try {
      const preTokens = estimateMessagesTokens(messages)
      const utilTarget = resolveRoleTarget(opts.settings, 'utility')
      const keptFiles = opts.toolCtx.fileState.recentPaths(8)
      const summary = await completePlainText({
        target: utilTarget,
        system: 'You summarize coding and companion sessions into accurate, compact handoff notes.',
        user: buildCompactionPrompt(messages, focus, keptFiles),
        maxOutputTokens: 1600,
        signal: opts.signal,
      })
      if (!summary) return false
      const compactedMsg: CanonicalMessage = {
        role: 'user',
        content: [{ type: 'text', text: `[Compacted conversation summary]\n${summary}` }],
      }
      const postTokens = estimateMessagesTokens([compactedMsg])
      const rec: TranscriptCompactRecord = {
        type: 'compact_boundary',
        uuid: randomUUID(),
        ts: Date.now(),
        summary,
        keptFilePaths: keptFiles,
        preTokens,
        postTokens,
        trigger,
      }
      await persist(rec)
      messages = [compactedMsg]
      compactedKind = 'full'
      opts.onEmit({ t: 'notice', kind: 'compact', text: `Compacted context (~${preTokens.toLocaleString()} -> ~${postTokens.toLocaleString()} tokens)` })
      return true
    } catch {
      return false
    }
  }

  // Idle-triggered Tier 2 microcompact before sending first call
  const idleMs = opts.lastTurnAt ? Date.now() - opts.lastTurnAt : 0
  const preMc = runMicrocompact(messages, { idleMs })
  if (preMc.applied) {
    messages = preMc.messages
    compactedKind = 'micro'
    const mcRec: TranscriptMicrocompactRecord = {
      type: 'microcompact_boundary',
      uuid: randomUUID(),
      ts: Date.now(),
      clearedToolUseIds: preMc.clearedIds,
      savedTokensEst: preMc.savedTokensEst,
    }
    await persist(mcRec)
  }

  for (let step = 0; step < opts.policy.maxTurns; step++) {
    if (opts.signal.aborted) break
    turns++

    // Pre-call Tier 2 / Tier 3 context budget check
    if (opts.policy.enableAutoCompact) {
      const est = estimateMessagesTokens(messages) + Math.ceil(opts.system.full.length / 4)
      if (est >= profile.maxTokens * AUTOCOMPACT_THRESHOLD_RATIO) {
        const mc = runMicrocompact(messages, { force: true })
        if (mc.applied) {
          messages = mc.messages
          compactedKind = 'micro'
          await persist({
            type: 'microcompact_boundary',
            uuid: randomUUID(),
            ts: Date.now(),
            clearedToolUseIds: mc.clearedIds,
            savedTokensEst: mc.savedTokensEst,
          })
        }
        const estAfterMc = estimateMessagesTokens(messages) + Math.ceil(opts.system.full.length / 4)
        if (estAfterMc >= profile.maxTokens * AUTOCOMPACT_THRESHOLD_RATIO) {
          await doFullCompact('auto')
        }
      }
    }

    const executor = new StreamingToolExecutor({
      registry: opts.registry,
      permissions: opts.permissions,
      hooks: opts.hooks,
      ctx: opts.toolCtx,
      allowedToolNames,
    })

    let stepText = ''
    let stepReasoningText = ''
    let stepReasoningOpaque: unknown
    let stopReason: StopReason = 'end_turn'
    const stepUsage = emptyUsage()
    const toolCalls: { id: string; name: string; input: Record<string, unknown> }[] = []

    let streamOk = false
    for (let attempt = 0; attempt <= MAX_TRANSIENT_RETRIES; attempt++) {
      try {
        for await (const ev of streamProvider(
          target.provider,
          {
            model: target.model,
            baseUrl: target.baseUrl,
            ...auth,
            system: opts.system,
            messages,
            tools: providerTools,
            maxOutputTokens: Math.min(opts.policy.maxOutputTokens, profile.defaultMaxOutputTokens),
            reasoningEffort: target.reasoningEffort,
            fastMode: target.fastMode,
            webSearch: opts.policy.enableWebSearch && target.webSearch !== false && profile.supportsWebSearch,
            promptCacheKey: opts.sessionId,
          },
          opts.signal,
        )) {
          if (ev.t === 'text_delta') {
            stepText += ev.text
            assistantText += ev.text
            opts.onTextDelta(ev.text)
          } else if (ev.t === 'reasoning_delta') {
            stepReasoningText += ev.text
          } else if (ev.t === 'reasoning_done') {
            if (ev.text) stepReasoningText = ev.text
            if (ev.opaque !== undefined) stepReasoningOpaque = ev.opaque
          } else if (ev.t === 'tool_call_done') {
            toolCalls.push({ id: ev.id, name: ev.name, input: ev.input })
            executor.enqueue({
              id: ev.id,
              name: ev.name,
              input: ev.input,
              malformed: ev.malformed,
              parseError: ev.parseError,
            })
          } else if (ev.t === 'usage') {
            addUsage(stepUsage, ev.usage)
          } else if (ev.t === 'done') {
            stopReason = ev.stopReason
          }
        }
        streamOk = true
        break
      } catch (e) {
        if (opts.signal.aborted || (e instanceof ProviderError && e.kind === 'aborted')) {
          const abandoned = executor.abandonAttempt()
          for (const targetUuid of abandoned) {
            await persist({
              type: 'tombstone',
              uuid: randomUUID(),
              ts: Date.now(),
              targetUuid,
              reason: 'abort',
            })
          }
          break
        }

        if (e instanceof ProviderError) {
          errorKind = e.kind
          errorMessage = e.message
          if (e.kind === 'prompt_too_long' && attempt === 0) {
            retries++
            const mc = runMicrocompact(messages, { force: true })
            if (mc.applied) messages = mc.messages
            const didCompact = await doFullCompact('auto')
            if (didCompact || mc.applied) continue
          }
          if (e.retryable && attempt < MAX_TRANSIENT_RETRIES) {
            retries++
            const delay = e.retryAfterMs ?? Math.min(8000, 1000 * Math.pow(2, attempt))
            opts.onEmit({ t: 'notice', kind: 'retry', text: `${e.kind}: retrying in ${Math.round(delay / 1000)}s…` })
            await new Promise((r) => setTimeout(r, delay))
            continue
          }
        } else {
          errorKind = 'unknown'
          errorMessage = e instanceof Error ? e.message : String(e)
        }
        executor.abandonAttempt()
        break
      }
    }

    addUsage(totalUsage, stepUsage)
    if (!streamOk) break

    // Persist assistant message & tool_use blocks
    const assistantBlocks: CanonicalContentBlock[] = []
    if (stepReasoningText || stepReasoningOpaque !== undefined) {
      assistantBlocks.push({
        type: 'reasoning',
        provider: target.provider,
        ...(stepReasoningText ? { text: stepReasoningText } : {}),
        ...(stepReasoningOpaque !== undefined ? { opaque: stepReasoningOpaque } : {}),
      })
    }
    if (stepText) assistantBlocks.push({ type: 'text', text: stepText })
    for (const tc of toolCalls) {
      assistantBlocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })
    }
    if (assistantBlocks.length) {
      messages.push({ role: 'assistant', content: assistantBlocks })
    }

    if (stepText) {
      const aRec: TranscriptAssistantRecord = {
        type: 'assistant',
        uuid: randomUUID(),
        ts: Date.now(),
        mode: opts.mode,
        text: stepText,
        ...(stepReasoningText || stepReasoningOpaque !== undefined
          ? {
              reasoning: {
                provider: target.provider,
                ...(stepReasoningText ? { text: stepReasoningText } : {}),
                ...(stepReasoningOpaque !== undefined ? { opaque: stepReasoningOpaque } : {}),
              },
            }
          : {}),
        model: target.model,
        usage: stepUsage,
      }
      await persist(aRec)
    }

    for (const tc of toolCalls) {
      const tuRec: TranscriptToolUseRecord = {
        type: 'tool_use',
        uuid: randomUUID(),
        ts: Date.now(),
        mode: opts.mode,
        id: tc.id,
        name: tc.name,
        input: tc.input,
      }
      await persist(tuRec)
    }

    // Drain any queued/running tool executions
    if (executor.hasPending()) {
      const outcomes = await executor.drain()
      const resultBlocks: CanonicalContentBlock[] = []
      let allErrors = true
      for (const o of outcomes) {
        allToolTraces.push(o.trace)
        if (!o.isError) allErrors = false
        resultBlocks.push({
          type: 'tool_result',
          toolUseId: o.id,
          name: o.name,
          output: o.output,
          isError: o.isError,
        })
        const trRec: TranscriptToolResultRecord = {
          type: 'tool_result',
          uuid: randomUUID(),
          ts: Date.now(),
          mode: opts.mode,
          id: o.id,
          name: o.name,
          output: o.output,
          isError: o.isError,
          ...(o.offloadedPath ? { offloadedPath: o.offloadedPath } : {}),
        }
        await persist(trRec)
        for (const extra of o.additionalContext) {
          resultBlocks.push({ type: 'text', text: `<hook-context>\n${extra}\n</hook-context>` })
        }
        for (const img of o.images ?? []) {
          resultBlocks.push({ type: 'image', mediaType: img.mediaType, data: img.data })
        }
      }

      // Mid-turn user steering message (Ctrl+Enter)
      const steer = opts.onConsumeSteer?.()
      if (steer) {
        resultBlocks.push({ type: 'text', text: steer })
      }
      messages.push({ role: 'user', content: resultBlocks })

      // Rapid-refill breaker: stop if repeated consecutive turns fail every tool call with no progress
      if (allErrors && !stepText.trim()) {
        emptyToolStreak++
        if (emptyToolStreak >= RAPID_REFILL_LIMIT) {
          errorKind = 'rapid_refill_breaker'
          errorMessage = 'Stopped after repeated failing tool turns without progress.'
          break
        }
      } else {
        emptyToolStreak = 0
      }
      continue
    }

    // Max output tokens continuation recovery
    if (stopReason === 'max_tokens' && continuations < MAX_CONTINUATIONS) {
      continuations++
      retries++
      messages.push({ role: 'user', content: [{ type: 'text', text: 'Continue where you left off without repeating earlier text.' }] })
      continue
    }

    // Check if user steered mid-turn
    const steer = opts.onConsumeSteer?.()
    if (steer) {
      messages.push({ role: 'user', content: [{ type: 'text', text: steer }] })
      continue
    }

    break
  }

  const costUsd = estimateCostUsd(profile, totalUsage)
  const ok = !errorKind && !opts.signal.aborted
  await recordTurnTrace({
    sessionId: opts.sessionId,
    turnId: opts.promptUuid,
    ts: startedAt,
    endedAt: Date.now(),
    durationMs: Date.now() - startedAt,
    mode: opts.mode,
    engine: 'waifufy',
    provider: target.provider,
    model: target.model,
    ok,
    interrupted: opts.signal.aborted,
    ...(errorKind ? { errorKind } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    retries,
    ...(compactedKind ? { compacted: compactedKind } : {}),
    toolCalls: allToolTraces,
    usage: {
      inputTokens: totalUsage.inputTokens,
      outputTokens: totalUsage.outputTokens,
      cacheRead: totalUsage.cacheReadTokens,
      cacheWrite: totalUsage.cacheWriteTokens,
      costUsd,
    },
  })

  return {
    ok,
    interrupted: opts.signal.aborted,
    assistantText,
    usage: totalUsage,
    costUsd,
    turns,
    retries,
    ...(errorKind ? { errorKind } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    messages,
  }
}
