import { spawn } from 'node:child_process'

export type SandboxMcpBridge = {
  call(server: string, tool: string, args: Record<string, unknown>, pauseTimer: (paused: boolean) => void): Promise<unknown>
}

export type SandboxRunResult = {
  ok: boolean
  value?: unknown
  logs: string[]
  error?: string
  durationMs: number
  timedOut?: boolean
}

export interface SandboxRunner {
  run(code: string, bridge: SandboxMcpBridge, timeoutMs?: number, signal?: AbortSignal): Promise<SandboxRunResult>
}

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TIMEOUT_MS = 180_000
const MAX_LOGS = 200

const WORKER_BOOTSTRAP = `
'use strict';
const pending = new Map();
let seq = 0;

process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.t === 'res') {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.ok) p.resolve(msg.value);
    else p.reject(new Error(msg.error || 'MCP call failed'));
  }
});

function callMcp(server, tool, args) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    process.send({ t: 'call', id, server: String(server), tool: String(tool), args: args && typeof args === 'object' ? args : {} });
  });
}

const mcp = new Proxy({}, {
  get(_t, server) {
    if (typeof server !== 'string') return undefined;
    if (server === 'call') return callMcp;
    return new Proxy({}, {
      get(_t2, tool) {
        if (typeof tool !== 'string') return undefined;
        return (args = {}) => callMcp(server, tool, args);
      }
    });
  }
});

const logs = [];
const pushLog = (prefix, args) => {
  if (logs.length >= ${MAX_LOGS}) return;
  logs.push(prefix + args.map((a) => (typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(' '));
};
const sandboxConsole = {
  log: (...a) => pushLog('', a),
  info: (...a) => pushLog('', a),
  warn: (...a) => pushLog('[warn] ', a),
  error: (...a) => pushLog('[error] ', a),
};

(async () => {
  try {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const fn = new AsyncFunction('mcp', 'console', __USER_CODE__);
    const value = await fn(mcp, sandboxConsole);
    process.send({ t: 'done', ok: true, value, logs });
    process.exit(0);
  } catch (err) {
    const message = err && err.stack ? String(err.stack) : String(err);
    process.send({ t: 'done', ok: false, error: message, logs });
    process.exit(0);
  }
})();
`

/**
 * Pause-aware countdown timer: pauses while awaiting human permission prompts so user think-time
 * never kills an mcp_run automation script.
 */
class PauseableTimer {
  private remainingMs: number
  private startedAt = 0
  private handle: ReturnType<typeof setTimeout> | undefined
  private pauseDepth = 0
  private fired = false
  private onTimeout: () => void

  constructor(ms: number, onTimeout: () => void) {
    this.remainingMs = Math.max(100, ms)
    this.onTimeout = onTimeout
    this.arm()
  }

  private arm(): void {
    if (this.fired || this.pauseDepth > 0) return
    this.startedAt = Date.now()
    this.handle = setTimeout(() => {
      this.fired = true
      this.onTimeout()
    }, this.remainingMs)
  }

  pause(): void {
    if (this.fired) return
    if (this.pauseDepth === 0 && this.handle) {
      clearTimeout(this.handle)
      this.handle = undefined
      this.remainingMs = Math.max(50, this.remainingMs - (Date.now() - this.startedAt))
    }
    this.pauseDepth++
  }

  resume(): void {
    if (this.fired || this.pauseDepth === 0) return
    this.pauseDepth--
    if (this.pauseDepth === 0) this.arm()
  }

  stop(): void {
    this.fired = true
    if (this.handle) clearTimeout(this.handle)
    this.handle = undefined
  }
}

export class NodePermissionSandbox implements SandboxRunner {
  async run(code: string, bridge: SandboxMcpBridge, timeoutMs = DEFAULT_TIMEOUT_MS, signal?: AbortSignal): Promise<SandboxRunResult> {
    const started = Date.now()
    const effectiveTimeout = Math.min(Math.max(500, Math.floor(timeoutMs)), MAX_TIMEOUT_MS)
    const script = `const __USER_CODE__ = ${JSON.stringify(code)};\n${WORKER_BOOTSTRAP}`

    return new Promise<SandboxRunResult>((resolve) => {
      // Node 24 --permission - reads script from stdin with zero --allow-fs-read / --allow-child-process / --allow-worker,
      // env: {} prevents leaking host secrets, while outbound/inbound network remains allowed for automation scripts.
      const child = spawn(process.execPath, ['--permission', '-'], {
        stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
        env: {},
        windowsHide: true,
      })

      let settled = false
      let stderr = ''
      const finish = (res: SandboxRunResult) => {
        if (settled) return
        settled = true
        timer.stop()
        signal?.removeEventListener('abort', onAbort)
        try {
          child.kill()
        } catch {
          // ignore
        }
        resolve(res)
      }

      const timer = new PauseableTimer(effectiveTimeout, () => {
        finish({
          ok: false,
          logs: [],
          error: `mcp_run timed out after ${effectiveTimeout}ms`,
          durationMs: Date.now() - started,
          timedOut: true,
        })
      })

      const onAbort = () => {
        finish({
          ok: false,
          logs: [],
          error: 'mcp_run aborted',
          durationMs: Date.now() - started,
        })
      }
      if (signal?.aborted) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      child.stderr?.on('data', (c: Buffer) => {
        if (stderr.length < 32_768) stderr += c.toString('utf8')
      })

      child.on('message', (msg: unknown) => {
        if (!msg || typeof msg !== 'object') return
        const m = msg as Record<string, unknown>
        if (m.t === 'done') {
          finish({
            ok: m.ok === true,
            ...(m.ok === true ? { value: m.value } : { error: String(m.error ?? 'Unknown error') }),
            logs: Array.isArray(m.logs) ? m.logs.map(String) : [],
            durationMs: Date.now() - started,
          })
          return
        }
        if (m.t === 'call') {
          const id = m.id
          const server = String(m.server ?? '')
          const tool = String(m.tool ?? '')
          const args = (m.args && typeof m.args === 'object' ? m.args : {}) as Record<string, unknown>
          void bridge
            .call(server, tool, args, (paused) => {
              if (paused) timer.pause()
              else timer.resume()
            })
            .then(
              (value) => {
                if (!settled && child.connected) child.send({ t: 'res', id, ok: true, value })
              },
              (err: unknown) => {
                if (!settled && child.connected) {
                  child.send({ t: 'res', id, ok: false, error: err instanceof Error ? err.message : String(err) })
                }
              },
            )
        }
      })

      child.on('error', (err) => {
        finish({ ok: false, logs: [], error: `Sandbox spawn failed: ${err.message}`, durationMs: Date.now() - started })
      })

      child.on('close', (code) => {
        if (!settled) {
          finish({
            ok: false,
            logs: [],
            error: stderr.trim() || `Sandbox exited unexpectedly (code ${code ?? 'unknown'})`,
            durationMs: Date.now() - started,
          })
        }
      })

      try {
        child.stdin?.end(script, 'utf8')
      } catch (err) {
        finish({
          ok: false,
          logs: [],
          error: `Failed to write script to sandbox: ${err instanceof Error ? err.message : String(err)}`,
          durationMs: Date.now() - started,
        })
      }
    })
  }
}
