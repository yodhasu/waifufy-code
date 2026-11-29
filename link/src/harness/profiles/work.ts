import type { Settings } from '../../protocol.ts'
import { resolveRoleTarget } from '../providers/index.ts'
import type { ModePolicy } from './types.ts'

export function createWorkPolicy(): ModePolicy {
  return {
    mode: 'work',
    maxTurns: 50,
    maxOutputTokens: 16_384,
    enableAutoCompact: true,
    enableWebSearch: true,
    useInlineFeel: false,
    resolveTarget(settings: Settings) {
      return resolveRoleTarget(settings, 'work')
    },
    allowTool() {
      return true
    },
  }
}
