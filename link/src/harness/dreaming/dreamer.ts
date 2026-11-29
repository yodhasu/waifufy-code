import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DreamArtifact, DreamCategory, DreamPatch, DreamTraceRef, Settings } from '../../protocol.ts'
import { completePlainText, resolveRoleTarget } from '../providers/index.ts'
import { listTraceSessionIds, readSessionTraces, type TurnTrace } from '../store/traces.ts'
import { resolveDreamsDir } from './isolation.ts'
import { validateOverlayTargetPath } from './overlays.ts'

const SLOW_SCRIPT_MS = 5_000

const DREAMER_SYSTEM = `You are a neutral, persona-free AI harness auditor.
You inspect raw execution traces (failed commands, retries, slow or ineffective mcp_run scripts, tool errors) and propose ONE focused, safe live runtime overlay patch under harness-overlays/.
Never propose edits to app source code. Valid targetPath values are ONLY:
- prompts/<name>.md
- recipes/<name>.md
- skills/<name>/SKILL.md
- rules.json

Respond with valid JSON ONLY:
{
  "needed": true,
  "category": "prompt" | "recipe" | "skill" | "rule",
  "summary": "short 1-sentence summary",
  "rootCause": "concise root cause from the trace",
  "targetPath": "recipes/example.md",
  "op": "upsert" | "append",
  "content": "exact overlay content"
}
If traces show no actionable failure or inefficiency, return {"needed": false}.`

type AuditedIndex = { turnIds: string[] }

