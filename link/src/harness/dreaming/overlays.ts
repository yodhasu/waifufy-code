import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { cp, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { DreamPatch, OverlayBackup } from '../../protocol.ts'
import { OVERLAYS_DIR } from '../../settings.ts'

export type OverlayRule = {
  id: string
  kind: 'retry' | 'permission' | 'tool_hint'
  match?: string
  action: string
  enabled: boolean
  updatedAt: number
}

export type LoadedOverlays = {
  prompts: { name: string; content: string }[]
  recipes: { name: string; content: string }[]
  skills: { name: string; path: string; content: string }[]
  rules: OverlayRule[]
  warnings: string[]
}

const OVERLAY_ITEMS = ['prompts', 'recipes', 'skills', 'rules.json'] as const

export function resolveOverlaysDir(overlaysDir?: string): string {
  if (overlaysDir) return resolve(overlaysDir)
  if (process.env.WC_DATA_DIR) return resolve(join(process.env.WC_DATA_DIR, 'harness-overlays'))
  return resolve(OVERLAYS_DIR)
}

async function atomicWriteText(targetPath: string, content: string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true })
  const tmp = `${targetPath}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, content, 'utf8')
    await rename(tmp, targetPath)
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {})
    throw e
  }
}

export function validateOverlayTargetPath(targetPath: string, overlaysDir?: string): string {
  const base = resolveOverlaysDir(overlaysDir)
  const raw = targetPath.trim().replaceAll('\\', '/')
  if (!raw || raw.startsWith('/') || /^[a-zA-Z]:/.test(raw)) {
    throw new Error(`Invalid overlay target path "${targetPath}": must be relative.`)
  }
  const segments = raw.split('/').filter(Boolean)
  if (segments.length === 0 || segments.some((s) => s === '.' || s === '..')) {
    throw new Error(`Invalid overlay target path "${targetPath}": path traversal is forbidden.`)
  }

  const root = segments[0]!
  const ok =
    (root === 'rules.json' && segments.length === 1) ||
    (root === 'prompts' && segments.length === 2 && /\.md$/i.test(segments[1]!)) ||
    (root === 'recipes' && segments.length >= 2) ||
    (root === 'skills' && segments.length >= 3)

  if (!ok) {
    throw new Error(
      `Invalid overlay target path "${targetPath}": must target prompts/*.md, recipes/*, skills/<name>/*, or rules.json.`,
    )
  }

  const resolved = resolve(base, ...segments)
  const rel = relative(base, resolved)
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
    throw new Error(`Overlay target path "${targetPath}" escapes overlays directory.`)
  }
  return resolved
}

async function listFilesSorted(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return []
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  return entries
    .filter((e) => e.isFile())
    .map((e) => e.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

export async function loadOverlays(overlaysDir?: string): Promise<LoadedOverlays> {
  const base = resolveOverlaysDir(overlaysDir)
  const warnings: string[] = []
  const prompts: { name: string; content: string }[] = []
  const recipes: { name: string; content: string }[] = []
  const skills: { name: string; path: string; content: string }[] = []
  let rules: OverlayRule[] = []

  const promptsDir = join(base, 'prompts')
  for (const name of await listFilesSorted(promptsDir)) {
    if (!name.toLowerCase().endsWith('.md')) continue
    try {
      const content = await readFile(join(promptsDir, name), 'utf8')
      prompts.push({ name, content })
    } catch (e) {
      warnings.push(`Failed reading overlay prompt ${name}: ${e instanceof Error ? e.message : e}`)
    }
  }

  const recipesDir = join(base, 'recipes')
  for (const name of await listFilesSorted(recipesDir)) {
    try {
      const content = await readFile(join(recipesDir, name), 'utf8')
      recipes.push({ name, content })
    } catch (e) {
      warnings.push(`Failed reading overlay recipe ${name}: ${e instanceof Error ? e.message : e}`)
    }
  }

  const skillsDir = join(base, 'skills')
  if (existsSync(skillsDir)) {
    const skillDirs = (await readdir(skillsDir, { withFileTypes: true }).catch(() => []))
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    for (const name of skillDirs) {
      const skillFile = join(skillsDir, name, 'SKILL.md')
      if (!existsSync(skillFile)) continue
      try {
        const content = await readFile(skillFile, 'utf8')
        skills.push({ name, path: skillFile, content })
      } catch (e) {
        warnings.push(`Failed reading overlay skill ${name}: ${e instanceof Error ? e.message : e}`)
      }
    }
  }

  const rulesFile = join(base, 'rules.json')
  if (existsSync(rulesFile)) {
    try {
      const parsed: unknown = JSON.parse(await readFile(rulesFile, 'utf8'))
      if (Array.isArray(parsed)) {
        rules = parsed.filter(
          (r): r is OverlayRule =>
            !!r &&
            typeof r === 'object' &&
            typeof (r as OverlayRule).id === 'string' &&
            typeof (r as OverlayRule).action === 'string',
        )
      } else {
        warnings.push('Overlay rules.json must be a JSON array; ignoring corrupt contents.')
      }
    } catch (e) {
      warnings.push(`Failed parsing overlay rules.json: ${e instanceof Error ? e.message : e}`)
    }
  }

  return { prompts, recipes, skills, rules, warnings }
}

export async function listOverlayBackups(overlaysDir?: string): Promise<OverlayBackup[]> {
  const backupsDir = join(resolveOverlaysDir(overlaysDir), 'backups')
  if (!existsSync(backupsDir)) return []
  const dirs = await readdir(backupsDir, { withFileTypes: true }).catch(() => [])
  const out: OverlayBackup[] = []
  for (const d of dirs) {
    if (!d.isDirectory()) continue
    const manifestPath = join(backupsDir, d.name, 'manifest.json')
    if (!existsSync(manifestPath)) continue
    try {
      const m = JSON.parse(await readFile(manifestPath, 'utf8')) as Partial<OverlayBackup>
      if (typeof m.id === 'string' && typeof m.createdAt === 'number') {
        out.push({
          id: m.id,
          createdAt: m.createdAt,
          dreamIds: Array.isArray(m.dreamIds) ? m.dreamIds.filter((x): x is string => typeof x === 'string') : [],
          ...(typeof m.note === 'string' ? { note: m.note } : {}),
        })
      }
    } catch {
      // Ignore corrupt backup manifests
    }
  }
  return out.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1))
}

export async function createOverlayBackup(dreamIds: string[], note?: string, overlaysDir?: string): Promise<string> {
  const base = resolveOverlaysDir(overlaysDir)
  const backupId = `${Date.now()}-${randomUUID().slice(0, 8)}`
  const backupDir = join(base, 'backups', backupId)
  await mkdir(backupDir, { recursive: true })

  for (const item of OVERLAY_ITEMS) {
    const src = join(base, item)
    if (existsSync(src)) {
      await cp(src, join(backupDir, item), { recursive: true })
    }
  }

  const manifest: OverlayBackup = {
    id: backupId,
    createdAt: Date.now(),
    dreamIds: [...dreamIds],
    ...(note ? { note } : {}),
  }
  await atomicWriteText(join(backupDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  return backupId
}

let overlayQueue: Promise<unknown> = Promise.resolve()

function serialOverlay<T>(job: () => Promise<T>): Promise<T> {
  const run = overlayQueue.then(job)
  overlayQueue = run.catch(() => {})
  return run
}

async function restoreBackupUnlocked(backupId: string | undefined, base: string): Promise<{ backupId: string }> {
  const backups = await listOverlayBackups(base)
  const targetId = backupId ?? backups[0]?.id
  if (!targetId) {
    throw new Error('No overlay backup available to roll back to.')
  }
  const backupDir = join(base, 'backups', targetId)
  if (!existsSync(join(backupDir, 'manifest.json'))) {
    throw new Error(`Overlay backup "${targetId}" does not exist.`)
  }

  for (const item of OVERLAY_ITEMS) {
    const dest = join(base, item)
    const staged = `${dest}.${process.pid}.${randomUUID()}.restore`
    const saved = join(backupDir, item)
    try {
      if (existsSync(saved)) {
        await cp(saved, staged, { recursive: true })
        await rm(dest, { recursive: true, force: true })
        await rename(staged, dest)
      } else {
        await rm(dest, { recursive: true, force: true })
      }
    } catch (e) {
      await rm(staged, { recursive: true, force: true }).catch(() => {})
      throw e
    }
  }
  return { backupId: targetId }
}

export function applyOverlayPatches(
  patches: { dreamId: string; patch: DreamPatch }[],
  overlaysDir?: string,
): Promise<{ backupId: string }> {
  const base = resolveOverlaysDir(overlaysDir)
  return serialOverlay(async () => {
    const resolvedTargets = patches.map(({ patch }) => ({
      patch,
      absPath: validateOverlayTargetPath(patch.targetPath, base),
    }))
    const backupId = await createOverlayBackup(
      patches.map((p) => p.dreamId),
      `Pre-apply backup for ${patches.length} patch(es)`,
      base,
    )
    try {
      for (const { patch, absPath } of resolvedTargets) {
        if (patch.op === 'delete') {
          await rm(absPath, { force: true })
        } else if (patch.op === 'upsert') {
          if (typeof patch.content !== 'string') {
            throw new Error(`Overlay patch "${patch.targetPath}" (upsert) requires string content.`)
          }
          await atomicWriteText(absPath, patch.content)
        } else if (patch.op === 'append') {
          if (typeof patch.content !== 'string') {
            throw new Error(`Overlay patch "${patch.targetPath}" (append) requires string content.`)
          }
          const existing = existsSync(absPath) ? await readFile(absPath, 'utf8') : ''
          const sepStr = existing && !existing.endsWith('\n') ? '\n' : ''
          await atomicWriteText(absPath, `${existing}${sepStr}${patch.content}`)
        } else {
          throw new Error(`Unsupported overlay patch op: ${String((patch as { op?: unknown }).op)}`)
        }
      }
      return { backupId }
    } catch (e) {
      await restoreBackupUnlocked(backupId, base).catch(() => {})
      throw e
    }
  })
}

export function rollbackOverlays(backupId?: string, overlaysDir?: string): Promise<{ backupId: string }> {
  const base = resolveOverlaysDir(overlaysDir)
  return serialOverlay(() => restoreBackupUnlocked(backupId, base))
}
