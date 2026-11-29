import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DreamArtifact, DreamState, DreamStatus, Settings } from '../../protocol.ts'
import { resolveDreamsDir } from './isolation.ts'
import { listOverlayBackups, resolveOverlaysDir, rollbackOverlays } from './overlays.ts'
import { runDreamer } from './dreamer.ts'
import { runSleeper } from './sleeper.ts'

const STATUS_DIRS: DreamStatus[] = ['pending', 'approved', 'applied', 'rejected']

async function readBucket(dreamsDir: string, status: DreamStatus): Promise<DreamArtifact[]> {
  const dir = join(dreamsDir, status)
  if (!existsSync(dir)) return []
  const names = (await readdir(dir, { withFileTypes: true }).catch(() => []))
    .filter((e) => e.isFile() && e.name.endsWith('.json'))
    .map((e) => e.name)
  const out: DreamArtifact[] = []
  for (const n of names) {
    try {
      const parsed = JSON.parse(await readFile(join(dir, n), 'utf8')) as DreamArtifact
      if (parsed && typeof parsed.id === 'string') out.push({ ...parsed, status })
    } catch {
      // skip corrupt dream file
    }
  }
  return out.sort((a, b) => b.createdAt - a.createdAt)
}

export async function getDreamState(opts: { dreamsDir?: string; overlaysDir?: string } = {}): Promise<DreamState> {
  const dreamsDir = resolveDreamsDir(opts.dreamsDir)
  const overlaysDir = resolveOverlaysDir(opts.overlaysDir)
  const [pending, approved, applied, rejected, backups] = await Promise.all([
    readBucket(dreamsDir, 'pending'),
    readBucket(dreamsDir, 'approved'),
    readBucket(dreamsDir, 'applied'),
    readBucket(dreamsDir, 'rejected'),
    listOverlayBackups(overlaysDir),
  ])
  return { pending, approved, applied, rejected, backups, running: cycleRunning }
}

async function moveDream(id: string, from: DreamStatus, to: DreamStatus, dreamsDir?: string): Promise<DreamArtifact> {
  if (!/^[\w.-]{1,120}$/.test(id)) throw new Error(`Invalid dream id: ${id}`)
  const base = resolveDreamsDir(dreamsDir)
  const src = join(base, from, `${id}.json`)
  if (!existsSync(src)) throw new Error(`Dream "${id}" not found in ${from}.`)
  const parsed = JSON.parse(await readFile(src, 'utf8')) as DreamArtifact
  const updated: DreamArtifact = { ...parsed, status: to }
  const destDir = join(base, to)
  await mkdir(destDir, { recursive: true })
  const dest = join(destDir, `${id}.json`)
  const tmp = `${dest}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(updated, null, 2) + '\n', 'utf8')
  await rename(tmp, dest)
  await rm(src, { force: true })
  return updated
}

export function approveDream(id: string, dreamsDir?: string): Promise<DreamArtifact> {
  return moveDream(id, 'pending', 'approved', dreamsDir)
}

export function rejectDream(id: string, dreamsDir?: string): Promise<DreamArtifact> {
  return moveDream(id, 'pending', 'rejected', dreamsDir)
}

export async function rollbackDreamBackup(backupId?: string, overlaysDir?: string): Promise<{ backupId: string }> {
  return rollbackOverlays(backupId, overlaysDir)
}

let cycleRunning = false

/**
 * Runs the exact Sleep -> Dreaming loop:
 *   1. sleep: check approved dreams and apply them to live runtime overlays
 *   2. dreaming: audit new traces and create pending dreams if needed
 */
export async function runDreamCycle(opts: {
  settings: Settings
  dreamsDir?: string
  overlaysDir?: string
  useModel?: boolean
  signal?: AbortSignal
}): Promise<{ appliedCount: number; createdCount: number; state: DreamState }> {
  if (cycleRunning) {
    return { appliedCount: 0, createdCount: 0, state: await getDreamState(opts) }
  }
  cycleRunning = true
  try {
    // Ensure all bucket directories exist
    const base = resolveDreamsDir(opts.dreamsDir)
    await Promise.all(STATUS_DIRS.map((s) => mkdir(join(base, s), { recursive: true })))

    // Step A: sleep -> check for approved dreams and apply live overlays
    const sleepRes = await runSleeper({ dreamsDir: opts.dreamsDir, overlaysDir: opts.overlaysDir })
    // Step B: dreaming -> audit new traces and create pending dreams if needed
    const created = await runDreamer({
      settings: opts.settings,
      dreamsDir: opts.dreamsDir,
      useModel: opts.useModel,
      signal: opts.signal,
    })

    const state = await getDreamState({ dreamsDir: opts.dreamsDir, overlaysDir: opts.overlaysDir })
    return { appliedCount: sleepRes.applied.length, createdCount: created.length, state }
  } finally {
    cycleRunning = false
  }
}
