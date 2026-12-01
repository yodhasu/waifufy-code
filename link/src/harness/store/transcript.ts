import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { AFFECTION_TAGS, CONTEXT_TAG, OFFER_TAGS } from '../../affection.ts'
import { casualBlock, parseCasual } from '../../casual/block.ts'
import { EMOTIONS, type HistoryEntry, type Image, type ProviderKind, type RewindPoint } from '../../protocol.ts'
import { DATA_DIR } from '../../settings.ts'
import { clip, describeTool, toolLabel, toolOutput } from '../../tools.ts'
import { sanitizeMessagesForProvider, type CanonicalContentBlock, type CanonicalMessage, type ProviderUsage } from '../providers/types.ts'

export const SESSIONS_DIR = join(DATA_DIR, 'sessions')
export const ID_RE = /^[\w-]{1,80}$/

const HISTORY_LIMIT = 300
const COMPACTED = 'Conversation compacted. Earlier lines are summarized.'
const INTERRUPTED = 'Interrupted.'
const NO_RESPONSE = 'No response requested.'
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g
const HARNESS_TAGS = ['task-notification', 'agent-message', 'user-prompt-submit-hook', 'artifact-content-authored-by-others']
const HIDDEN = new RegExp(`<(system-reminder|local-command-caveat|${CONTEXT_TAG})>[\\s\\S]*?</\\1>\\s*`, 'g')

const TAG_WORDS = [...EMOTIONS, ...Object.keys(AFFECTION_TAGS), ...OFFER_TAGS].map((w) => w.replace(/[+?-]/g, '\\$&'))
const TAGS = new RegExp(`[ \\t]*\\[(?:${TAG_WORDS.join('|')})\\][ \\t]*`, 'gi')
const VOICE_LINES = /[ \t]*<ja>[\s\S]*?<\/ja>/g

export function stripDisplayTags(text: string): string {
  return text.replace(VOICE_LINES, '').replace(TAGS, (m: string, at: number, s: string) => {
    const before = s[at - 1]
    const after = s[at + m.length]
    return before && after && !/\s/.test(before) && !/[\s.,!?;:…)]/.test(after) ? ' ' : ''
  })
}

export function resolveSessionsDir(): string {
  return process.env.WC_DATA_DIR ? join(process.env.WC_DATA_DIR, 'sessions') : SESSIONS_DIR
}

export const isSessionId = (id: unknown): id is string => typeof id === 'string' && ID_RE.test(id)

export function transcriptPath(id: string): string {
  if (!isSessionId(id)) throw new Error(`Invalid session id: ${String(id)}`)
  return join(resolveSessionsDir(), `${id}.jsonl`)
}

export const hasTranscript = (id: string): boolean => isSessionId(id) && existsSync(transcriptPath(id))

// ---------------------------------------------------------------- canonical record union

export type TranscriptMetaRecord = {
  type: 'meta'
  uuid: string
  ts: number
  sessionId: string
  cwd: string
  cardId?: string
  engine: 'waifufy' | 'claude'
  title?: string
  createdAt: number
  gitBranch?: string
}

export type TranscriptUserRecord = {
  type: 'user'
  uuid: string
  ts: number
  mode: 'work' | 'casual'
  text: string
  images?: Image[]
  shell?: boolean
}

export type TranscriptAssistantRecord = {
  type: 'assistant'
  uuid: string
  ts: number
  mode: 'work' | 'casual'
  text: string
  reasoning?: { provider: ProviderKind; text?: string; opaque?: unknown }
  model?: string
  usage?: ProviderUsage
  synthetic?: boolean
}

export type TranscriptToolUseRecord = {
  type: 'tool_use'
  uuid: string
  ts: number
  mode: 'work' | 'casual'
  id: string
  name: string
  input: Record<string, unknown>
  sub?: boolean
  parentToolUseId?: string
}

export type TranscriptToolResultRecord = {
  type: 'tool_result'
  uuid: string
  ts: number
  mode: 'work' | 'casual'
  id: string
  name: string
  output: string
  isError: boolean
  offloadedPath?: string
  sub?: boolean
  parentToolUseId?: string
}

export type TranscriptFileSnapshotRecord = {
  type: 'file_snapshot'
  uuid: string
  ts: number
  promptUuid: string
  filePath: string
  existed: boolean
  contentBase64?: string
  hash?: string
}

export type TranscriptMicrocompactRecord = {
  type: 'microcompact_boundary'
  uuid: string
  ts: number
  clearedToolUseIds: string[]
  savedTokensEst: number
}

export type TranscriptCompactRecord = {
  type: 'compact_boundary'
  uuid: string
  ts: number
  summary: string
  logicalParentUuid?: string
  keptFilePaths: string[]
  preTokens?: number
  postTokens?: number
  trigger?: 'auto' | 'manual'
}

