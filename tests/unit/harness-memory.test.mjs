import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'

const tempDir = mkdtempSync(join(tmpdir(), 'wc-m1-memory-'))
process.env.WC_DATA_DIR = tempDir

const { closeSqliteMemory, openSqliteMemory, sanitizeFtsQuery } = await import('../../link/src/harness/store/memory.ts')
const { defaultSettings } = await import('../../link/src/settings.ts')
const { learn } = await import('../../link/src/casual/learn.ts')

after(() => {
  closeSqliteMemory()
  rmSync(tempDir, { recursive: true, force: true })
})

describe('M1 SQLite FTS5 memory store & v0.7 migration', () => {
  test('stores all 4 memory kinds (episodic with session_id/turn_id, semantic, preference, procedural) and recalls via FTS5', async () => {
    const m = openSqliteMemory('rem-fts')
    assert.ok(existsSync(m.dbPath))

    const sId = await m.addMemory('semantic', 'Their sister Mia lives in Osaka.', { source: 'test' })
    const pId = await m.addMemory('preference', 'Prefers concise diffs and zero corporate fluff.')
    const prId = await m.addMemory('procedural', 'Always run npm run check after editing TypeScript.')
    const eId = await m.addMemory('episodic', 'We debugged the streaming SSE parser together late at night.', {
      sessionId: 'sess-123',
      turnId: 'turn-456',
    })
    assert.ok(sId && pId && prId && eId)

    const eps = m.listByKind('episodic')
    assert.equal(eps.length, 1)
    assert.equal(eps[0].sessionId, 'sess-123')
    assert.equal(eps[0].turnId, 'turn-456')

    const prefHits = m.recallTyped('concise diffs', { kinds: ['preference'] })
    assert.equal(prefHits.length, 1)
    assert.equal(prefHits[0].uses, 1)

    const legacyHits = m.recall('is mia in osaka')
    assert.ok(legacyHits.some((h) => h.includes('Mia')))

    assert.equal(m.deleteMemory(prId), true)
    assert.equal(m.listByKind('procedural').length, 0)
  })

  test('CJK bigrams, single CJK char, and FTS5 punctuation queries never throw syntax errors', async () => {
    const m = openSqliteMemory('rem-cjk')
    await m.addMemory('semantic', '駅前のラーメン屋が大好きです')
    await m.addMemory('semantic', '東京タワーの近くに住んでいます')
    await m.addMemory('semantic', '猫を二匹飼っています')
    await m.addMemory('preference', 'Writes C++ and TypeScript')

    for (const badQuery of [
      '',
      '   ',
      '?',
      '!',
      '"unclosed quote',
      'AND OR NOT NEAR * : ^ ( ) - + /',
      'C++ ??? "hello"',
      'ラーメン',
      '東京タワー?',
      '猫',
    ]) {
      const sanitized = sanitizeFtsQuery(badQuery)
      assert.equal(typeof sanitized, 'string')
      assert.doesNotThrow(() => m.recallTyped(badQuery))
    }

    assert.ok(m.recallTyped('ラーメン').some((r) => r.text.includes('ラーメン')))
    assert.ok(m.recallTyped('東京タワー?').some((r) => r.text.includes('東京タワー')))
    assert.ok(m.recallTyped('猫').some((r) => r.text.includes('猫')))
  })

  test('non-destructive idempotent v0.7 JSON migration preserves legacy files and migrates all data', async () => {
    const slug = 'legacy-rem'
    const legacyDir = join(tempDir, 'memory', slug)
    mkdirSync(legacyDir, { recursive: true })

    writeFileSync(
      join(legacyDir, 'facts.json'),
      JSON.stringify({ list: [{ text: 'Drinks black coffee every morning.', at: 1000, uses: 3 }] }),
    )
    writeFileSync(
      join(legacyDir, 'episodes.json'),
      JSON.stringify({ list: [{ text: 'We celebrated a clean release.', at: 2000, sid: 's-old' }] }),
    )
    writeFileSync(
      join(legacyDir, 'notes.json'),
      JSON.stringify({ works: ['Teasing lightly'], avoid: ['Long bullet lists'] }),
    )
    writeFileSync(
      join(legacyDir, 'tune.json'),
      JSON.stringify({ rev: 2, style: 'Warm and brief.', examples: ['{you}: hi\n{name}: Hey!'], at: 3000 }),
    )
    writeFileSync(
      join(legacyDir, 'tune-history.jsonl'),
      JSON.stringify({ rev: 2, style: 'Warm and brief.', examples: [], at: 3000, reason: 'init', previous: { rev: 1 } }) + '\n',
    )
    writeFileSync(join(legacyDir, 'learn.json'), JSON.stringify({ learned: 4, lastRunAt: 4000 }))
    writeFileSync(
      join(legacyDir, 'journal.jsonl'),
      [
        JSON.stringify({ at: 5000, sid: 's1', you: 'hey', her: 'hi!' }),
        '{corrupt json line',
        JSON.stringify({ at: 5001, sid: 's1', you: '', her: 'checking in', own: true }),
      ].join('\n') + '\n',
    )
    writeFileSync(join(legacyDir, 'judge-log.jsonl'), JSON.stringify({ at: 6000, overall: 8 }) + '\n')

    const m = openSqliteMemory(slug)
    assert.equal(m.facts().length, 1)
    assert.equal(m.facts()[0].text, 'Drinks black coffee every morning.')
    assert.equal(m.facts()[0].uses, 3)
    assert.equal(m.episodes().length, 1)
    assert.equal(m.episodes()[0].sid, 's-old')
    assert.deepEqual(m.notes(), { works: ['Teasing lightly'], avoid: ['Long bullet lists'] })
    assert.equal(m.tune().style, 'Warm and brief.')
    assert.equal(m.tune().rev, 2)
    assert.equal(m.learnState().learned, 4)
    assert.equal(m.readJournal().length, 2)
    assert.equal(m.readJournal(1)[0].own, true)

    // Legacy files remain intact (non-destructive)
    assert.ok(existsSync(join(legacyDir, 'facts.json')))
    assert.ok(readFileSync(join(legacyDir, 'facts.json'), 'utf8').includes('black coffee'))

    // Re-opening is idempotent (no duplicate facts/episodes)
    closeSqliteMemory(slug)
    const m2 = openSqliteMemory(slug)
    assert.equal(m2.facts().length, 1)
    assert.equal(m2.episodes().length, 1)
  })

  test('casual/learn.ts works seamlessly with SqliteMemory', async () => {
    const m = openSqliteMemory('learn-sqlite')
    for (let i = 0; i < 6; i++) {
      await m.journal({ at: 1000 + i, you: `hello ${i}`, her: `hi ${i}` })
    }
    process.env.WC_MOCK = '1'
    try {
      const r = await learn({ settings: defaultSettings(), memory: m, idleMs: 60_000, force: true })
      assert.equal(r.skipped, 'the reflection was not JSON')
    } finally {
      delete process.env.WC_MOCK
    }
  })
})
