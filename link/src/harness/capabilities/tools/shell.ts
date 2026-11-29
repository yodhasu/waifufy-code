import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { assertBashNotTargetingDreams } from '../../dreaming/isolation.ts'
import { offloadToolOutput } from '../../store/traces.ts'
import type { HarnessTool, ToolResult } from '../registry.ts'

const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 600_000
const MAX_BUFFER_CHARS = 512_000

export function createBashTool(): HarnessTool {
  return {
    name: 'Bash',
    aliases: ['shell', 'run_command'],
    description: 'Execute a shell command in the session working directory. Supports timeout and run_in_background.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute.' },
        description: { type: 'string', description: 'Short human-readable description of what the command does.' },
        timeout: { type: 'number', description: 'Timeout in milliseconds (default 120000, max 600000).' },
        run_in_background: { type: 'boolean', description: 'Run command in background and return its task id.' },
      },
      required: ['command'],
    },
    isConcurrencySafe: () => false,
    isReadOnly: () => false,
    isDestructive: () => true,
    async run(input, ctx): Promise<ToolResult> {
      const command = typeof input.command === 'string' ? input.command.trim() : ''
      if (!command) return { output: 'command is required.', isError: true }
      assertBashNotTargetingDreams(command, ctx.cwd)

      const timeoutMs =
        typeof input.timeout === 'number' && input.timeout > 0
          ? Math.min(Math.floor(input.timeout), MAX_TIMEOUT_MS)
          : DEFAULT_TIMEOUT_MS
      const bg = input.run_in_background === true
      const desc = typeof input.description === 'string' && input.description.trim() ? input.description.trim() : command.slice(0, 80)

      const isWin = process.platform === 'win32'
      const child = isWin
        ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], {
            cwd: ctx.cwd,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        : spawn('/bin/bash', ['-lc', command], {
            cwd: ctx.cwd,
            stdio: ['ignore', 'pipe', 'pipe'],
          })

      let out = ''
      const append = (chunk: Buffer) => {
        if (out.length < MAX_BUFFER_CHARS) out += chunk.toString('utf8')
      }
      child.stdout.on('data', append)
      child.stderr.on('data', append)

      const taskId = `bash-${randomUUID().slice(0, 8)}`
      const killChild = () => {
        try {
          if (isWin && child.pid) {
            spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
          } else {
            child.kill('SIGTERM')
          }
        } catch {
          // ignore
        }
      }

      if (bg) {
        const bgStarted = Date.now()
        ctx.registerBgTask(
          { id: taskId, type: 'local_bash', description: desc, status: 'running' },
          killChild,
        )
        child.on('close', (code) => {
          ctx.updateBgTask(taskId, {
            status: code === 0 ? 'completed' : 'failed',
            ms: Date.now() - bgStarted,
            summary: out.slice(-400).trim() || `exit ${code ?? 0}`,
          })
        })
        child.on('error', (e) => {
          ctx.updateBgTask(taskId, { status: 'failed', ms: Date.now() - bgStarted, error: e.message })
        })
        return { output: `Started background command (${taskId}): ${desc}` }
      }

      const result = await new Promise<{ code: number; timedOut: boolean; aborted: boolean }>((done) => {
        let settled = false
        const finish = (code: number, timedOut = false, aborted = false) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          ctx.signal.removeEventListener('abort', onAbort)
          done({ code, timedOut, aborted })
        }
        const onAbort = () => {
          killChild()
          finish(130, false, true)
        }
        ctx.signal.addEventListener('abort', onAbort, { once: true })
        const timer = setTimeout(() => {
          killChild()
          finish(124, true, false)
        }, timeoutMs)

        child.on('error', (e) => {
          out += `\n[spawn error] ${e.message}`
          finish(1)
        })
        child.on('close', (code) => finish(code ?? 0))
      })

      const header = result.aborted
        ? '[aborted]\n'
        : result.timedOut
          ? `[timed out after ${timeoutMs}ms]\n`
          : result.code !== 0
            ? `[exit code ${result.code}]\n`
            : ''
      const combined = (header + (out.trim() || '(no output)')).trim()
      const offloaded = await offloadToolOutput({
        sessionId: ctx.sessionId,
        toolUseId: taskId,
        toolName: 'Bash',
        output: combined,
      })

      return {
        output: offloaded.text,
        isError: result.code !== 0 || result.timedOut || result.aborted,
        ...(offloaded.offloadedPath ? { metadata: { offloadedPath: offloaded.offloadedPath } } : {}),
      }
    },
  }
}