export type TranscriptModeSwitchRecord = {
  type: 'mode_switch'
  uuid: string
  ts: number
  from: 'work' | 'casual'
  to: 'work' | 'casual'
}

export type TranscriptTombstoneRecord = {
  type: 'tombstone'
  uuid: string
  ts: number
  targetUuid: string
  reason: 'abort' | 'stream_error' | 'rewind'
}

export type TranscriptRecord =
  | TranscriptMetaRecord
  | TranscriptUserRecord
  | TranscriptAssistantRecord
  | TranscriptToolUseRecord
  | TranscriptToolResultRecord
  | TranscriptFileSnapshotRecord
  | TranscriptMicrocompactRecord
  | TranscriptCompactRecord
  | TranscriptModeSwitchRecord
  | TranscriptTombstoneRecord

// ---------------------------------------------------------------- writer & reader

const writerChains = new Map<string, Promise<void>>()

export class TranscriptWriter {
  readonly sessionId: string
  readonly filePath: string
  private chain: Promise<void>

  constructor(sessionId: string) {
    this.sessionId = sessionId
    this.filePath = transcriptPath(sessionId)
    this.chain = writerChains.get(this.filePath) ?? Promise.resolve()
  }

  append(record: TranscriptRecord): Promise<void> {
    return this.appendBatch([record])
  }

  appendBatch(records: TranscriptRecord[]): Promise<void> {
    if (records.length === 0) return this.chain
    const payload = records.map((r) => JSON.stringify(r)).join('\n') + '\n'
    const run = (writerChains.get(this.filePath) ?? this.chain).then(async () => {
      await mkdir(dirname(this.filePath), { recursive: true })
      await appendFile(this.filePath, payload, 'utf8')
    })
    this.chain = run.catch(() => {})
    writerChains.set(this.filePath, this.chain)
    return run
  }

  flush(): Promise<void> {
    return this.chain
  }
}

export async function readTranscript(
  id: string,
  opts?: { upTo?: string; includeTombstoned?: boolean },
): Promise<{ records: TranscriptRecord[]; active: TranscriptRecord[]; meta?: TranscriptMetaRecord }> {
  const file = transcriptPath(id)
  let raw = ''
  try {
    raw = await readFile(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      return { records: [], active: [] }
    }
    throw e
  }

  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0)
  const records: TranscriptRecord[] = []
  for (let i = 0; i < lines.length; i++) {
    try {
      const parsed = JSON.parse(lines[i]!) as TranscriptRecord
      if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string' && typeof parsed.uuid === 'string') {
        records.push(parsed)
      }
    } catch {
      if (i < lines.length - 1) {
        console.warn(`[transcript] ${id}: skipping corrupt line ${i + 1}`)
      }
      // Trailing incomplete line (mid-write crash) is tolerated silently.
    }
  }

  const tombstoned = new Set<string>()
  for (const r of records) {
    if (r.type === 'tombstone' && r.targetUuid) tombstoned.add(r.targetUuid)
  }

  let active = records.filter((r) => r.type !== 'tombstone' && !tombstoned.has(r.uuid))
  if (opts?.upTo) {
    const idx = active.findIndex((r) => r.uuid === opts.upTo)
    if (idx >= 0) active = active.slice(0, idx + 1)
  }

  let meta: TranscriptMetaRecord | undefined
  for (const r of active) {
    if (r.type === 'meta') {
      meta = meta ? { ...meta, ...r } : { ...r }
    }
  }

  return {
    records: opts?.includeTombstoned ? records : active,
    active,
    ...(meta ? { meta } : {}),
  }
}

export async function getTranscriptInfo(id: string): Promise<
  | {
      sessionId: string
      cwd: string
      title?: string
      gitBranch?: string
      createdAt: number
      lastModified: number
    }
  | undefined
> {
  if (!hasTranscript(id)) return undefined
  const file = transcriptPath(id)
  const [st, { active, meta }] = await Promise.all([stat(file), readTranscript(id)])
  const firstUser = active.find((r): r is TranscriptUserRecord => r.type === 'user' && !r.shell && r.text.trim().length > 0)
  const title = meta?.title || firstUser?.text.trim()
  return {
    sessionId: id,
    cwd: meta?.cwd ?? '',
    ...(title ? { title } : {}),
    ...(meta?.gitBranch ? { gitBranch: meta.gitBranch } : {}),
    createdAt: meta?.createdAt ?? active[0]?.ts ?? Math.round(st.birthtimeMs || st.mtimeMs),
    lastModified: Math.round(st.mtimeMs),
  }
}

