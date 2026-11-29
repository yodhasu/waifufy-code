import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ReadFileState } from '../../link/src/harness/capabilities/file-state.ts'
import { PermissionGate } from '../../link/src/harness/capabilities/permissions.ts'
import { ToolRegistry } from '../../link/src/harness/capabilities/registry.ts'
import { StreamingToolExecutor } from '../../link/src/harness/engine/executor.ts'
import { CLEARED_TOOL_PLACEHOLDER, runMicrocompact } from '../../link/src/harness/engine/compact.ts'
import { buildSystemPrompt, SYSTEM_PROMPT_DYNAMIC_BOUNDARY } from '../../link/src/harness/engine/prompt.ts'
import { defaultSettings } from '../../link/src/settings.ts'

describe('M3 StreamingToolExecutor, 3-tier compaction & prompt boundary', () => {
  it('runs concurrency-safe reads in parallel and serializes mutations in order', async () => {
    const events = []
    const reg = new ToolRegistry()
    reg.register({
      name: 'FastRead',
      description: 'read',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
      isConcurrencySafe: () => true,
      isReadOnly: () => true,
      isDestructive: () => false,
      async run(input) {
        events.push(`start:${input.id}`)
        await new Promise((r) => setTimeout(r, 40))
        events.push(`end:${input.id}`)
        return { output: `ok:${input.id}` }
      },
    })
    reg.register({
      name: 'SlowWrite',
      description: 'write',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
      isConcurrencySafe: () => false,
      isReadOnly: () => false,
      isDestructive: () => true,
      async run(input) {
        events.push(`start:${input.id}`)
        await new Promise((r) => setTimeout(r, 30))
        events.push(`end:${input.id}`)
        return { output: `wrote:${input.id}` }
      },
    })

    const exec = new StreamingToolExecutor({
      registry: reg,
      permissions: new PermissionGate(process.cwd(), 'bypassPermissions'),
      hooks: [],
      ctx: {
        sessionId: 's1',
        promptUuid: 'p1',
        cwd: process.cwd(),
        mode: 'work',
        settings: defaultSettings(),
        signal: new AbortController().signal,
        fileState: new ReadFileState(),
        emit: () => {},
        onSnapshot: async () => {},
        askPermission: async () => ({ allow: true }),
        askQuestion: async () => ({}),
        registerBgTask: () => {},
        updateBgTask: () => {},
      },
    })

    exec.enqueue({ id: '1', name: 'FastRead', input: { id: 'r1' } })
    exec.enqueue({ id: '2', name: 'FastRead', input: { id: 'r2' } })
    exec.enqueue({ id: '3', name: 'SlowWrite', input: { id: 'w1' } })
    exec.enqueue({ id: '4', name: 'FastRead', input: { id: 'r3' } })

    const out = await exec.drain()
    assert.equal(out.length, 4)
    // r1 and r2 must both start before either ends (parallel)
    assert.ok(events.indexOf('start:r2') < events.indexOf('end:r1'))
    // w1 must not start until both r1 and r2 ended
    assert.ok(events.indexOf('start:w1') > events.indexOf('end:r1'))
    assert.ok(events.indexOf('start:w1') > events.indexOf('end:r2'))
    // r3 must not start until w1 ended
    assert.ok(events.indexOf('start:r3') > events.indexOf('end:w1'))
  })

  it('runMicrocompact clears old tool results while keeping the latest 12', () => {
    const big = 'x'.repeat(12_000)
    const messages = []
    for (let i = 0; i < 16; i++) {
      messages.push({
        role: 'user',
        content: [{ type: 'tool_result', toolUseId: `t${i}`, name: 'Read', output: big, isError: false }],
      })
    }
    const res = runMicrocompact(messages, { keepRecent: 12, minSavingsTokens: 5_000 })
    assert.equal(res.applied, true)
    assert.equal(res.clearedIds.length, 4)
    assert.equal(res.messages[0].content[0].output, CLEARED_TOOL_PLACEHOLDER)
    assert.equal(res.messages[15].content[0].output, big)
  })

  it('buildSystemPrompt splits static/dynamic boundary and injects self-awareness + overlays', () => {
    const s = defaultSettings()
    const parts = buildSystemPrompt({
      mode: 'work',
      settings: s,
      engine: 'waifufy',
      provider: 'openai-responses',
      model: 'gpt-6-luna',
      cwd: '/repo',
      catalog: { skills: [{ name: 'demo', description: 'demo skill', path: '/s', dir: '/s', source: 'user', content: '' }], commands: [], agents: [], instructions: [] },
      overlays: { prompts: [{ name: '01.md', content: 'Always verify tests.' }], recipes: [], skills: [], rules: [], warnings: [] },
      tune: { rev: 0, at: 0, style: 'chatty', examples: [] },
      notes: { works: [], avoid: [] },
      dynamicNote: 'Current mood: focused',
    })
    assert.match(parts.staticPrefix, /Waifufy Harness/)
    assert.match(parts.staticPrefix, /Always verify tests/)
    assert.match(parts.staticPrefix, /demo skill/)
    assert.equal(parts.dynamicSuffix, 'Current mood: focused')
    assert.ok(parts.full.includes(SYSTEM_PROMPT_DYNAMIC_BOUNDARY))
  })
})
