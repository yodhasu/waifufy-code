import { clip, describeTool, toolLabel } from '../../tools.ts'
import type { HookEntry } from '../capabilities/hooks.ts'
import { runHooks } from '../capabilities/hooks.ts'
import type { PermissionGate } from '../capabilities/permissions.ts'
import type { HarnessTool, ToolContext, ToolImageBlock, ToolRegistry, ToolResult } from '../capabilities/registry.ts'
import type { ToolTrace } from '../store/traces.ts'

export type QueuedToolCall = {
  id: string
  name: string
  input: Record<string, unknown>
  malformed?: boolean
  parseError?: string
}

export type ExecutedToolOutcome = {
  id: string
  name: string
  input: Record<string, unknown>
  output: string
  isError: boolean
  images?: ToolImageBlock[]
  offloadedPath?: string
  trace: ToolTrace
  additionalContext: string[]
}

type Slot = {
  call: QueuedToolCall
  tool?: HarnessTool
  concurrencySafe: boolean
  started: boolean
  done: boolean
  promise?: Promise<ExecutedToolOutcome>
  outcome?: ExecutedToolOutcome
}

/**
 * Mirrors Claude Code's StreamingToolExecutor:
 * - Queues tool calls as soon as their tool_use block finishes streaming.
 * - Concurrency-safe read-only calls run immediately in parallel.
 * - Non-concurrency-safe mutations run sequentially in order after prior calls drain.
 * - Supports clean abort/abandonAttempt with partial-state tracking.
 */
export class StreamingToolExecutor {
  private slots: Slot[] = []
  private registry: ToolRegistry
  private permissions: PermissionGate
  private hooks: HookEntry[]
  private ctx: ToolContext
  private allowedToolNames?: Set<string>
  private processing = false
  private abandoned = false

  constructor(opts: {
    registry: ToolRegistry
    permissions: PermissionGate
    hooks: HookEntry[]
    ctx: ToolContext
    allowedToolNames?: Set<string>
  }) {
    this.registry = opts.registry
    this.permissions = opts.permissions
    this.hooks = opts.hooks
    this.ctx = opts.ctx
    this.allowedToolNames = opts.allowedToolNames
  }

  enqueue(call: QueuedToolCall): void {
    if (this.abandoned) return
    const tool = this.registry.resolve(call.name)
    const allowed = !this.allowedToolNames || (tool && this.allowedToolNames.has(tool.name))
    const concurrencySafe = Boolean(tool && allowed && !call.malformed && tool.isConcurrencySafe(call.input))

    this.slots.push({
      call,
      tool: allowed ? tool : undefined,
      concurrencySafe,
      started: false,
      done: false,
    })
    this.pump()
  }

  private pump(): void {
    if (this.processing || this.abandoned) return
    this.processing = true
    try {
      for (let i = 0; i < this.slots.length; i++) {
        const slot = this.slots[i]!
        if (slot.done) continue
        if (slot.started) {
          // If an exclusive (non-concurrency-safe) tool is currently running, nothing behind it may start.
          if (!slot.concurrencySafe) break
          continue
        }
        // Not started yet:
        if (!slot.concurrencySafe) {
          // Must wait until all earlier slots finish before starting an exclusive tool.
          const anyPriorRunning = this.slots.slice(0, i).some((s) => !s.done)
          if (anyPriorRunning) break
          this.startSlot(slot)
          break
        }
        // Concurrency-safe tool: can start immediately unless an earlier exclusive tool hasn't finished.
        const priorExclusivePending = this.slots.slice(0, i).some((s) => !s.done && !s.concurrencySafe)
        if (priorExclusivePending) break
        this.startSlot(slot)
      }
    } finally {
      this.processing = false
    }
  }

  private startSlot(slot: Slot): void {
    slot.started = true
    slot.promise = this.executeOne(slot).then((outcome) => {
      slot.outcome = outcome
      slot.done = true
      this.pump()
      return outcome
    })
  }