async function loadAudited(dreamsDir: string): Promise<Set<string>> {
  const file = join(dreamsDir, 'audited.json')
  if (!existsSync(file)) return new Set()
  try {
    const raw = JSON.parse(await readFile(file, 'utf8')) as Partial<AuditedIndex>
    return new Set(Array.isArray(raw.turnIds) ? raw.turnIds.filter((x): x is string => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

async function saveAudited(dreamsDir: string, audited: Set<string>): Promise<void> {
  await mkdir(dreamsDir, { recursive: true })
  const file = join(dreamsDir, 'audited.json')
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(tmp, JSON.stringify({ turnIds: [...audited].slice(-5000) }, null, 2) + '\n', 'utf8')
  await rename(tmp, file)
}

function isActionableTrace(t: TurnTrace): boolean {
  if (!t.ok && !t.interrupted) return true
  if (t.retries > 0) return true
  for (const tc of t.toolCalls) {
    if (tc.isError) return true
    if ((tc.mcpRunLatencyMs ?? 0) >= SLOW_SCRIPT_MS) return true
    if (tc.durationMs >= 15_000) return true
  }
  return false
}

function buildDeterministicDream(issues: TurnTrace[]): DreamArtifact {
  const first = issues[0]!
  const badTool = first.toolCalls.find((c) => c.isError || (c.mcpRunLatencyMs ?? 0) >= SLOW_SCRIPT_MS)
  const slug = (badTool?.name || first.errorKind || 'harness').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24) || 'general'
  const id = `dream-${Date.now()}-${randomUUID().slice(0, 6)}`
  const refs: DreamTraceRef[] = issues.slice(0, 5).map((t) => ({
    sessionId: t.sessionId,
    turnId: t.turnId,
    ...(badTool?.name ? { toolName: badTool.name } : {}),
  }))
  const evidence = issues
    .slice(0, 5)
    .map((t) => {
      const errs = t.toolCalls.filter((c) => c.isError).map((c) => `${c.name}: ${c.errorSummary ?? 'error'}`)
      const slow = t.toolCalls.filter((c) => (c.mcpRunLatencyMs ?? 0) >= SLOW_SCRIPT_MS).map((c) => `${c.name} (${c.mcpRunLatencyMs}ms)`)
      return `turn ${t.turnId} (${t.mode}): ok=${t.ok}, retries=${t.retries}, errs=[${errs.join('; ')}], slow=[${slow.join('; ')}]`
    })
    .join('\n')

  const isSlowMcp = badTool && (badTool.mcpRunLatencyMs ?? 0) >= SLOW_SCRIPT_MS
  const category: DreamCategory = isSlowMcp ? 'recipe' : 'prompt'
  const targetPath = isSlowMcp ? `recipes/mcp-${slug}.md` : `prompts/guard-${slug}.md`
  const content = isSlowMcp
    ? `# Optimized MCP Pattern (${badTool.name})\n- Batch independent MCP calls with Promise.all inside a single mcp_run script.\n- Filter large responses inside the sandbox before returning.\n`
    : `# Harness Guard (${badTool?.name || first.errorKind || 'general'})\n- Verify preconditions before calling ${badTool?.name || 'tools'} to avoid repeated errors: ${badTool?.errorSummary || first.errorMessage || 'tool failure'}.\n`

  return {
    id,
    createdAt: Date.now(),
    status: 'pending',
    traceRefs: refs,
    category,
    summary: isSlowMcp
      ? `Optimize slow ${badTool.name} script (${badTool.mcpRunLatencyMs}ms)`
      : `Prevent recurring ${badTool?.name || first.errorKind || 'turn'} failure`,
    rootCause: badTool?.errorSummary || first.errorMessage || 'Elevated latency or retries observed in execution trace.',
    evidence,
    patch: { targetPath, op: 'upsert', content },
  }
}

export async function runDreamer(opts: {
  settings: Settings
  dreamsDir?: string
  useModel?: boolean
  signal?: AbortSignal
}): Promise<DreamArtifact[]> {
  const dreamsDir = resolveDreamsDir(opts.dreamsDir)
  const pendingDir = join(dreamsDir, 'pending')
  await mkdir(pendingDir, { recursive: true })

  const audited = await loadAudited(dreamsDir)
  const sessionIds = await listTraceSessionIds()
  const actionable: TurnTrace[] = []
  const newlySeen: string[] = []

  for (const sid of sessionIds) {
    const traces = await readSessionTraces(sid)
    for (const t of traces) {
      if (audited.has(t.turnId)) continue
      newlySeen.push(t.turnId)
      if (isActionableTrace(t)) actionable.push(t)
    }
  }

  for (const id of newlySeen) audited.add(id)
  if (newlySeen.length) await saveAudited(dreamsDir, audited)
  if (!actionable.length) return []

  let artifact: DreamArtifact | undefined
  if (opts.useModel !== false) {
    try {
      const target = resolveRoleTarget(opts.settings, 'utility')
      const digest = JSON.stringify(actionable.slice(0, 6), null, 2).slice(0, 12_000)
      const raw = await completePlainText({
        target,
        system: DREAMER_SYSTEM,
        user: `Audit these execution traces:\n${digest}`,
        maxOutputTokens: 900,
        signal: opts.signal,
      })
      const jsonMatch = /\{[\s\S]*\}/.exec(raw)
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>
        if (parsed.needed === false) return []
        const targetPath = typeof parsed.targetPath === 'string' ? parsed.targetPath : ''
        const content = typeof parsed.content === 'string' ? parsed.content : ''
        if (targetPath && content) {
          validateOverlayTargetPath(targetPath)
          const category: DreamCategory =
            parsed.category === 'recipe' || parsed.category === 'skill' || parsed.category === 'rule'
              ? parsed.category
              : 'prompt'
          const op: DreamPatch['op'] = parsed.op === 'append' ? 'append' : 'upsert'
          artifact = {
            id: `dream-${Date.now()}-${randomUUID().slice(0, 6)}`,
            createdAt: Date.now(),
            status: 'pending',
            traceRefs: actionable.slice(0, 5).map((t) => ({ sessionId: t.sessionId, turnId: t.turnId })),
            category,
            summary: String(parsed.summary || 'Harness improvement from trace audit').slice(0, 200),
            rootCause: String(parsed.rootCause || 'Observed failure or inefficiency in trace').slice(0, 400),
            evidence: actionable.slice(0, 3).map((t) => `${t.sessionId}/${t.turnId} (ok=${t.ok}, retries=${t.retries})`).join('\n'),
            patch: { targetPath, op, content },
          }
        }
      }
    } catch {
      // Fall back to deterministic auditor when offline or model unavailable
    }
  }

  artifact ??= buildDeterministicDream(actionable)
  const outPath = join(pendingDir, `${artifact.id}.json`)
  const tmp = `${outPath}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(artifact, null, 2) + '\n', 'utf8')
  await rename(tmp, outPath)
  return [artifact]
}
