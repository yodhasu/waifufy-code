import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'

const tempDir = mkdtempSync(join(tmpdir(), 'wc-m1-transcript-'))
const claudeDir = mkdtempSync(join(tmpdir(), 'wc-m1-claude-'))
const workDir = mkdtempSync(join(tmpdir(), 'wc-m1-cwd-'))
process.env.WC_DATA_DIR = tempDir
process.env.CLAUDE_CONFIG_DIR = claudeDir

const {
  hasTranscript,
  isSessionId,
  readTranscript,
  rewindFiles,
  rewindPoints,
  toCanonicalMessages,
  toHistoryEntries,
  tombstoneAfter,
  transcriptPath,
  TranscriptWriter,
} = await import('../../link/src/harness/store/transcript.ts')
const { listTraceSessionIds, offloadToolOutput, readSessionTraces, recordTurnTrace } = await import(
  '../../link/src/harness/store/traces.ts'
)
const {
  deleteSave,
  ensureWaifufyTranscript,
  getSave,
  listSaves,
  loadContext,
  loadHistory,
  remember,
  renameSave,
  saveMeta,
  THUMBS_DIR,
} = await import('../../link/src/saves.ts')
const { casualBlock } = await import('../../link/src/casual/block.ts')

after(() => {
  rmSync(tempDir, { recursive: true, force: true })
  rmSync(claudeDir, { recursive: true, force: true })
  rmSync(workDir, { recursive: true, force: true })
})

