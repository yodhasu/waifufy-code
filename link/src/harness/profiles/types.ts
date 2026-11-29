import type { ChatMode, HarnessRoleTarget, Settings } from '../../protocol.ts'
import type { HarnessTool } from '../capabilities/registry.ts'

export interface ModePolicy {
  readonly mode: ChatMode
  readonly maxTurns: number
  readonly maxOutputTokens: number
  readonly enableAutoCompact: boolean
  readonly enableWebSearch: boolean
  readonly useInlineFeel: boolean
  resolveTarget(settings: Settings): HarnessRoleTarget
  allowTool(tool: HarnessTool, settings: Settings): boolean
}
