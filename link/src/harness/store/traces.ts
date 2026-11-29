import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DATA_DIR } from '../../settings.ts'
import { isSessionId, resolveSessionsDir } from './transcript.ts'

export const TRACES_DIR = join(DATA_DIR, 'traces')
export const DEFAULT_MAX_RESULT_CHARS = 20_000
const HEAD_CHARS = 6_000
const TAIL_CHARS = 4_000

export type ToolTrace = {
  id: string
  name: string
  durationMs: number
  ok: boolean
  isError: boolean
  errorSummary?: string
  permissionOutcome?: string
  offloaded?: boolean
  mcpServer?: string
  mcpTool?: string
  mcpRunLatencyMs?: number
}

export type TurnTrace = {
  sessionId: string
  turnId: string
  ts: number
  endedAt: number
  durationMs: number
  mode: 'work' | 'casual'
  engine: 'waifufy' | 'claude'
  provider: string
  model: string
  ok: boolean
  interrupted: boolean
  errorKind?: string
  errorMessage?: string
  retries: number
  compacted?: 'micro' | 'full'
  toolCalls: ToolTrace[]
  usage: {
    inputTokens: number
    outputTokens: number
    cacheRead: number
    cacheWrite: number
    costUsd: number
  }
}

function resolveTracesDir(): string {
  return process.env.WC_DATA_DIR ? join(process.env.WC_DATA_DIR, 'traces') : TRACES_DIR
}

const traceQueues = new Map<string, Promise<void>>()

export function recordTurnTrace(trace: TurnTrace): Promise<void> {
  if (!isSessionId(trace.sessionId)) {
    return Promise.reject(new Error(`Invalid session id for trace: ${String(trace.sessionId)}`))
  }
  const dir = resolveTracesDir()
  const file = join(dir, `${trace.sessionId}.jsonl`)
  const prev = traceQueues.get(file) ?? Promise.resolve()
  const run = prev.then(async () => {
    try {
      await mkdir(dir, { recursive: true })
      await appendFile(file, JSON.stringify(trace) + '\n', 'utf8')
    } catch (e) {
      console.warn(`[traces] failed writing ${file}: ${e instanceof Error ? e.message : e}`)
    }
  })
  traceQueues.set(file, run.catch(() => {}))
  return run
}

export async function readSessionTraces(sessionId: string): Promise<TurnTrace[]> {
  if (!isSessionId(sessionId)) return []
  const file = join(resolveTracesDir(), `${sessionId}.jsonl`)
  if (!existsSync(file)) return []
  let raw = ''
  try {
    raw = await readFile(file, 'utf8')
  } catch {
    return []
  }
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0)
  const out: TurnTrace[] = []
  for (let i = 0; i < lines.length; i++) {
    try {
      const parsed = JSON.parse(lines[i]!) as TurnTrace
      if (parsed && typeof parsed === 'object' && typeof parsed.turnId === 'string') out.push(parsed)
    } catch {
      if (i < lines.length - 1) {
        console.warn(`[traces] ${sessionId}: skipping corrupt line ${i + 1}`)
      }
    }
  }
  return out
}

export async function listTraceSessionIds(): Promise<string[]> {
  const dir = resolveTracesDir()
  if (!existsSync(dir)) return []
  const names = await readdir(dir).catch(() => [] as string[])
  return names
    .filter((n) => n.endsWith('.jsonl'))
    .map((n) => n.slice(0, -'.jsonl'.length))
    .filter((id) => isSessionId(id))
}

export function toolResultsDir(sessionId: string): string {
  if (!isSessionId(sessionId)) throw new Error(`Invalid session id: ${String(sessionId)}`)
  return join(resolveSessionsDir(), sessionId, 'tool-results')
}

export async function offloadToolOutput(opts: {
  sessionId: string
  toolUseId: string
  toolName: string
  output: string
  maxChars?: number
}): Promise<{ text: string; offloadedPath?: string; totalChars: number }> {
  const totalChars = opts.output.length
  const maxChars = opts.maxChars ?? DEFAULT_MAX_RESULT_CHARS
  if (totalChars <= maxChars) {
    return { text: opts.output, totalChars }
  }

  const safeId = (opts.toolUseId || 'tool').replace(/[^\w-]/g, '_') || 'tool'
  const dest = join(toolResultsDir(opts.sessionId), `${safeId}.txt`)
  await mkdir(dirname(dest), { recursive: true })
  const tmp = `${dest}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await writeFile(tmp, opts.output, 'utf8')
    await rename(tmp, dest)
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {})
    throw e
  }

  const head = opts.output.slice(0, HEAD_CHARS)
  const tail = opts.output.slice(-TAIL_CHARS)
  const omitted = Math.max(0, totalChars - HEAD_CHARS - TAIL_CHARS)
  const preview = [
    `<persisted-output tool="${opts.toolName}" totalChars="${totalChars}" path="${dest}">`,
    head,
    `... (${omitted.toLocaleString('en-US')} characters omitted; full output saved to ${dest}) ...`,
    tail,
    `</persisted-output>`,
  ].join('\n')

  return { text: preview, offloadedPath: dest, totalChars }
}