  private async executeOne(slot: Slot): Promise<ExecutedToolOutcome> {
    const startedAt = Date.now()
    const { call, tool } = slot
    const canonicalName = tool?.name ?? call.name
    const additionalContext: string[] = []

    const emitStart = () =>
      this.ctx.emit({
        t: 'tool',
        id: call.id,
        name: toolLabel(canonicalName),
        detail: describeTool(canonicalName, call.input, this.ctx.cwd),
        input: JSON.stringify(call.input, null, 2),
        sub: false,
      })

    const finish = (res: ToolResult, permissionOutcome?: string): ExecutedToolOutcome => {
      const durationMs = Date.now() - startedAt
      const isError = res.isError === true
      const offloadedPath = typeof res.metadata?.offloadedPath === 'string' ? res.metadata.offloadedPath : undefined
      this.ctx.emit({ t: 'tool_done', id: call.id, ok: !isError, output: clip(res.output, 2000) })
      return {
        id: call.id,
        name: canonicalName,
        input: call.input,
        output: res.output,
        isError,
        ...(res.images?.length ? { images: res.images } : {}),
        ...(offloadedPath ? { offloadedPath } : {}),
        additionalContext,
        trace: {
          id: call.id,
          name: canonicalName,
          durationMs,
          ok: !isError,
          isError,
          ...(isError ? { errorSummary: res.output.slice(0, 240) } : {}),
          ...(permissionOutcome ? { permissionOutcome } : {}),
          ...(offloadedPath ? { offloaded: true } : {}),
          ...(typeof res.metadata?.mcpRunLatencyMs === 'number' ? { mcpRunLatencyMs: res.metadata.mcpRunLatencyMs } : {}),
        },
      }
    }

    emitStart()

    if (call.malformed) {
      return finish({
        output: `<tool_use_error>Malformed JSON arguments for ${call.name}: ${call.parseError ?? 'invalid JSON'}</tool_use_error>`,
        isError: true,
      })
    }

    if (!tool) {
      return finish({ output: this.registry.unknownToolError(call.name), isError: true })
    }

    // 1. PreToolUse hooks
    let effectiveInput = call.input
    const pre = await runHooks(this.hooks, 'PreToolUse', { tool_name: canonicalName, tool_input: effectiveInput }, this.ctx.cwd, canonicalName)
    additionalContext.push(...pre.additionalContext)
    if (pre.blocked) {
      return finish({ output: pre.reason || `Blocked by PreToolUse hook for ${canonicalName}`, isError: true }, 'hook_blocked')
    }
    if (pre.updatedInput) effectiveInput = pre.updatedInput

    // 2. Permission check (skip for mcp_run because mcp_run gates each individual mcp.<server>.<tool> call live)
    let permissionOutcome = 'allow'
    if (canonicalName !== 'mcp_run') {
      const decision = this.permissions.evaluate(canonicalName, effectiveInput, tool.isReadOnly(effectiveInput))
      if (decision.behavior === 'deny') {
        return finish({ output: decision.message, isError: true }, 'deny')
      }
      if (decision.behavior === 'ask') {
        const verdict = await this.ctx.askPermission(canonicalName, effectiveInput, decision.reason)
        if (!verdict.allow) {
          return finish({ output: verdict.message || `User denied permission for ${canonicalName}.`, isError: true }, 'user_deny')
        }
        permissionOutcome = 'user_allow'
      }
    }

    // 3. Execute tool
    let result: ToolResult
    try {
      result = await tool.run(effectiveInput, this.ctx)
    } catch (e) {
      result = { output: e instanceof Error ? e.message : String(e), isError: true }
    }

    // 4. PostToolUse hooks
    const post = await runHooks(
      this.hooks,
      'PostToolUse',
      { tool_name: canonicalName, tool_input: effectiveInput, tool_response: { output: result.output, isError: result.isError === true } },
      this.ctx.cwd,
      canonicalName,
    )
    additionalContext.push(...post.additionalContext)

    return finish(result, permissionOutcome)
  }

  async drain(): Promise<ExecutedToolOutcome[]> {
    this.pump()
    const out: ExecutedToolOutcome[] = []
    for (const slot of this.slots) {
      if (!slot.promise) {
        this.pump()
      }
      if (slot.promise) {
        out.push(await slot.promise)
      }
    }
    return out
  }

  abandonAttempt(): string[] {
    this.abandoned = true
    return this.slots.map((s) => s.call.id)
  }

  hasPending(): boolean {
    return this.slots.length > 0
  }
}
