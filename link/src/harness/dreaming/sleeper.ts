import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DreamArtifact } from '../../protocol.ts'
import { resolveDreamsDir } from './isolation.ts'
import { applyOverlayPatches, resolveOverlaysDir } from './overlays.ts'

export type SleepRunResult = {
  applied: DreamArtifact[]
  failed: { dream: DreamArtifact; error: string }[]
}

/**
 * Isolated, persona-free Sleeper agent: checks DATA_DIR/dreams/approved/ and applies each
 * user-approved dream strictly to live runtime overlays in DATA_DIR/harness-overlays/ (with backup
 * and rollback). Never modifies app source code or requires reinstall.
 */
export async function runSleeper(opts: { dreamsDir?: string; overlaysDir?: string } = {}): Promise<SleepRunResult> {
  const dreamsDir = resolveDreamsDir(opts.dreamsDir)
  const overlaysDir = resolveOverlaysDir(opts.overlaysDir)
  const approvedDir = join(dreamsDir, 'approved')
  const appliedDir = join(dreamsDir, 'applied')
  await mkdir(approvedDir, { recursive: true })
  await mkdir(appliedDir, { recursive: true })

  const entries = (await readdir(approvedDir, { withFileTypes: true }).catch(() => []))
    .filter((e) => e.isFile() && e.name.endsWith('.json'))
    .map((e) => e.name)
    .sort()

  const applied: DreamArtifact[] = []
  const failed: { dream: DreamArtifact; error: string }[] = []

  for (const name of entries) {
    const srcPath = join(approvedDir, name)
    if (!existsSync(srcPath)) continue
    let dream: DreamArtifact
    try {
      dream = JSON.parse(await readFile(srcPath, 'utf8')) as DreamArtifact
    } catch {
      continue
    }

    try {
      const res = await applyOverlayPatches([{ dreamId: dream.id, patch: dream.patch }], overlaysDir)
      const done: DreamArtifact = {
        ...dream,
        status: 'applied',
        appliedAt: Date.now(),
        backupId: res.backupId,
        error: undefined,
      }
      const destPath = join(appliedDir, `${dream.id}.json`)
      const tmp = `${destPath}.${process.pid}.tmp`
      await writeFile(tmp, JSON.stringify(done, null, 2) + '\n', 'utf8')
      await rename(tmp, destPath)
      await rm(srcPath, { force: true })
      applied.push(done)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      const errored: DreamArtifact = { ...dream, error: msg }
      await writeFile(srcPath, JSON.stringify(errored, null, 2) + '\n', 'utf8').catch(() => {})
      failed.push({ dream: errored, error: msg })
    }
  }

  return { applied, failed }
}
