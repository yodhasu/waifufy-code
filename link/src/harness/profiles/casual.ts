import type { Settings } from '../../protocol.ts'
import { parseFeel, type Appraisal } from '../../casual/engine.ts'
import { completePlainText, resolveRoleTarget } from '../providers/index.ts'
import type { HarnessTool } from '../capabilities/registry.ts'
import type { ModePolicy } from './types.ts'

const CASUAL_MUTATING_CODE_TOOLS = new Set(['Write', 'Edit', 'NotebookEdit', 'Agent'])

export function createCasualPolicy(): ModePolicy {
  return {
    mode: 'casual',
    maxTurns: 4,
    maxOutputTokens: 900,
    enableAutoCompact: false,
    enableWebSearch: false,
    useInlineFeel: false,
    resolveTarget(settings: Settings) {
      return resolveRoleTarget(settings, 'casual')
    },
    allowTool(tool: HarnessTool, settings: Settings) {
      if (CASUAL_MUTATING_CODE_TOOLS.has(tool.name)) return false
      if (tool.name === 'Bash' && !settings.harness.casual.optInBash) return false
      return true
    },
  }
}

const APPRAISAL_SYSTEM = `You are a tiny emotional appraisal classifier for a visual-novel companion.
Given the user's message and the companion's reply, output ONLY one XML tag and nothing else:
<feel joy=0 sadness=0 anger=0 surprise=0 fear=0 sure=0.8 work=0/>
Values are -1..1 (use negative only when soothing an existing feeling). Set work=1 ONLY if the user is explicitly asking to code, edit files, debug, deploy, or run engineering tasks.`

/**
 * Async post-turn emotional & work-intent appraisal on the utility model (zero first-token latency,
 * zero XML leakage into dialogue, works reliably across any chat model).
 */
export async function runAsyncAppraisal(opts: {
  settings: Settings
  userText: string
  assistantText: string
  signal?: AbortSignal
}): Promise<Appraisal | undefined> {
  try {
    const target = resolveRoleTarget(opts.settings, 'utility')
    const raw = await completePlainText({
      target,
      system: APPRAISAL_SYSTEM,
      user: `User: ${opts.userText.slice(0, 600)}\nCompanion: ${opts.assistantText.slice(0, 600)}`,
      maxOutputTokens: 80,
      signal: opts.signal,
    })
    const m = /<feel\s+([^>]+?)\/?>/i.exec(raw)
    if (!m) return undefined
    return parseFeel(m[1]!)
  } catch {
    return undefined
  }
}
