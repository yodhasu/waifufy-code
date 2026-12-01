import { buildPersona } from '../../persona.ts'
import { casualSystem } from '../../casual/prompt.ts'
import type { ChatMode, Settings } from '../../protocol.ts'
import type { CapabilityCatalog, DiscoveredInstruction } from '../capabilities/catalog.ts'
import type { LoadedOverlays } from '../dreaming/overlays.ts'
import type { SystemPromptParts } from '../providers/types.ts'
import type { Notes, Tune } from '../../casual/memory.ts'
import { buildSelfHeader } from './self.ts'

export const SYSTEM_PROMPT_DYNAMIC_BOUNDARY = '__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__'

const WORK_DISCIPLINE = `## Engineering Discipline
- Read files before editing them. Make exact, minimal edits and verify changes with tests or typechecks.
- Use parallel read-only tool calls (Read, Glob, Grep) to inspect quickly.
- When using external MCP servers, call mcp_discover first to get exact tool signatures, then run chained automation scripts with mcp_run.
- When a task matches an installed skill in the index below, load it with load_skill and follow its guidance.
- Never fabricate tool outputs or claim verification you did not run.`

export function buildSystemPrompt(opts: {
  mode: ChatMode
  settings: Settings
  engine: 'waifufy' | 'claude'
  provider: string
  model: string
  cwd: string
  catalog: CapabilityCatalog
  overlays: LoadedOverlays
  tune: Tune
  notes: Notes
  nestedInstructions?: DiscoveredInstruction[]
  dynamicNote?: string
}): SystemPromptParts {
  const staticParts: string[] = []
  const selfHeader = buildSelfHeader({
    engine: opts.engine,
    mode: opts.mode,
    provider: opts.provider,
    model: opts.model,
    cwd: opts.cwd,
  })

  if (opts.mode === 'work') {
    const persona = buildPersona(opts.settings)
    if (persona.trim()) staticParts.push(persona.trim())
    staticParts.push(WORK_DISCIPLINE)
    staticParts.push(selfHeader)

    if (opts.catalog.instructions.length) {
      const inst = opts.catalog.instructions
        .map((i) => `### Instructions from ${i.path}\n\n${i.content}`)
        .join('\n\n')
      staticParts.push(`## Project & User Instructions\n\n${inst}`)
    }
  } else {
    staticParts.push(casualSystem(opts.settings, opts.tune, opts.notes, true))
    staticParts.push(selfHeader)
  }

  // Compact skills index (both modes, loaded on demand via load_skill)
  if (opts.catalog.skills.length) {
    // Prioritize project/mod/overlay skills first so local skills are never crowded out by user skills
    const priorityOrder: Record<string, number> = { project: 0, mod: 1, overlay: 2, user: 3 }
    const ordered = [...opts.catalog.skills].sort(
      (a, b) => (priorityOrder[a.source] ?? 9) - (priorityOrder[b.source] ?? 9),
    )
    const shown = ordered.slice(0, 60)
    const lines = shown.map((s) => `- \`${s.name}\`: ${s.description}`).join('\n')
    const overflow =
      ordered.length > shown.length
        ? `\n\n_(+${ordered.length - shown.length} more installed skills not listed here — call \`load_skill({ query: "keyword" })\` to search all ${ordered.length} skills by name or topic.)_`
        : ''
    staticParts.push(`## Available Skills (call load_skill(name) to load, or load_skill({ query }) to search)\n\n${lines}${overflow}`)
  }

  // Live Dreaming/Sleep runtime overlays (prompts & recipes)
  if (opts.overlays.prompts.length) {
    staticParts.push(
      `## Learned Harness Guidance\n\n${opts.overlays.prompts.map((p) => p.content.trim()).filter(Boolean).join('\n\n')}`,
    )
  }
  if (opts.overlays.recipes.length) {
    staticParts.push(
      `## Learned Tool & MCP Recipes\n\n${opts.overlays.recipes.map((r) => `### ${r.name}\n${r.content.trim()}`).join('\n\n')}`,
    )
  }

  const dynamicParts: string[] = []
  if (opts.nestedInstructions?.length) {
    dynamicParts.push(
      opts.nestedInstructions.map((i) => `### Directory Instructions (${i.path})\n\n${i.content}`).join('\n\n'),
    )
  }
  if (opts.dynamicNote?.trim()) {
    dynamicParts.push(opts.dynamicNote.trim())
  }

  const staticPrefix = staticParts.join('\n\n')
  const dynamicSuffix = dynamicParts.join('\n\n')
  const full = dynamicSuffix
    ? `${staticPrefix}\n\n${SYSTEM_PROMPT_DYNAMIC_BOUNDARY}\n\n${dynamicSuffix}`
    : staticPrefix

  return { staticPrefix, dynamicSuffix, full }
}