describe('M1 transcript, traces, offload & saves dual-store', () => {
  test('ID_RE validation, 10 record types, corrupt trailing-line tolerance, tombstones & canonical messages', async () => {
    assert.equal(isSessionId('../escape'), false)
    assert.equal(isSessionId('a/b'), false)
    assert.equal(isSessionId(''), false)
    assert.throws(() => transcriptPath('../escape'))

    const sid = 'sess-' + randomUUID()
    const writer = new TranscriptWriter(sid)
    const u1 = randomUUID()
    const a1 = randomUUID()
    const u2 = randomUUID()
    const a2 = randomUUID()

    await writer.appendBatch([
      { type: 'meta', uuid: randomUUID(), ts: 1, sessionId: sid, cwd: workDir, engine: 'waifufy', createdAt: 1 },
      { type: 'user', uuid: u1, ts: 2, mode: 'work', text: 'first prompt' },
      {
        type: 'assistant',
        uuid: a1,
        ts: 3,
        mode: 'work',
        text: 'let me read',
        reasoning: { provider: 'anthropic', text: 'think', opaque: { type: 'thinking', signature: 's' } },
      },
      { type: 'tool_use', uuid: randomUUID(), ts: 4, mode: 'work', id: 'tu1', name: 'Read', input: { file_path: 'a.txt' } },
      { type: 'tool_result', uuid: randomUUID(), ts: 5, mode: 'work', id: 'tu1', name: 'Read', output: 'HUGE_BODY', isError: false },
      { type: 'microcompact_boundary', uuid: randomUUID(), ts: 6, clearedToolUseIds: ['tu1'], savedTokensEst: 100 },
      { type: 'mode_switch', uuid: randomUUID(), ts: 7, from: 'work', to: 'casual' },
      { type: 'user', uuid: u2, ts: 8, mode: 'casual', text: 'hi!' },
      { type: 'assistant', uuid: a2, ts: 9, mode: 'casual', text: '[smile] Hey!' },
      { type: 'assistant', uuid: 'aborted-msg', ts: 10, mode: 'casual', text: 'partial' },
      { type: 'tombstone', uuid: randomUUID(), ts: 11, targetUuid: 'aborted-msg', reason: 'abort' },
    ])

    // Simulate a trailing corrupt line from a mid-write crash
    appendFileSync(transcriptPath(sid), '{"type":"assistant","uuid":"broken\n', 'utf8')

    const { active } = await readTranscript(sid)
    assert.equal(active.some((r) => r.uuid === 'aborted-msg'), false)

    const forOpenAi = toCanonicalMessages(active, 'openai-responses')
    assert.ok(!JSON.stringify(forOpenAi).includes('signature'))
    assert.ok(JSON.stringify(forOpenAi).includes('[Old tool result content cleared]'))

    const forAnthropic = toCanonicalMessages(active, 'anthropic')
    assert.ok(JSON.stringify(forAnthropic).includes('signature'))

    const pts = await rewindPoints(sid)
    assert.deepEqual(
      pts.map((p) => p.uuid),
      [u2, u1],
    )
    assert.equal(pts[1].before, undefined)
    assert.ok(pts[0].before)

    await tombstoneAfter(sid, u1, 'rewind')
    const afterRewind = await readTranscript(sid)
    assert.equal(afterRewind.active.some((r) => r.uuid === u2), false)
    assert.equal(afterRewind.active.some((r) => r.uuid === u1), true)
  })

  test('file_snapshot & rewindFiles supports dryRun, restore, new-file deletion, and symlink skipping', async () => {
    const sid = 'rewind-' + randomUUID()
    const writer = new TranscriptWriter(sid)
    const existingFile = join(workDir, 'existing.txt')
    const createdFile = join(workDir, 'created.txt')
    const linkTarget = join(workDir, 'real-target.txt')
    const symPath = join(workDir, 'sym-link.txt')
    writeFileSync(existingFile, 'v1\nline2\n', 'utf8')
    writeFileSync(linkTarget, 'keep-me\n', 'utf8')
    let hasSymlink = false
    try {
      symlinkSync(linkTarget, symPath)
      hasSymlink = true
    } catch {
      // Windows without Developer Mode may disallow symlink creation; skip symlink assertion in that case
    }

    const p1 = randomUUID()
    await writer.appendBatch([
      { type: 'meta', uuid: randomUUID(), ts: 1, sessionId: sid, cwd: workDir, engine: 'waifufy', createdAt: 1 },
      { type: 'user', uuid: p1, ts: 2, mode: 'work', text: 'edit files' },
      {
        type: 'file_snapshot',
        uuid: randomUUID(),
        ts: 3,
        promptUuid: p1,
        filePath: existingFile,
        existed: true,
        contentBase64: Buffer.from('v1\nline2\n', 'utf8').toString('base64'),
      },
      {
        type: 'file_snapshot',
        uuid: randomUUID(),
        ts: 4,
        promptUuid: p1,
        filePath: createdFile,
        existed: false,
      },
      ...(hasSymlink
        ? [
            {
              type: 'file_snapshot',
              uuid: randomUUID(),
              ts: 5,
              promptUuid: p1,
              filePath: symPath,
              existed: true,
              contentBase64: Buffer.from('changed', 'utf8').toString('base64'),
            },
          ]
        : []),
    ])

    // Mutate files on disk
    writeFileSync(existingFile, 'v2-modified\nline2\nline3\n', 'utf8')
    writeFileSync(createdFile, 'brand new\n', 'utf8')

    const dry = await rewindFiles(sid, p1, { dryRun: true })
    assert.equal(dry.canRewind, true)
    assert.equal(dry.filesChanged?.length, 2)
    if (hasSymlink) assert.equal(dry.skippedLinks, 1)
    assert.equal(readFileSync(existingFile, 'utf8'), 'v2-modified\nline2\nline3\n')
    assert.equal(existsSync(createdFile), true)

    const applied = await rewindFiles(sid, p1, { dryRun: false })
    assert.equal(applied.canRewind, true)
    assert.equal(readFileSync(existingFile, 'utf8'), 'v1\nline2\n')
    assert.equal(existsSync(createdFile), false)
    if (hasSymlink) assert.equal(readFileSync(linkTarget, 'utf8'), 'keep-me\n')
  })

  test('traces.ts records traces with corrupt-tail tolerance and offloads large outputs', async () => {
    const sid = 'trace-' + randomUUID()
    await recordTurnTrace({
      sessionId: sid,
      turnId: 't1',
      ts: 100,
      endedAt: 200,
      durationMs: 100,
      mode: 'work',
      engine: 'waifufy',
      provider: 'openai-responses',
      model: 'gpt-6-luna',
      ok: true,
      interrupted: false,
      retries: 0,
      toolCalls: [{ id: 'tc1', name: 'Bash', durationMs: 40, ok: true, isError: false }],
      usage: { inputTokens: 10, outputTokens: 20, cacheRead: 0, cacheWrite: 0, costUsd: 0.001 },
    })
    appendFileSync(join(tempDir, 'traces', `${sid}.jsonl`), '{"broken":\n', 'utf8')

    const traces = await readSessionTraces(sid)
    assert.equal(traces.length, 1)
    assert.equal(traces[0].turnId, 't1')
    assert.ok((await listTraceSessionIds()).includes(sid))

    const small = await offloadToolOutput({ sessionId: sid, toolUseId: 't-small', toolName: 'Read', output: 'hello' })
    assert.equal(small.text, 'hello')
    assert.equal(small.offloadedPath, undefined)

    const bigText = 'A'.repeat(10_000) + 'MIDDLE' + 'Z'.repeat(15_000)
    const big = await offloadToolOutput({ sessionId: sid, toolUseId: 't-big', toolName: 'Bash', output: bigText, maxChars: 20_000 })
    assert.ok(big.offloadedPath && existsSync(big.offloadedPath))
    assert.ok(big.text.includes('<persisted-output'))
    assert.equal(readFileSync(big.offloadedPath, 'utf8'), bigText)
  })

  test('saves.ts dual-store lookup, renameSave, deleteSave thumb removal, awaited prune, and Claude import', async () => {
    // Seed a stale save (>24h old with no transcript) BEFORE saves.ts loads saves.json into memory
    const staleId = 'stale-' + randomUUID()
    writeFileSync(
      join(tempDir, 'saves.json'),
      JSON.stringify({
        version: 1,
        saves: [
          {
            id: staleId,
            cwd: workDir,
            createdAt: Date.now() - 48 * 60 * 60_000,
            playMs: 0,
            turns: 0,
            affection: 0,
            thumbV: 0,
            updatedAt: Date.now() - 48 * 60 * 60_000,
          },
        ],
        hidden: [],
      }),
    )

    const sid = 'save-' + randomUUID()
    const writer = new TranscriptWriter(sid)
    await writer.appendBatch([
      { type: 'meta', uuid: randomUUID(), ts: 10, sessionId: sid, cwd: workDir, engine: 'waifufy', createdAt: 10 },
      { type: 'user', uuid: randomUUID(), ts: 11, mode: 'work', text: 'hello world' },
      { type: 'assistant', uuid: randomUUID(), ts: 12, mode: 'work', text: '[smile] Hi Master!' },
      { type: 'compact_boundary', uuid: randomUUID(), ts: 13, summary: 'Summary here', keptFilePaths: [] },
      { type: 'user', uuid: randomUUID(), ts: 14, mode: 'casual', text: 'after compact' },
    ])
    await remember(sid, workDir)
    const thumbData = 'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64')
    await saveMeta(sid, { turns: 1, affectionPts: 3 }, thumbData, workDir)
    assert.ok(existsSync(join(THUMBS_DIR, `${sid}.jpg`)))

    const save = await getSave(sid, workDir)
    assert.equal(save?.title, 'hello world')

    await renameSave(sid, 'Renamed Save')
    assert.equal((await getSave(sid, workDir))?.title, 'Renamed Save')

    const ctx = await loadContext(sid, workDir)
    assert.deepEqual(
      ctx.map((e) => e.text),
      ['Summary here', 'after compact'],
    )
    const fullHist = await loadHistory(sid, workDir)
    assert.ok(fullHist.some((e) => e.text === 'Hi Master!'))

    const listed = await listSaves()
    assert.ok(listed.some((s) => s.id === sid))
    const regPath = join(tempDir, 'saves.json')
    const regAfter = JSON.parse(readFileSync(regPath, 'utf8'))
    assert.equal(regAfter.saves.some((s) => s.id === staleId), false)

    await deleteSave(sid)
    assert.equal(existsSync(join(THUMBS_DIR, `${sid}.jpg`)), false)

    // Claude transcript auto-import
    const claudeId = 'claude-' + randomUUID()
    const projDir = join(claudeDir, 'projects', workDir.replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(projDir, { recursive: true })
    const claudeLines = [
      { type: 'user', uuid: 'c1', parentUuid: null, cwd: workDir, message: { role: 'user', content: 'work msg' } },
      { type: 'assistant', uuid: 'c2', parentUuid: 'c1', message: { role: 'assistant', model: 'claude', content: [{ type: 'text', text: 'work ans' }] } },
      { type: 'system', subtype: 'compact_boundary', uuid: 'cb1', parentUuid: null, logicalParentUuid: 'c2', content: 'Compacted' },
      { type: 'user', uuid: 'cs1', parentUuid: 'cb1', isCompactSummary: true, message: { role: 'user', content: 'Compacted summary' } },
      { type: 'user', uuid: 'c3', parentUuid: 'cs1', message: { role: 'user', content: casualBlock('yo', 'hey!') } },
    ]
    writeFileSync(join(projDir, `${claudeId}.jsonl`), claudeLines.map((l) => JSON.stringify(l)).join('\n') + '\n')

    assert.equal(await ensureWaifufyTranscript(claudeId, workDir), true)
    assert.equal(hasTranscript(claudeId), true)
    // Idempotent second call
    assert.equal(await ensureWaifufyTranscript(claudeId, workDir), false)
    const importedCtx = await loadContext(claudeId, workDir)
    assert.deepEqual(
      importedCtx.map((e) => e.text),
      ['Compacted summary', 'yo', 'hey!'],
    )
    const importedAll = await loadHistory(claudeId, workDir)
    assert.ok(importedAll.some((e) => e.text === 'work ans'))
  })
})