export async function updateTranscriptMeta(
  id: string,
  patch: Partial<Pick<TranscriptMetaRecord, 'title' | 'cwd' | 'cardId' | 'gitBranch'>>,
): Promise<void> {
  const { meta } = await readTranscript(id)
  const next: TranscriptMetaRecord = {
    type: 'meta',
    uuid: randomUUID(),
    ts: Date.now(),
    sessionId: id,
    cwd: patch.cwd ?? meta?.cwd ?? '',
    engine: meta?.engine ?? 'waifufy',
    createdAt: meta?.createdAt ?? Date.now(),
    ...(meta?.cardId ? { cardId: meta.cardId } : {}),
    ...(meta?.title ? { title: meta.title } : {}),
    ...(meta?.gitBranch ? { gitBranch: meta.gitBranch } : {}),
    ...patch,
  }
  const writer = new TranscriptWriter(id)
  await writer.append(next)
}

export async function tombstoneAfter(id: string, upToUuid: string | undefined, reason: 'rewind' = 'rewind'): Promise<string[]> {
  const { active } = await readTranscript(id)
  let cutIndex = -1
  if (upToUuid !== undefined) {
    cutIndex = active.findIndex((r) => r.uuid === upToUuid)
    if (cutIndex === -1) return []
  }
  const targets = active.slice(cutIndex + 1).filter((r) => r.type !== 'meta')
  if (targets.length === 0) return []
  const now = Date.now()
  const tombstones: TranscriptTombstoneRecord[] = targets.map((t, i) => ({
    type: 'tombstone',
    uuid: randomUUID(),
    ts: now + i,
    targetUuid: t.uuid,
    reason,
  }))
  const writer = new TranscriptWriter(id)
  await writer.appendBatch(tombstones)
  return targets.map((t) => t.uuid)
}

// ---------------------------------------------------------------- rewind support

const CONVERSATION_TYPES = new Set<TranscriptRecord['type']>(['user', 'assistant', 'tool_use', 'tool_result', 'compact_boundary'])

export async function rewindPoints(id: string): Promise<RewindPoint[]> {
  const { active } = await readTranscript(id)
  const points: RewindPoint[] = []
  let before: string | undefined
  for (const r of active) {
    if (r.type === 'user' && !r.shell && r.text.trim()) {
      points.push({ uuid: r.uuid, text: r.text.trim(), ...(before ? { before } : {}) })
    }
    if (CONVERSATION_TYPES.has(r.type)) {
      before = r.uuid
    }
  }
  return points.reverse()
}

export type RewindFilesResult = {
  canRewind: boolean
  error?: string
  filesChanged?: string[]
  insertions?: number
  deletions?: number
  skippedLinks?: number
}

function countLines(buf: Buffer): number {
  if (buf.length === 0) return 0
  let lines = 1
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) lines++
  }
  return lines
}

function diffLineStats(current: Buffer | undefined, target: Buffer | undefined): { insertions: number; deletions: number } {
  if (!current && !target) return { insertions: 0, deletions: 0 }
  if (!current) return { insertions: countLines(target!), deletions: 0 }
  if (!target) return { insertions: 0, deletions: countLines(current) }
  if (current.includes(0) || target.includes(0)) return { insertions: 1, deletions: 1 }

  const curLines = current.toString('utf8').split(/\r?\n/)
  const tgtLines = target.toString('utf8').split(/\r?\n/)
  const curCounts = new Map<string, number>()
  for (const l of curLines) curCounts.set(l, (curCounts.get(l) ?? 0) + 1)

  let matched = 0
  for (const l of tgtLines) {
    const n = curCounts.get(l) ?? 0
    if (n > 0) {
      matched++
      curCounts.set(l, n - 1)
    }
  }
  return {
    insertions: Math.max(0, tgtLines.length - matched),
    deletions: Math.max(0, curLines.length - matched),
  }
}

