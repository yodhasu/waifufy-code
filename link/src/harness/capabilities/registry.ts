import type { BgTask, Question, SessionEvent, Settings } from '../../protocol.ts'
import type { ProviderToolDef } from '../providers/types.ts'
import type { ReadFileState, SnapshotData } from './file-state.ts'

export type ToolImageBlock = {
  mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
  data: string
}

export type ToolResult = {
  output: string
  isError?: boolean
  images?: ToolImageBlock[]
  metadata?: Record<string, unknown>
}

export type ToolContext = {
  sessionId: string
  promptUuid: string
  cwd: string
  mode: 'work' | 'casual'
  settings: Settings
  signal: AbortSignal
  fileState: ReadFileState
  emit: (e: SessionEvent) => void
  onSnapshot: (snap: SnapshotData) => Promise<void>
  onDirectoryTouched?: (dir: string) => void
  askPermission: (toolName: string, input: Record<string, unknown>, reason: string) => Promise<{ allow: boolean; message?: string }>
  askQuestion: (questions: Question[]) => Promise<Record<string, string>>
  registerBgTask: (task: BgTask, stop: () => Promise<void> | void) => void
  updateBgTask: (id: string, patch: Partial<BgTask>) => void
  runSubagent?: (opts: { prompt: string; description: string; subagentType: string; readOnly: boolean; signal: AbortSignal }) => Promise<string>
  selfInspect?: (action: string, query?: string) => Promise<string>
}

export interface HarnessTool<TInput = Record<string, unknown>> {
  readonly name: string
  readonly aliases?: readonly string[]
  readonly description: string
  readonly inputSchema: Record<string, unknown>
  isConcurrencySafe(input: TInput): boolean
  isReadOnly(input: TInput): boolean
  isDestructive(input: TInput): boolean
  readonly skipAggregateBudget?: boolean
  run(input: TInput, ctx: ToolContext): Promise<ToolResult>
}

function editDistance(a: string, b: string): number {
  const al = a.length
  const bl = b.length
  const dp = Array.from({ length: al + 1 }, () => new Array<number>(bl + 1).fill(0))
  for (let i = 0; i <= al; i++) dp[i]![0] = i
  for (let j = 0; j <= bl; j++) dp[0]![j] = j
  for (let i = 1; i <= al; i++) {
    for (let j = 1; j <= bl; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + cost)
    }
  }
  return dp[al]![bl]!
}

export class ToolRegistry {
  private byName = new Map<string, HarnessTool>()
  private aliases = new Map<string, string>()

  register(tool: HarnessTool): void {
    this.byName.set(tool.name, tool)
    if (tool.aliases) {
      for (const a of tool.aliases) {
        this.aliases.set(a.toLowerCase(), tool.name)
      }
    }
  }

  unregister(name: string): void {
    const existing = this.byName.get(name)
    if (!existing) return
    this.byName.delete(name)
    if (existing.aliases) {
      for (const a of existing.aliases) {
        if (this.aliases.get(a.toLowerCase()) === name) this.aliases.delete(a.toLowerCase())
      }
    }
  }

  resolve(name: string): HarnessTool | undefined {
    const direct = this.byName.get(name)
    if (direct) return direct
    const aliased = this.aliases.get(name.toLowerCase())
    if (aliased) return this.byName.get(aliased)
    for (const [k, v] of this.byName) {
      if (k.toLowerCase() === name.toLowerCase()) return v
    }
    return undefined
  }

  list(filter?: (t: HarnessTool) => boolean): HarnessTool[] {
    const all = [...this.byName.values()]
    return filter ? all.filter(filter) : all
  }

  toProviderDefs(filter?: (t: HarnessTool) => boolean): ProviderToolDef[] {
    return this.list(filter).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }))
  }

  unknownToolError(name: string): string {
    const lower = name.toLowerCase()
    const scored = [...this.byName.keys()]
      .map((k) => ({ k, d: editDistance(lower, k.toLowerCase()) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, 3)
      .filter((x) => x.d <= Math.max(4, Math.floor(name.length / 2)))
      .map((x) => x.k)
    const hint = scored.length ? ` Did you mean: ${scored.join(', ')}?` : ` Available tools: ${[...this.byName.keys()].join(', ')}.`
    return `<tool_use_error>Error: No such tool available: ${name}.${hint}</tool_use_error>`
  }
}
