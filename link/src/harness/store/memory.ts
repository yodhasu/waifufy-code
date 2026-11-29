import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  ago,
  covers,
  DEFAULT_TUNE,
  words,
  type Episode,
  type Fact,
  type JournalEntry,
  type LearnState,
  type Memory,
  type Notes,
  type Tune,
} from '../../casual/memory.ts'
import { DATA_DIR } from '../../settings.ts'

export const MEMORY_DIR = join(DATA_DIR, 'memory')

const MAX_FACTS = 400
const MAX_EPISODES = 2000
const MAX_NOTES = 12
const KNOWN = 0.9

export type MemoryKind = 'episodic' | 'semantic' | 'preference' | 'procedural'

export type TypedMemoryRecord = {
  id: number
  kind: MemoryKind
  text: string
  createdAt: number
  lastUsedAt: number | null
  uses: number
  sessionId: string | null
  turnId: string | null
  source: string | null
}

function resolveMemoryDir(): string {
  return process.env.WC_DATA_DIR ? join(process.env.WC_DATA_DIR, 'memory') : MEMORY_DIR
}

export function safeMemorySlug(slug: string): string {
  return (slug || 'character').replace(/[^a-zA-Z0-9_-]/g, '_') || 'character'
}

const clean = (s: unknown, max: number) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, max) : '')
const cleanLines = (s: string, max: number) =>
  s
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .slice(0, max)

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

export function tokenizeForFts(text: string): string {
  const out = new Set<string>(words(text))
  const segments = text.toLowerCase().normalize('NFKC').match(/[\p{L}\p{N}]+/gu) ?? []
  for (const seg of segments) {
    if (CJK_RE.test(seg)) {
      if (seg.length === 1) out.add(seg)
      for (let i = 0; i < seg.length; i++) {
        // Also store single chars for CJK so 1-char queries match alongside 2-char bigrams.
        if (seg.length <= 2 || i === 0 || i === seg.length - 1) out.add(seg[i]!)
      }
    } else if (seg.length >= 2) {
      out.add(seg)
    }
  }
  return [...out].join(' ')
}

export function sanitizeFtsQuery(raw: string): string {
  if (!raw || typeof raw !== 'string') return ''
  const tokens = new Set<string>(words(raw))
  const segments = raw.toLowerCase().normalize('NFKC').match(/[\p{L}\p{N}]+/gu) ?? []
  for (const seg of segments) {
    if (CJK_RE.test(seg)) {
      if (seg.length === 1) tokens.add(seg)
      for (let i = 0; i < seg.length - 1; i++) tokens.add(seg.slice(i, i + 2))
    } else if (seg.length >= 2) {
      tokens.add(seg)
    }
  }
  if (tokens.size === 0) return ''
  return [...tokens].map((t) => `"${t.replaceAll('"', '""')}"`).join(' OR ')
}

function initSchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL CHECK(kind IN ('episodic','semantic','preference','procedural')),
      text TEXT NOT NULL,
      tokens TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      uses INTEGER NOT NULL DEFAULT 0,
      session_id TEXT,
      turn_id TEXT,
      source TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_memories_kind ON memories(kind);

    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      text,
      tokens,
      kind UNINDEXED,
      content='memories',
      content_rowid='id',
      tokenize='unicode61'
    );

    CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
      INSERT INTO memories_fts(rowid, text, tokens, kind) VALUES (new.id, new.text, new.tokens, new.kind);
    END;
    CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, text, tokens, kind) VALUES ('delete', old.id, old.text, old.tokens, old.kind);
    END;
    CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE OF text, tokens, kind ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, text, tokens, kind) VALUES ('delete', old.id, old.text, old.tokens, old.kind);
      INSERT INTO memories_fts(rowid, text, tokens, kind) VALUES (new.id, new.text, new.tokens, new.kind);
    END;

    CREATE TABLE IF NOT EXISTS notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      list TEXT NOT NULL CHECK(list IN ('works','avoid')),
      text TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tune (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      rev INTEGER NOT NULL,
      style TEXT NOT NULL,
      examples_json TEXT NOT NULL,
      at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tune_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rev INTEGER NOT NULL,
      style TEXT NOT NULL,
      examples_json TEXT NOT NULL,
      at INTEGER NOT NULL,
      reason TEXT NOT NULL,
      previous_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS learn_state (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      learned INTEGER NOT NULL DEFAULT 0,
      last_run_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS journal (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      sid TEXT,
      you TEXT NOT NULL,
      her TEXT NOT NULL,
      own INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS judge_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      entry_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS migration_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `)
}

function readJsonSafe<T>(filePath: string, slug: string, name: string): T | undefined {
  if (!existsSync(filePath)) return undefined
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T
  } catch (e) {
    console.warn(`[memory] migrate ${slug}/${name}: ${e instanceof Error ? e.message : e}`)
    return undefined
  }
}

function readJsonlSafe(filePath: string, slug: string, name: string): unknown[] {
  if (!existsSync(filePath)) return []
  const out: unknown[] = []
  try {
    const lines = readFileSync(filePath, 'utf8').split(/\r?\n/).filter((l) => l.trim().length > 0)
    for (let i = 0; i < lines.length; i++) {
      try {
        out.push(JSON.parse(lines[i]!))
      } catch (e) {
        console.warn(`[memory] migrate ${slug}/${name} line ${i + 1}: ${e instanceof Error ? e.message : e}`)
      }
    }
  } catch (e) {
    console.warn(`[memory] migrate ${slug}/${name}: ${e instanceof Error ? e.message : e}`)
  }
  return out
}

function migrateLegacyJson(db: DatabaseSync, legacyDir: string, slug: string): void {
  const already = db.prepare("SELECT value FROM migration_meta WHERE key = 'v07_migrated'").get() as { value?: string } | undefined
  if (already?.value) return

  const ensureDefaults = () => {
    const hasTune = db.prepare('SELECT 1 FROM tune WHERE id = 1').get()
    if (!hasTune) {
      db.prepare('INSERT INTO tune (id, rev, style, examples_json, at) VALUES (1, ?, ?, ?, ?)').run(
        DEFAULT_TUNE.rev,
        DEFAULT_TUNE.style,
        JSON.stringify(DEFAULT_TUNE.examples),
        DEFAULT_TUNE.at,
      )
    }
    const hasLearn = db.prepare('SELECT 1 FROM learn_state WHERE id = 1').get()
    if (!hasLearn) {
      db.prepare('INSERT INTO learn_state (id, learned, last_run_at) VALUES (1, 0, 0)').run()
    }
  }

  db.exec('BEGIN IMMEDIATE')
  try {
    if (existsSync(legacyDir)) {
      const insertMem = db.prepare(
        'INSERT INTO memories (kind, text, tokens, created_at, last_used_at, uses, session_id, turn_id, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )

      const factsObj = readJsonSafe<{ list?: Fact[] }>(join(legacyDir, 'facts.json'), slug, 'facts.json')
      if (Array.isArray(factsObj?.list)) {
        for (const f of factsObj.list) {
          const text = clean(f?.text, 240)
          if (!text) continue
          const at = typeof f.at === 'number' && Number.isFinite(f.at) ? f.at : Date.now()
          const uses = typeof f.uses === 'number' && Number.isFinite(f.uses) ? f.uses : 0
          insertMem.run('semantic', text, tokenizeForFts(text), at, uses > 0 ? at : null, uses, null, null, 'v07_facts')
        }
      }

      const episodesObj = readJsonSafe<{ list?: Episode[] }>(join(legacyDir, 'episodes.json'), slug, 'episodes.json')
      if (Array.isArray(episodesObj?.list)) {
        for (const ep of episodesObj.list) {
          const text = clean(ep?.text, 1200)
          if (!text) continue
          const at = typeof ep.at === 'number' && Number.isFinite(ep.at) ? ep.at : Date.now()
          const sid = typeof ep.sid === 'string' && ep.sid ? ep.sid : null
          insertMem.run('episodic', text, tokenizeForFts(text), at, null, 0, sid, null, 'v07_episodes')
        }
      }

      const notesObj = readJsonSafe<Partial<Notes>>(join(legacyDir, 'notes.json'), slug, 'notes.json')
      if (notesObj) {
        const insertNote = db.prepare('INSERT INTO notes (list, text, created_at) VALUES (?, ?, ?)')
        const now = Date.now()
        for (const w of Array.isArray(notesObj.works) ? notesObj.works : []) {
          const text = clean(w, 200)
          if (!text) continue
          insertNote.run('works', text, now)
          insertMem.run('procedural', text, tokenizeForFts(text), now, null, 0, null, null, 'v07_notes')
        }
        for (const a of Array.isArray(notesObj.avoid) ? notesObj.avoid : []) {
          const text = clean(a, 200)
          if (!text) continue
          insertNote.run('avoid', text, now)
          insertMem.run('procedural', `Avoid: ${text}`, tokenizeForFts(text), now, null, 0, null, null, 'v07_notes')
        }
      }

      const tuneObj = readJsonSafe<Partial<Tune>>(join(legacyDir, 'tune.json'), slug, 'tune.json')
      if (tuneObj && typeof tuneObj.style === 'string') {
        db.prepare('INSERT OR REPLACE INTO tune (id, rev, style, examples_json, at) VALUES (1, ?, ?, ?, ?)').run(
          typeof tuneObj.rev === 'number' ? tuneObj.rev : 0,
          tuneObj.style,
          JSON.stringify(Array.isArray(tuneObj.examples) ? tuneObj.examples : DEFAULT_TUNE.examples),
          typeof tuneObj.at === 'number' ? tuneObj.at : 0,
        )
      }

      const tuneHist = readJsonlSafe(join(legacyDir, 'tune-history.jsonl'), slug, 'tune-history.jsonl')
      const insertHist = db.prepare(
        'INSERT INTO tune_history (rev, style, examples_json, at, reason, previous_json) VALUES (?, ?, ?, ?, ?, ?)',
      )
      for (const h of tuneHist) {
        const rec = h as Partial<Tune> & { reason?: string; previous?: unknown }
        if (typeof rec?.style !== 'string') continue
        insertHist.run(
          typeof rec.rev === 'number' ? rec.rev : 0,
          rec.style,
          JSON.stringify(Array.isArray(rec.examples) ? rec.examples : []),
          typeof rec.at === 'number' ? rec.at : Date.now(),
          typeof rec.reason === 'string' ? rec.reason : '',
          JSON.stringify(rec.previous ?? {}),
        )
      }

      const learnObj = readJsonSafe<Partial<LearnState>>(join(legacyDir, 'learn.json'), slug, 'learn.json')
      if (learnObj) {
        db.prepare('INSERT OR REPLACE INTO learn_state (id, learned, last_run_at) VALUES (1, ?, ?)').run(
          typeof learnObj.learned === 'number' ? learnObj.learned : 0,
          typeof learnObj.lastRunAt === 'number' ? learnObj.lastRunAt : 0,
        )
      }

      const journalEntries = readJsonlSafe(join(legacyDir, 'journal.jsonl'), slug, 'journal.jsonl')
      const insertJournal = db.prepare('INSERT INTO journal (at, sid, you, her, own) VALUES (?, ?, ?, ?, ?)')
      for (const j of journalEntries) {
        const je = j as Partial<JournalEntry>
        if (!je || typeof je !== 'object' || typeof je.her !== 'string') continue
        insertJournal.run(
          typeof je.at === 'number' ? je.at : Date.now(),
          typeof je.sid === 'string' ? je.sid : null,
          typeof je.you === 'string' ? je.you : '',
          je.her,
          je.own ? 1 : 0,
        )
      }

      const judgeEntries = readJsonlSafe(join(legacyDir, 'judge-log.jsonl'), slug, 'judge-log.jsonl')
      const insertJudge = db.prepare('INSERT INTO judge_log (at, entry_json) VALUES (?, ?)')
      for (const j of judgeEntries) {
        const rec = j as { at?: number }
        insertJudge.run(typeof rec?.at === 'number' ? rec.at : Date.now(), JSON.stringify(j))
      }
    }

    ensureDefaults()
    db.prepare("INSERT OR REPLACE INTO migration_meta (key, value) VALUES ('v07_migrated', ?)").run(String(Date.now()))
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}

type RawMemoryRow = {
  id: number
  kind: MemoryKind
  text: string
  created_at: number
  last_used_at: number | null
  uses: number
  session_id: string | null
  turn_id: string | null
  source: string | null
}

function mapRow(r: RawMemoryRow): TypedMemoryRecord {
  return {
    id: Number(r.id),
    kind: r.kind,
    text: r.text,
    createdAt: Number(r.created_at),
    lastUsedAt: r.last_used_at === null ? null : Number(r.last_used_at),
    uses: Number(r.uses),
    sessionId: r.session_id,
    turnId: r.turn_id,
    source: r.source,
  }
}

export interface SqliteMemory extends Memory {
  readonly dbPath: string
  addMemory(
    kind: MemoryKind,
    text: string,
    opts?: { sessionId?: string; turnId?: string; source?: string; dedup?: boolean },
  ): Promise<number | null>
  recallTyped(
    query: string,
    opts?: {
      kinds?: MemoryKind[]
      budget?: number
      maxPerKind?: Partial<Record<MemoryKind, number>>
      limit?: number
      bumpUses?: boolean
    },
  ): TypedMemoryRecord[]
  listByKind(kind: MemoryKind, limit?: number): TypedMemoryRecord[]
  deleteMemory(id: number): boolean
  close(): void
}

const openStores = new Map<string, SqliteMemory>()

export function openSqliteMemory(slug: string): SqliteMemory {
  const safe = safeMemorySlug(slug)
  const memDir = resolveMemoryDir()
  const dbPath = join(memDir, `${safe}.db`)
  const existing = openStores.get(dbPath)
  if (existing) return existing

  mkdirSync(memDir, { recursive: true })
  const db = new DatabaseSync(dbPath)
  initSchema(db)
  const legacyDir = join(memDir, safe)
  migrateLegacyJson(db, legacyDir, safe)

  const addMemoryImpl = (
    kind: MemoryKind,
    rawText: string,
    opts?: { sessionId?: string; turnId?: string; source?: string; dedup?: boolean },
  ): number | null => {
    const maxLen = kind === 'episodic' ? 1200 : 240
    const text = clean(rawText, maxLen)
    if (!text) return null
    const now = Date.now()
    const shouldDedup = opts?.dedup ?? kind !== 'episodic'

    if (shouldDedup) {
      const existingRows = db
        .prepare('SELECT id, text, uses FROM memories WHERE kind = ? ORDER BY id ASC')
        .all(kind) as { id: number; text: string; uses: number }[]
      if (existingRows.some((r) => covers(r.text, text) >= KNOWN)) {
        return null
      }
      const older = existingRows.find((r) => covers(text, r.text) >= KNOWN)
      if (older) {
        db.prepare(
          'UPDATE memories SET text = ?, tokens = ?, created_at = ?, session_id = COALESCE(?, session_id), turn_id = COALESCE(?, turn_id), source = COALESCE(?, source) WHERE id = ?',
        ).run(text, tokenizeForFts(text), now, opts?.sessionId ?? null, opts?.turnId ?? null, opts?.source ?? null, older.id)
        return Number(older.id)
      }
    }

    const res = db
      .prepare(
        'INSERT INTO memories (kind, text, tokens, created_at, last_used_at, uses, session_id, turn_id, source) VALUES (?, ?, ?, ?, NULL, 0, ?, ?, ?)',
      )
      .run(kind, text, tokenizeForFts(text), now, opts?.sessionId ?? null, opts?.turnId ?? null, opts?.source ?? null)

    if (kind === 'semantic') {
      const cntRow = db.prepare("SELECT COUNT(*) as cnt FROM memories WHERE kind = 'semantic'").get() as { cnt: number }
      if (cntRow.cnt > MAX_FACTS) {
        db.prepare(
          `DELETE FROM memories WHERE id IN (
            SELECT id FROM memories WHERE kind = 'semantic' ORDER BY uses ASC, created_at ASC LIMIT ?
          )`,
        ).run(cntRow.cnt - MAX_FACTS)
      }
    } else if (kind === 'episodic') {
      const cntRow = db.prepare("SELECT COUNT(*) as cnt FROM memories WHERE kind = 'episodic'").get() as { cnt: number }
      if (cntRow.cnt > MAX_EPISODES) {
        db.prepare(
          `DELETE FROM memories WHERE id IN (
            SELECT id FROM memories WHERE kind = 'episodic' ORDER BY created_at ASC, id ASC LIMIT ?
          )`,
        ).run(cntRow.cnt - MAX_EPISODES)
      }
    }

    return Number(res.lastInsertRowid)
  }

  const recallTypedImpl = (
    query: string,
    opts?: {
      kinds?: MemoryKind[]
      budget?: number
      maxPerKind?: Partial<Record<MemoryKind, number>>
      limit?: number
      bumpUses?: boolean
    },
  ): TypedMemoryRecord[] => {
    const ftsQuery = sanitizeFtsQuery(query)
    if (!ftsQuery) return []
    const kinds = opts?.kinds?.length ? opts.kinds : (['semantic', 'preference', 'episodic', 'procedural'] as MemoryKind[])
    const placeholders = kinds.map(() => '?').join(', ')
    const limit = opts?.limit ?? 25

    const rows = db
      .prepare(
        `SELECT m.id, m.kind, m.text, m.created_at, m.last_used_at, m.uses, m.session_id, m.turn_id, m.source
         FROM memories_fts f
         JOIN memories m ON m.id = f.rowid
         WHERE memories_fts MATCH ? AND m.kind IN (${placeholders})
         ORDER BY bm25(memories_fts) ASC, m.created_at DESC
         LIMIT ?`,
      )
      .all(ftsQuery, ...kinds, limit) as RawMemoryRow[]

    const out: TypedMemoryRecord[] = []
    const countsByKind = new Map<MemoryKind, number>()
    let usedChars = 0
    const budget = opts?.budget ?? Infinity

    for (const row of rows) {
      const rec = mapRow(row)
      const cap = opts?.maxPerKind?.[rec.kind]
      const curCount = countsByKind.get(rec.kind) ?? 0
      if (cap !== undefined && curCount >= cap) continue
      if (usedChars + rec.text.length > budget) continue
      countsByKind.set(rec.kind, curCount + 1)
      usedChars += rec.text.length
      out.push(rec)
    }

    if (opts?.bumpUses !== false && out.length > 0) {
      const now = Date.now()
      const bump = db.prepare('UPDATE memories SET uses = uses + 1, last_used_at = ? WHERE id = ?')
      for (const r of out) {
        bump.run(now, r.id)
        r.uses += 1
        r.lastUsedAt = now
      }
    }

    return out
  }

  const store: SqliteMemory = {
    dir: legacyDir,
    dbPath,

    facts(): Fact[] {
      const rows = db
        .prepare("SELECT text, created_at, uses FROM memories WHERE kind = 'semantic' ORDER BY id ASC")
        .all() as { text: string; created_at: number; uses: number }[]
      return rows.map((r) => ({ text: r.text, at: Number(r.created_at), uses: Number(r.uses) }))
    },

    episodes(): Episode[] {
      const rows = db
        .prepare("SELECT text, created_at, session_id FROM memories WHERE kind = 'episodic' ORDER BY id ASC")
        .all() as { text: string; created_at: number; session_id: string | null }[]
      return rows.map((r) => ({
        text: r.text,
        at: Number(r.created_at),
        ...(r.session_id ? { sid: r.session_id } : {}),
      }))
    },

    notes(): Notes {
      const rows = db.prepare('SELECT list, text FROM notes ORDER BY id ASC').all() as { list: 'works' | 'avoid'; text: string }[]
      return {
        works: rows.filter((r) => r.list === 'works').map((r) => r.text),
        avoid: rows.filter((r) => r.list === 'avoid').map((r) => r.text),
      }
    },

    tune(): Tune {
      const row = db.prepare('SELECT rev, style, examples_json, at FROM tune WHERE id = 1').get() as
        | { rev: number; style: string; examples_json: string; at: number }
        | undefined
      if (!row) return structuredClone(DEFAULT_TUNE)
      let examples: string[] = []
      try {
        const parsed = JSON.parse(row.examples_json)
        if (Array.isArray(parsed)) examples = parsed.filter((x): x is string => typeof x === 'string')
      } catch {
        examples = []
      }
      return { rev: Number(row.rev), style: row.style, examples, at: Number(row.at) }
    },

    learnState(): LearnState {
      const row = db.prepare('SELECT learned, last_run_at FROM learn_state WHERE id = 1').get() as
        | { learned: number; last_run_at: number }
        | undefined
      return row ? { learned: Number(row.learned), lastRunAt: Number(row.last_run_at) } : { learned: 0, lastRunAt: 0 }
    },

    async addFacts(list: string[]): Promise<number> {
      let added = 0
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const item of list) {
          if (addMemoryImpl('semantic', item, { source: 'casual_facts', dedup: true }) !== null) {
            added++
          }
        }
        db.exec('COMMIT')
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
      return added
    },

    async addEpisode(text: string, sid?: string, turnId?: string): Promise<void> {
      addMemoryImpl('episodic', text, { sessionId: sid, turnId, source: 'casual_episode', dedup: false })
    },

    async updateNotes(works: string[], avoid: string[], drop: string[]): Promise<void> {
      const current = store.notes()
      const gone = (s: string) => drop.some((d) => covers(d, s) >= KNOWN)
      const merge = (old: string[], add: string[]) => {
        const out = [...add.map((s) => clean(s, 200)).filter(Boolean), ...old].filter((s) => !gone(s))
        return out.filter((s, i) => out.findIndex((x) => covers(x, s) >= KNOWN) === i).slice(0, MAX_NOTES)
      }
      const nextWorks = merge(current.works, works)
      const nextAvoid = merge(current.avoid, avoid)
      const now = Date.now()
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare('DELETE FROM notes').run()
        const ins = db.prepare('INSERT INTO notes (list, text, created_at) VALUES (?, ?, ?)')
        for (const w of nextWorks) ins.run('works', w, now)
        for (const a of nextAvoid) ins.run('avoid', a, now)
        db.exec('COMMIT')
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
    },

    async setTune(next: Omit<Tune, 'rev' | 'at'>, reason: string): Promise<void> {
      const prev = store.tune()
      const rev = prev.rev + 1
      const at = Date.now()
      const style = clean(next.style, 1500)
      const examples = next.examples.map((e) => cleanLines(e, 400)).filter(Boolean).slice(0, 6)
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare('INSERT OR REPLACE INTO tune (id, rev, style, examples_json, at) VALUES (1, ?, ?, ?, ?)').run(
          rev,
          style,
          JSON.stringify(examples),
          at,
        )
        db.prepare(
          'INSERT INTO tune_history (rev, style, examples_json, at, reason, previous_json) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(rev, style, JSON.stringify(examples), at, reason, JSON.stringify(prev))
        db.exec('COMMIT')
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
    },

    async journal(e: JournalEntry): Promise<void> {
      db.prepare('INSERT INTO journal (at, sid, you, her, own) VALUES (?, ?, ?, ?, ?)').run(
        e.at,
        e.sid ?? null,
        e.you,
        e.her,
        e.own ? 1 : 0,
      )
    },

    readJournal(from = 0): JournalEntry[] {
      const rows = db
        .prepare('SELECT at, sid, you, her, own FROM journal ORDER BY seq ASC LIMIT -1 OFFSET ?')
        .all(Math.max(0, from)) as { at: number; sid: string | null; you: string; her: string; own: number }[]
      return rows.map((r) => ({
        at: Number(r.at),
        ...(r.sid ? { sid: r.sid } : {}),
        you: r.you,
        her: r.her,
        ...(r.own ? { own: true } : {}),
      }))
    },

    async setLearnState(next: LearnState): Promise<void> {
      db.prepare('INSERT OR REPLACE INTO learn_state (id, learned, last_run_at) VALUES (1, ?, ?)').run(next.learned, next.lastRunAt)
    },

    async logJudge(entry: unknown): Promise<void> {
      db.prepare('INSERT INTO judge_log (at, entry_json) VALUES (?, ?)').run(
        Date.now(),
        JSON.stringify({ at: Date.now(), ...(entry as object) }),
      )
    },

    recall(query: string, budget = 700, maxFacts = 5, maxEpisodes = 2): string[] {
      const semanticHits = recallTypedImpl(query, {
        kinds: ['semantic', 'preference'],
        limit: maxFacts * 2,
        bumpUses: false,
      }).slice(0, maxFacts)
      const episodeHits = recallTypedImpl(query, {
        kinds: ['episodic'],
        limit: maxEpisodes * 2,
        bumpUses: false,
      }).slice(0, maxEpisodes)

      const out: string[] = []
      let used = 0
      const now = Date.now()
      const bump = db.prepare('UPDATE memories SET uses = uses + 1, last_used_at = ? WHERE id = ?')

      for (const hit of [...semanticHits, ...episodeHits]) {
        const line = hit.kind === 'episodic' ? `(${ago(hit.createdAt)}) ${hit.text}` : hit.text
        if (used + line.length > budget) continue
        out.push(line)
        used += line.length
        if (hit.kind !== 'episodic') bump.run(now, hit.id)
      }
      return out
    },

    async addMemory(kind, text, opts) {
      return addMemoryImpl(kind, text, opts)
    },

    recallTyped(query, opts) {
      return recallTypedImpl(query, opts)
    },

    listByKind(kind, limit = 100): TypedMemoryRecord[] {
      const rows = db
        .prepare(
          'SELECT id, kind, text, created_at, last_used_at, uses, session_id, turn_id, source FROM memories WHERE kind = ? ORDER BY created_at DESC, id DESC LIMIT ?',
        )
        .all(kind, limit) as RawMemoryRow[]
      return rows.map(mapRow)
    },

    deleteMemory(id: number): boolean {
      const res = db.prepare('DELETE FROM memories WHERE id = ?').run(id)
      return Number(res.changes) > 0
    },

    close(): void {
      openStores.delete(dbPath)
      db.close()
    },
  }

  openStores.set(dbPath, store)
  return store
}

export function closeSqliteMemory(slug?: string): void {
  if (slug !== undefined) {
    const dbPath = join(resolveMemoryDir(), `${safeMemorySlug(slug)}.db`)
    openStores.get(dbPath)?.close()
    return
  }
  for (const store of [...openStores.values()]) {
    store.close()
  }
}