export async function rewindFiles(
  id: string,
  promptUuid: string,
  opts?: { dryRun?: boolean },
): Promise<RewindFilesResult> {
  const { active } = await readTranscript(id)
  const promptIdx = active.findIndex((r) => r.type === 'user' && r.uuid === promptUuid)
  if (promptIdx === -1) {
    return { canRewind: false, error: 'Checkpoint not found in transcript.' }
  }

  // First snapshot per path from promptIdx onward captures the exact pre-change state.
  const snapshots = new Map<string, TranscriptFileSnapshotRecord>()
  for (const r of active.slice(promptIdx)) {
    if (r.type !== 'file_snapshot') continue
    const resolved = resolve(r.filePath)
    const mapKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    if (!snapshots.has(mapKey)) {
      snapshots.set(mapKey, { ...r, filePath: resolved })
    }
  }

  const filesChanged: string[] = []
  let insertions = 0
  let deletions = 0
  let skippedLinks = 0

  for (const snap of snapshots.values()) {
    let existsNow = false
    try {
      const st = await lstat(snap.filePath)
      if (st.isSymbolicLink()) {
        skippedLinks++
        continue
      }
      existsNow = true
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }

    const currentBytes = existsNow ? await readFile(snap.filePath) : undefined
    const targetBytes = snap.existed ? Buffer.from(snap.contentBase64 ?? '', 'base64') : undefined

    if (!snap.existed) {
      if (!existsNow) continue
      const stats = diffLineStats(currentBytes, undefined)
      insertions += stats.insertions
      deletions += stats.deletions
      filesChanged.push(snap.filePath)
      if (!opts?.dryRun) {
        await rm(snap.filePath, { force: true })
      }
      continue
    }

    if (currentBytes && targetBytes && Buffer.compare(currentBytes, targetBytes) === 0) {
      continue
    }

    const stats = diffLineStats(currentBytes, targetBytes)
    insertions += stats.insertions
    deletions += stats.deletions
    filesChanged.push(snap.filePath)

    if (!opts?.dryRun && targetBytes !== undefined) {
      await mkdir(dirname(snap.filePath), { recursive: true })
      const tmp = `${snap.filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
      try {
        await writeFile(tmp, targetBytes)
        await rename(tmp, snap.filePath)
      } catch (e) {
        await rm(tmp, { force: true }).catch(() => {})
        throw e
      }
    }
  }

  return {
    canRewind: true,
    filesChanged,
    insertions,
    deletions,
    ...(skippedLinks > 0 ? { skippedLinks } : {}),
  }
}

// ---------------------------------------------------------------- conversion helpers

export function toHistoryEntries(
  records: TranscriptRecord[],
  cwd: string,
  opts?: { contextOnly?: boolean; upTo?: string; limit?: number },
): HistoryEntry[] {
  const tombstoned = new Set<string>()
  for (const r of records) {
    if (r.type === 'tombstone' && r.targetUuid) tombstoned.add(r.targetUuid)
  }

  let active = records.filter((r) => r.type !== 'tombstone' && !tombstoned.has(r.uuid))
  if (opts?.upTo) {
    const idx = active.findIndex((r) => r.uuid === opts.upTo)
    if (idx >= 0) active = active.slice(0, idx + 1)
  }

  const out: HistoryEntry[] = []
  const tools = new Map<string, Extract<HistoryEntry, { who: 'tool' }>>()
  const push = (e: HistoryEntry) => {
    const last = out.at(-1)
    if (e.who === 'char' && last?.who === 'char' && last.mode === e.mode) {
      last.text = `${last.text}\n\n${e.text}`
    } else {
      out.push(e)
    }
  }

  let startIdx = 0
  if (opts?.contextOnly) {
    for (let i = active.length - 1; i >= 0; i--) {
      const r = active[i]!
      if (r.type === 'compact_boundary') {
        if (r.summary.trim()) push({ who: 'user', text: r.summary.trim(), mode: 'casual' })
        else push({ who: 'system', text: COMPACTED })
        startIdx = i + 1
        break
      }
    }
  }

  for (const r of active.slice(startIdx)) {
    if (r.type === 'compact_boundary') {
      push({ who: 'system', text: COMPACTED })
    } else if (r.type === 'user') {
      const text = r.text.replace(HIDDEN, '').trim()
      if (r.shell) {
        if (text) push({ who: 'user', text: `!${text}` })
        continue
      }
      if (!text && !r.images?.length) continue
      const imgNote = r.images?.length ? (r.images.length === 1 ? '[image]' : `[${r.images.length} images]`) : ''
      const fullText = [text, imgNote].filter(Boolean).join(' ')
      if (fullText) {
        push({ who: 'user', text: fullText, ...(r.mode === 'casual' ? { mode: 'casual' } : {}) })
      }
    } else if (r.type === 'assistant') {
      if (r.synthetic) {
        const clean = r.text.trim()
        if (clean && clean !== NO_RESPONSE) push({ who: 'system', text: clean })
        continue
      }
      const clean = stripDisplayTags(r.text).trim()
      if (clean) {
        push({ who: 'char', text: clean, ...(r.mode === 'casual' ? { mode: 'casual' } : {}) })
      }
    } else if (r.type === 'tool_use') {
      if (r.sub) continue
      const entry: Extract<HistoryEntry, { who: 'tool' }> = {
        who: 'tool',
        name: toolLabel(r.name),
        detail: describeTool(r.name, r.input, cwd),
      }
      tools.set(r.id, entry)
      push(entry)
    } else if (r.type === 'tool_result') {
      const entry = tools.get(r.id)
      if (entry) {
        entry.output = clip(r.output)
        entry.ok = !r.isError
      }
    }
  }

  if (opts?.contextOnly) return out
  const limit = opts?.limit ?? HISTORY_LIMIT
  return Number.isFinite(limit) ? out.slice(-limit) : out
}

export function toCanonicalMessages(records: TranscriptRecord[], targetProvider: ProviderKind): CanonicalMessage[] {
  const tombstoned = new Set<string>()
  for (const r of records) {
    if (r.type === 'tombstone' && r.targetUuid) tombstoned.add(r.targetUuid)
  }
  const active = records.filter((r) => r.type !== 'tombstone' && !tombstoned.has(r.uuid))

  let startIdx = 0
  const out: CanonicalMessage[] = []
  for (let i = active.length - 1; i >= 0; i--) {
    const r = active[i]!
    if (r.type === 'compact_boundary') {
      if (r.summary.trim()) {
        out.push({ role: 'user', content: [{ type: 'text', text: r.summary.trim() }] })
      }
      startIdx = i + 1
      break
    }
  }

  const slice = active.slice(startIdx)
  const clearedIds = new Set<string>()
  for (const r of slice) {
    if (r.type === 'microcompact_boundary') {
      for (const tid of r.clearedToolUseIds) clearedIds.add(tid)
    }
  }

  const pushMsg = (role: 'user' | 'assistant', blocks: CanonicalContentBlock[]) => {
    if (blocks.length === 0) return
    const last = out.at(-1)
    if (last && last.role === role) {
      last.content.push(...blocks)
    } else {
      out.push({ role, content: [...blocks] })
    }
  }

  for (const r of slice) {
    if (r.type === 'user') {
      const blocks: CanonicalContentBlock[] = []
      if (r.text) blocks.push({ type: 'text', text: r.shell ? `!${r.text}` : r.text })
      for (const img of r.images ?? []) {
        blocks.push({ type: 'image', mediaType: img.mediaType, data: img.data })
      }
      pushMsg('user', blocks)
    } else if (r.type === 'assistant') {
      if (r.synthetic) continue
      const blocks: CanonicalContentBlock[] = []
      if (r.reasoning && r.reasoning.provider === targetProvider) {
        blocks.push({
          type: 'reasoning',
          provider: r.reasoning.provider,
          ...(r.reasoning.text !== undefined ? { text: r.reasoning.text } : {}),
          ...(r.reasoning.opaque !== undefined ? { opaque: r.reasoning.opaque } : {}),
        })
      }
      if (r.text) blocks.push({ type: 'text', text: r.text })
      pushMsg('assistant', blocks)
    } else if (r.type === 'tool_use') {
      if (r.sub) continue
      pushMsg('assistant', [{ type: 'tool_use', id: r.id, name: r.name, input: r.input }])
    } else if (r.type === 'tool_result') {
      if (r.sub) continue
      const output = clearedIds.has(r.id) ? '[Old tool result content cleared]' : r.output
      pushMsg('user', [{ type: 'tool_result', toolUseId: r.id, name: r.name, output, isError: r.isError }])
    }
  }

  return sanitizeMessagesForProvider(out, targetProvider)
}

// ---------------------------------------------------------------- Claude Code transcript importer

type ClaudeLine = {
  type?: string
  subtype?: string
  uuid?: string
  parentUuid?: string | null
  logicalParentUuid?: string | null
  isSidechain?: boolean
  isMeta?: boolean
  is_meta?: boolean
  isCompactSummary?: boolean
  timestamp?: string
  version?: string
  gitBranch?: string
  cwd?: string
  content?: string
  compactMetadata?: { trigger?: 'auto' | 'manual'; preTokens?: number }
  message?: {
    role?: string
    model?: string
    content?: unknown
  }
}

async function findClaudeTranscriptFile(id: string, cwd: string): Promise<string | undefined> {
  const projects = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')
  const direct = join(projects, cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`)
  if (existsSync(direct)) return direct
  const dirs = await readdir(projects).catch(() => [] as string[])
  return dirs.map((d) => join(projects, d, `${id}.jsonl`)).find((f) => existsSync(f))
}

function claudeTagged(text: string, tag: string): string | undefined {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text)
  return m ? m[1] : undefined
}

