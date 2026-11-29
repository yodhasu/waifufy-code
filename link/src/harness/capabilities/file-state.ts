import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, readFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'

export type FileReadRecord = {
  path: string
  mtimeMs: number
  size: number
  hash: string
  readAt: number
  fullRead: boolean
}

export type SnapshotData = {
  filePath: string
  existed: boolean
  contentBase64?: string
  hash?: string
}

const MAX_SNAPSHOT_BYTES = 10 * 1024 * 1024

function normKey(p: string): string {
  const abs = resolve(p)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

export function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

export class ReadFileState {
  private files = new Map<string, FileReadRecord>()

  recordRead(filePath: string, buf: Buffer, mtimeMs: number, fullRead: boolean): FileReadRecord {
    const abs = resolve(filePath)
    const rec: FileReadRecord = {
      path: abs,
      mtimeMs,
      size: buf.length,
      hash: sha256Buffer(buf),
      readAt: Date.now(),
      fullRead,
    }
    this.files.set(normKey(abs), rec)
    return rec
  }

  get(filePath: string): FileReadRecord | undefined {
    return this.files.get(normKey(filePath))
  }

  hasRead(filePath: string): boolean {
    return this.files.has(normKey(filePath))
  }

  recentPaths(limit = 10): string[] {
    return [...this.files.values()]
      .sort((a, b) => b.readAt - a.readAt)
      .slice(0, limit)
      .map((r) => r.path)
  }

  async isUnchanged(filePath: string): Promise<boolean> {
    const prev = this.get(filePath)
    if (!prev || !prev.fullRead) return false
    try {
      const st = await stat(prev.path)
      if (st.size !== prev.size) return false
      if (Math.abs(st.mtimeMs - prev.mtimeMs) < 1) return true
      const buf = await readFile(prev.path)
      return sha256Buffer(buf) === prev.hash
    } catch {
      return false
    }
  }

  async checkStaleForEdit(filePath: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const abs = resolve(filePath)
    const prev = this.get(abs)
    if (!prev) {
      return { ok: false, reason: `File "${abs}" has not been read yet in this session. Read it with the Read tool before editing.` }
    }
    if (!existsSync(abs)) {
      return { ok: false, reason: `File "${abs}" no longer exists on disk. Re-read or use Write to recreate it.` }
    }
    try {
      const st = await stat(abs)
      if (st.size === prev.size && Math.abs(st.mtimeMs - prev.mtimeMs) < 2) {
        return { ok: true }
      }
      const buf = await readFile(abs)
      const curHash = sha256Buffer(buf)
      if (curHash === prev.hash) {
        prev.mtimeMs = st.mtimeMs
        return { ok: true }
      }
      return {
        ok: false,
        reason: `File "${abs}" has been modified since it was last read. Re-read the file with Read before editing so you don't overwrite newer changes.`,
      }
    } catch (e) {
      return { ok: false, reason: `Could not stat "${abs}": ${e instanceof Error ? e.message : String(e)}` }
    }
  }

  async captureSnapshot(filePath: string): Promise<SnapshotData> {
    const abs = resolve(filePath)
    if (!existsSync(abs)) {
      return { filePath: abs, existed: false }
    }
    try {
      const lst = await lstat(abs)
      if (lst.isSymbolicLink() || !lst.isFile()) {
        return { filePath: abs, existed: true }
      }
      if (lst.size > MAX_SNAPSHOT_BYTES) {
        return { filePath: abs, existed: true }
      }
      const buf = await readFile(abs)
      return {
        filePath: abs,
        existed: true,
        contentBase64: buf.toString('base64'),
        hash: sha256Buffer(buf),
      }
    } catch {
      return { filePath: abs, existed: false }
    }
  }

  clear(): void {
    this.files.clear()
  }
}
