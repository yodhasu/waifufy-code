import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'

const tempDir = mkdtempSync(join(tmpdir(), 'wc-m1-dreaming-'))
const workDir = mkdtempSync(join(tmpdir(), 'wc-m1-dream-cwd-'))
process.env.WC_DATA_DIR = tempDir

const {
  assertBashNotTargetingDreams,
  assertNotDreamsPath,
  DreamsIsolationError,
  filterDreamsPaths,
  isDreamsPath,
  resolveDreamsDir,
} = await import('../../link/src/harness/dreaming/isolation.ts')
const {
  applyOverlayPatches,
  createOverlayBackup,
  listOverlayBackups,
  loadOverlays,
  resolveOverlaysDir,
  rollbackOverlays,
  validateOverlayTargetPath,
} = await import('../../link/src/harness/dreaming/overlays.ts')

after(() => {
  rmSync(tempDir, { recursive: true, force: true })
  rmSync(workDir, { recursive: true, force: true })
})

describe('M1 Dreaming isolation & overlays foundation', () => {
  test('isolation blocks DATA_DIR/dreams/ via relative, ~, env vars, symlinks, and Bash commands while allowing dreaming/ source & overlays/', () => {
    const dreamsDir = resolveDreamsDir()
    mkdirSync(join(dreamsDir, 'pending'), { recursive: true })
    const overlayFile = join(resolveOverlaysDir(), 'prompts', 'hint.md')

    // Direct, non-existent leaf, and relative .. traversal
    assert.equal(isDreamsPath(dreamsDir, workDir), true)
    assert.equal(isDreamsPath(join(dreamsDir, 'pending', 'd1.json'), workDir), true)
    assert.equal(isDreamsPath(join(dreamsDir, 'nonexistent-sub', 'deep', 'x.json'), workDir), true)
    assert.throws(
      () => assertNotDreamsPath(join(dreamsDir, 'pending', 'd1.json'), workDir, 'Read'),
      DreamsIsolationError,
    )

    // Env variable expansion (%WC_DATA_DIR% and $WC_DATA_DIR)
    assert.equal(isDreamsPath('%WC_DATA_DIR%\\dreams\\pending\\d1.json', workDir), true)
    assert.equal(isDreamsPath('$WC_DATA_DIR/dreams/pending/d1.json', workDir), true)
    assert.equal(isDreamsPath('$env:WC_DATA_DIR\\dreams\\approved\\d2.json', workDir), true)

    // Overlays and source code under dreaming/ MUST be allowed
    assert.equal(isDreamsPath(overlayFile, workDir), false)
    assert.doesNotThrow(() => assertNotDreamsPath(overlayFile, workDir, 'Read'))
    assert.doesNotThrow(() => assertNotDreamsPath('link/src/harness/dreaming/isolation.ts', workDir, 'Read'))

    // Bash command checks
    assert.throws(() => assertBashNotTargetingDreams(`cat "${join(dreamsDir, 'pending', 'a.json')}"`, workDir), DreamsIsolationError)
    assert.throws(() => assertBashNotTargetingDreams('ls $WC_DATA_DIR/dreams/pending', workDir), DreamsIsolationError)
    assert.throws(() => assertBashNotTargetingDreams('Get-Content %WC_DATA_DIR%\\dreams\\d.json', workDir), DreamsIsolationError)
    assert.doesNotThrow(() => assertBashNotTargetingDreams('node --test link/src/harness/dreaming/isolation.ts', workDir))
    assert.doesNotThrow(() => assertBashNotTargetingDreams('git commit -m "implement dreaming foundation"', workDir))

    // Symlink escape check (best-effort if OS permits symlink creation)
    const symEscape = join(workDir, 'escape-link')
    try {
      symlinkSync(dreamsDir, symEscape, process.platform === 'win32' ? 'junction' : 'dir')
      assert.equal(isDreamsPath(join(symEscape, 'pending', 'd1.json'), workDir), true)
      assert.throws(() => assertNotDreamsPath(join(symEscape, 'pending', 'd1.json'), workDir, 'Grep'), DreamsIsolationError)
    } catch {
      // Skip symlink test on restricted Windows accounts
    }

    // filterDreamsPaths
    const filtered = filterDreamsPaths([overlayFile, join(dreamsDir, 'pending', 'd1.json'), join(workDir, 'a.ts')], workDir)
    assert.deepEqual(filtered, [overlayFile, join(workDir, 'a.ts')])
  })

  test('overlays validates paths, loads sorted overlays, backs up, auto-rolls back on error, and supports rollbackOverlays', async () => {
    const overlaysDir = resolveOverlaysDir()
    assert.throws(() => validateOverlayTargetPath('../escape.md', overlaysDir))
    assert.throws(() => validateOverlayTargetPath('/abs/prompts/a.md', overlaysDir))
    assert.throws(() => validateOverlayTargetPath('C:\\prompts\\a.md', overlaysDir))
    assert.throws(() => validateOverlayTargetPath('unknown/file.txt', overlaysDir))

    // Initial seed
    const b1 = await applyOverlayPatches(
      [
        { dreamId: 'd1', patch: { targetPath: 'prompts/b-note.md', op: 'upsert', content: 'Rule B' } },
        { dreamId: 'd2', patch: { targetPath: 'prompts/a-note.md', op: 'upsert', content: 'Rule A' } },
        { dreamId: 'd3', patch: { targetPath: 'recipes/build.txt', op: 'upsert', content: 'npm run check' } },
        { dreamId: 'd4', patch: { targetPath: 'skills/fast-check/SKILL.md', op: 'upsert', content: '# Fast Check' } },
        {
          dreamId: 'd5',
          patch: {
            targetPath: 'rules.json',
            op: 'upsert',
            content: JSON.stringify([{ id: 'r1', kind: 'retry', action: 'backoff', enabled: true, updatedAt: 1 }]),
          },
        },
      ],
      overlaysDir,
    )
    assert.ok(b1.backupId)

    const loaded = await loadOverlays(overlaysDir)
    assert.deepEqual(
      loaded.prompts.map((p) => p.name),
      ['a-note.md', 'b-note.md'],
    )
    assert.equal(loaded.recipes[0].content, 'npm run check')
    assert.equal(loaded.skills[0].name, 'fast-check')
    assert.equal(loaded.rules.length, 1)
    assert.equal(loaded.warnings.length, 0)

    // Failed second batch (second patch invalid) must auto-rollback first patch!
    await assert.rejects(
      applyOverlayPatches(
        [
          { dreamId: 'd6', patch: { targetPath: 'prompts/a-note.md', op: 'upsert', content: 'MUTATED' } },
          { dreamId: 'd7', patch: { targetPath: 'prompts/c-note.md', op: 'upsert', content: undefined } },
        ],
        overlaysDir,
      ),
    )
    const afterFailedBatch = await loadOverlays(overlaysDir)
    assert.equal(afterFailedBatch.prompts.find((p) => p.name === 'a-note.md')?.content, 'Rule A')

    // Valid second batch -> then manual rollbackOverlays() restores v1
    const b2 = await applyOverlayPatches(
      [{ dreamId: 'd8', patch: { targetPath: 'prompts/a-note.md', op: 'append', content: 'Rule A2' } }],
      overlaysDir,
    )
    assert.equal((await loadOverlays(overlaysDir)).prompts.find((p) => p.name === 'a-note.md')?.content, 'Rule A\nRule A2')

    const backups = await listOverlayBackups(overlaysDir)
    assert.ok(backups.length >= 2)
    await rollbackOverlays(b2.backupId, overlaysDir)
    assert.equal((await loadOverlays(overlaysDir)).prompts.find((p) => p.name === 'a-note.md')?.content, 'Rule A')

    // Corrupt rules.json degrades gracefully with a warning
    writeFileSync(join(overlaysDir, 'rules.json'), '{not-valid-json', 'utf8')
    const corruptLoaded = await loadOverlays(overlaysDir)
    assert.deepEqual(corruptLoaded.rules, [])
    assert.equal(corruptLoaded.warnings.length, 1)

    // Rollback to b1 clears everything cleanly
    const cleanBackup = await createOverlayBackup(['manual'], 'before rollback', overlaysDir)
    assert.ok(existsSync(join(overlaysDir, 'backups', cleanBackup, 'manifest.json')))
    await rollbackOverlays(b1.backupId, overlaysDir)
    const emptied = await loadOverlays(overlaysDir)
    assert.equal(emptied.prompts.length, 0)
    assert.equal(emptied.rules.length, 0)
  })
})