/** A Claude Code transcript's active chain (leaf back to root, then in order); undefined when there is none. */
async function readClaudeChain(id: string, cwd: string): Promise<ClaudeLine[] | undefined> {
  const srcFile = await findClaudeTranscriptFile(id, cwd)
  if (!srcFile) return undefined

  let raw = ''
  try {
    raw = await readFile(srcFile, 'utf8')
  } catch {
    return undefined
  }

  const rawLines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0)
  const parsed: ClaudeLine[] = []
  for (let i = 0; i < rawLines.length; i++) {
    try {
      const obj = JSON.parse(rawLines[i]!) as ClaudeLine
      if (obj && typeof obj === 'object') parsed.push(obj)
    } catch {
      if (i < rawLines.length - 1) console.warn(`[transcript] import ${id}: skipping corrupt line ${i + 1}`)
    }
  }
  if (parsed.length === 0) return undefined

  // Reconstruct linear active chain from leaf back through parentUuid / logicalParentUuid when available.
  const byUuid = new Map<string, ClaudeLine>()
  for (const l of parsed) {
    if (l.uuid && !l.isSidechain) byUuid.set(l.uuid, l)
  }

  let ordered: ClaudeLine[]
  const leaf = [...parsed].reverse().find((l) => !l.isSidechain && l.uuid && (l.type === 'user' || l.type === 'assistant' || l.type === 'system'))
  if (leaf && byUuid.size > 0) {
    const chain: ClaudeLine[] = []
    const seen = new Set<string>()
    let cur: ClaudeLine | undefined = leaf
    while (cur && cur.uuid && !seen.has(cur.uuid)) {
      seen.add(cur.uuid)
      chain.push(cur)
      const prevId: string | null | undefined = cur.parentUuid ?? cur.logicalParentUuid
      cur = prevId ? byUuid.get(prevId) : undefined
    }
    ordered = chain.reverse()
  } else {
    ordered = parsed.filter((l) => !l.isSidechain)
  }
  return ordered
}

/** Claude Code lines as canonical records, a meta record first. */
function claudeLinesToRecords(ordered: ClaudeLine[], id: string, cwd: string): TranscriptRecord[] {
  const firstTs = Date.parse(ordered[0]?.timestamp ?? '') || Date.now()
  const gitBranch = ordered.find((l) => typeof l.gitBranch === 'string' && l.gitBranch)?.gitBranch
  const out: TranscriptRecord[] = [
    {
      type: 'meta',
      uuid: randomUUID(),
      ts: firstTs,
      sessionId: id,
      cwd: ordered.find((l) => l.cwd)?.cwd || cwd,
      engine: 'claude',
      createdAt: firstTs,
      ...(gitBranch ? { gitBranch } : {}),
    },
  ]

  const toolNames = new Map<string, string>()

  for (let i = 0; i < ordered.length; i++) {
    const l = ordered[i]!
    const ts = Date.parse(l.timestamp ?? '') || firstTs + i
    const uuid = l.uuid || randomUUID()

    if (l.isCompactSummary) {
      const content = l.message?.content
      const summary =
        typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? (content as { type?: string; text?: string }[])
                .map((b) => (b?.type === 'text' ? b.text ?? '' : ''))
                .join('\n')
            : ''
      out.push({
        type: 'compact_boundary',
        uuid,
        ts,
        summary: summary.trim(),
        ...(l.logicalParentUuid ? { logicalParentUuid: l.logicalParentUuid } : {}),
        keptFilePaths: [],
        ...(l.compactMetadata?.trigger ? { trigger: l.compactMetadata.trigger } : {}),
        ...(l.compactMetadata?.preTokens ? { preTokens: l.compactMetadata.preTokens } : {}),
      })
      continue
    }

    if (l.type === 'system' && l.subtype === 'compact_boundary') {
      // Wait for following isCompactSummary if present; otherwise emit boundary now.
      const next = ordered[i + 1]
      if (!next?.isCompactSummary) {
        out.push({
          type: 'compact_boundary',
          uuid,
          ts,
          summary: l.content ?? '',
          ...(l.logicalParentUuid ? { logicalParentUuid: l.logicalParentUuid } : {}),
          keptFilePaths: [],
          ...(l.compactMetadata?.trigger ? { trigger: l.compactMetadata.trigger } : {}),
          ...(l.compactMetadata?.preTokens ? { preTokens: l.compactMetadata.preTokens } : {}),
        })
      }
      continue
    }

    if (l.isMeta || l.is_meta) continue

    if (l.type === 'assistant') {
      const content = l.message?.content
      const synthetic = l.message?.model === '<synthetic>'
      const blocks =
        typeof content === 'string'
          ? [{ type: 'text', text: content }]
          : Array.isArray(content)
            ? (content as { type?: string; text?: string; id?: string; name?: string; input?: unknown }[])
            : []
      const textParts: string[] = []
      for (const b of blocks) {
        if (b?.type === 'text' && typeof b.text === 'string' && b.text) {
          textParts.push(b.text)
        } else if (b?.type === 'tool_use' && b.id && b.name) {
          if (textParts.length > 0) {
            out.push({
              type: 'assistant',
              uuid: randomUUID(),
              ts,
              mode: 'work',
              text: textParts.splice(0).join('\n'),
              ...(l.message?.model ? { model: l.message.model } : {}),
              ...(synthetic ? { synthetic: true } : {}),
            })
          }
          toolNames.set(b.id, b.name)
          out.push({
            type: 'tool_use',
            uuid: randomUUID(),
            ts,
            mode: 'work',
            id: b.id,
            name: b.name,
            input: b.input && typeof b.input === 'object' ? (b.input as Record<string, unknown>) : {},
          })
        }
      }
      if (textParts.length > 0) {
        out.push({
          type: 'assistant',
          uuid,
          ts,
          mode: 'work',
          text: textParts.join('\n'),
          ...(l.message?.model ? { model: l.message.model } : {}),
          ...(synthetic ? { synthetic: true } : {}),
        })
      }
    } else if (l.type === 'user') {
      const content = l.message?.content
      const blocks =
        typeof content === 'string'
          ? [{ type: 'text', text: content }]
          : Array.isArray(content)
            ? (content as { type?: string; text?: string; tool_use_id?: string; content?: unknown; is_error?: boolean }[])
            : []
      const texts: string[] = []
      for (const b of blocks) {
        if (b?.type === 'tool_result' && b.tool_use_id) {
          out.push({
            type: 'tool_result',
            uuid: randomUUID(),
            ts,
            mode: 'work',
            id: b.tool_use_id,
            name: toolNames.get(b.tool_use_id) ?? 'Tool',
            output: toolOutput(b.content),
            isError: b.is_error === true,
          })
        } else if (b?.type === 'text' && typeof b.text === 'string') {
          texts.push(b.text)
        }
      }
      const rawText = texts.join('\n')
      if (!rawText.trim()) continue
      const casualPairs = parseCasual(rawText)
      if (casualPairs.length > 0) {
        for (const pair of casualPairs) {
          if (pair.you) {
            out.push({ type: 'user', uuid: randomUUID(), ts, mode: 'casual', text: pair.you })
          }
          if (pair.her) {
            out.push({ type: 'assistant', uuid: randomUUID(), ts, mode: 'casual', text: pair.her })
          }
        }
        continue
      }
      const cleaned = rawText.replace(HIDDEN, '').trim()
      if (!cleaned) continue
      if (cleaned.startsWith('[Request interrupted')) {
        out.push({ type: 'assistant', uuid, ts, mode: 'work', text: INTERRUPTED, synthetic: true })
        continue
      }
      const opener = /^<([\w-]+)/.exec(cleaned)?.[1]
      if (opener && HARNESS_TAGS.includes(opener)) continue
      const bash = claudeTagged(cleaned, 'bash-input')
      if (bash !== undefined) {
        out.push({ type: 'user', uuid, ts, mode: 'work', text: bash.trim(), shell: true })
        const outText = [claudeTagged(cleaned, 'bash-stdout') ?? '', claudeTagged(cleaned, 'bash-stderr') ?? '']
          .join('\n')
          .replace(ANSI, '')
          .trim()
        if (outText) out.push({ type: 'assistant', uuid: randomUUID(), ts, mode: 'work', text: clip(outText), synthetic: true })
        continue
      }
      out.push({
        type: 'user',
        uuid,
        ts,
        mode: 'work',
        text: cleaned.replace(/<\/?pasted_content[^>]*>/g, '').trim(),
      })
    }
  }
  return out
}

export async function importClaudeTranscript(id: string, cwd: string): Promise<boolean> {
  if (!isSessionId(id) || hasTranscript(id)) return false
  const ordered = await readClaudeChain(id, cwd)
  if (!ordered) return false
  const out = claudeLinesToRecords(ordered, id, cwd)

  const dest = transcriptPath(id)
  await mkdir(dirname(dest), { recursive: true })
  const tmp = `${dest}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await writeFile(tmp, out.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
    await rename(tmp, dest)
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {})
    throw e
  }
  return true
}

// ---------------------------------------------------------------- engine switch: one conversation, two transcripts

/** Exported tool results are clipped: Claude gets the gist of what happened, not every byte. */
const EXPORT_TOOL_CHARS = 1500

const lineTs = (l: { timestamp?: string }) => Date.parse(l.timestamp ?? '') || 0

/**
 * Before the harness resumes a session: imports a Claude Code save the first time, and later only the Claude lines
 * newer than this transcript's last record (what was said while Claude Code ran it). Lines this side exported keep
 * their original times, so they are never read back.
 */
export async function syncFromClaude(id: string, cwd: string): Promise<boolean> {
  if (!isSessionId(id)) return false
  if (!hasTranscript(id)) return importClaudeTranscript(id, cwd)
  const ordered = await readClaudeChain(id, cwd)
  if (!ordered) return false
  const { records } = await readTranscript(id, { includeTombstoned: true })
  const last = Math.max(0, ...records.map((r) => r.ts))
  const fresh = ordered.filter((l) => lineTs(l) > last)
  if (!fresh.length) return false
  const out = claudeLinesToRecords(fresh, id, cwd).filter((r) => r.type !== 'meta')
  if (!out.length) return false
  await appendFile(transcriptPath(id), out.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
  return true
}

/**
 * Before Claude Code resumes a session: appends what the harness said since the Claude save's last line, as plain
 * text turns (tool calls folded into her reply, casual chat as casual blocks), creating the save when the session
 * began on the harness.
 */
export async function syncToClaude(id: string, cwd: string): Promise<boolean> {
  if (!isSessionId(id) || !hasTranscript(id)) return false
  const projects = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')
  const file = (await findClaudeTranscriptFile(id, cwd)) ?? join(projects, cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`)
  const lines: ClaudeLine[] = existsSync(file)
    ? (await readFile(file, 'utf8')).split(/\r?\n/).flatMap((l) => {
        try {
          return l.trim() ? [JSON.parse(l) as ClaudeLine] : []
        } catch {
          return []
        }
      })
    : []
  const lastTs = Math.max(0, ...lines.map(lineTs))
  const chain = lines.filter((l) => l.uuid && !l.isSidechain && (l.type === 'user' || l.type === 'assistant' || l.type === 'system'))
  const version = [...lines].reverse().find((l) => l.version)?.version
  const gitBranch = [...lines].reverse().find((l) => l.gitBranch)?.gitBranch
  const { active } = await readTranscript(id)
  const fresh = active.filter((r) => r.ts > lastTs)
  if (!fresh.length) return false

  let parent: string | null = chain.at(-1)?.uuid ?? null
  const out: string[] = []
  const push = (ts: number, kind: 'user' | 'assistant', text: string, model?: string) => {
    const uuid = randomUUID()
    const base = { parentUuid: parent, isSidechain: false, userType: 'external', cwd, sessionId: id, ...(version ? { version } : {}), ...(gitBranch ? { gitBranch } : {}), timestamp: new Date(ts).toISOString(), uuid }
    const message =
      kind === 'user'
        ? { role: 'user', content: text }
        : { id: `msg_waifufy_${uuid.replace(/-/g, '')}`, type: 'message', role: 'assistant', model: model || 'waifufy', content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } }
    out.push(JSON.stringify({ ...base, type: kind, message }))
    parent = uuid
  }
  // Her reply so far: text, tool calls and their results, folded into one assistant line at the next user turn.
  // A folded line carries its newest record's time, so the next sync doesn't take that record as unsent.
  let reply: { ts: number; parts: string[]; model?: string } | undefined
  const flush = () => {
    if (reply?.parts.length) push(reply.ts, 'assistant', reply.parts.join('\n\n'), reply.model)
    reply = undefined
  }
  const say = (ts: number, part: string, model?: string) => {
    reply ??= { ts, parts: [] }
    reply.ts = ts
    reply.parts.push(part)
    reply.model ??= model
  }
  for (let i = 0; i < fresh.length; i++) {
    const r = fresh[i]!
    if (r.type === 'user' && r.mode === 'casual') {
      flush()
      const next = fresh[i + 1]
      const paired = next?.type === 'assistant' && next.mode === 'casual' ? (i++, next) : undefined
      push(paired?.ts ?? r.ts, 'user', casualBlock(r.text, paired?.text ?? ''))
    } else if (r.type === 'assistant' && r.mode === 'casual') {
      flush()
      push(r.ts, 'user', casualBlock('', r.text))
    } else if (r.type === 'user') {
      flush()
      push(r.ts, 'user', r.shell ? `<bash-input>${r.text}</bash-input>` : r.text)
    } else if (r.type === 'assistant') {
      if (r.text.trim()) say(r.ts, r.text, r.model)
    } else if (r.type === 'tool_use') {
      say(r.ts, `[${r.name}] ${clip(JSON.stringify(r.input), EXPORT_TOOL_CHARS)}`)
    } else if (r.type === 'tool_result') {
      say(r.ts, `[${r.name} ${r.isError ? 'failed' : 'result'}] ${clip(r.output, EXPORT_TOOL_CHARS)}`)
    }
  }
  flush()
  if (!out.length) return false
  await mkdir(dirname(file), { recursive: true })
  await appendFile(file, out.join('\n') + '\n', 'utf8')
  return true
}
