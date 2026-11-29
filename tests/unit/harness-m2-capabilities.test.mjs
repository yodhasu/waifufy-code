import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ReadFileState } from '../../link/src/harness/capabilities/file-state.ts'
import { PermissionGate, matchPermissionRule } from '../../link/src/harness/capabilities/permissions.ts'
import { ToolRegistry } from '../../link/src/harness/capabilities/registry.ts'
import { createEditTool, createGlobTool, createGrepTool, createReadTool, createWriteTool } from '../../link/src/harness/capabilities/tools/fs.ts'
import { NodePermissionSandbox } from '../../link/src/mcp-hub/sandbox.ts'
import { McpHub } from '../../link/src/mcp-hub/hub.ts'
import { defaultSettings } from '../../link/src/settings.ts'

describe('M2 capabilities, permissions, tools & MCP sandbox', () => {
  it('Read, Edit staleness guard, file_snapshot, Write, Glob, Grep work and enforce dreams isolation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wc-m2-'))
    const oldDataDir = process.env.WC_DATA_DIR
    process.env.WC_DATA_DIR = join(dir, 'data')
    try {
      const file = join(dir, 'hello.ts')
      writeFileSync(file, 'const a = 1\nconst b = 2\n', 'utf8')

      const fileState = new ReadFileState()
      const snaps = []
      const ctx = {
        sessionId: 'sess-m2-test',
        promptUuid: 'p1',
        cwd: dir,
        mode: 'work',
        settings: defaultSettings(),
        signal: new AbortController().signal,
        fileState,
        emit: () => {},
        onSnapshot: async (s) => snaps.push(s),
        askPermission: async () => ({ allow: true }),
        askQuestion: async () => ({}),
        registerBgTask: () => {},
        updateBgTask: () => {},
      }

      const readTool = createReadTool()
      const editTool = createEditTool()
      const writeTool = createWriteTool()
      const globTool = createGlobTool()
      const grepTool = createGrepTool()

      // Editing before reading must fail
      const staleBefore = await editTool.run({ file_path: file, old_string: 'const a = 1', new_string: 'const a = 9' }, ctx)
      assert.equal(staleBefore.isError, true)
      assert.match(staleBefore.output, /has not been read yet/i)

      // Read then edit succeeds and records snapshot
      const readRes = await readTool.run({ file_path: file }, ctx)
      assert.equal(readRes.isError, undefined)
      assert.match(readRes.output, /1: const a = 1/)

      const editRes = await editTool.run({ file_path: file, old_string: 'const a = 1', new_string: 'const a = 42' }, ctx)
      assert.equal(editRes.isError, undefined)
      assert.equal(snaps.length, 1)
      assert.equal(snaps[0].existed, true)
      assert.match(readFileSync(file, 'utf8'), /const a = 42/)

      // External modification triggers stale edit protection
      writeFileSync(file, 'const a = 999\nconst b = 2\n', 'utf8')
      const staleAfter = await editTool.run({ file_path: file, old_string: 'const b = 2', new_string: 'const b = 3' }, ctx)
      assert.equal(staleAfter.isError, true)
      assert.match(staleAfter.output, /modified since/i)

      // Write, Glob, Grep
      const wRes = await writeTool.run({ file_path: join(dir, 'sub', 'note.txt'), content: 'needle here\n' }, ctx)
      assert.equal(wRes.isError, undefined)
      const gRes = await globTool.run({ pattern: '**/*.txt' }, ctx)
      assert.match(gRes.output, /sub\/note\.txt/)
      const grRes = await grepTool.run({ pattern: 'needle', output_mode: 'content' }, ctx)
      assert.match(grRes.output, /needle here/)

      // Dreams isolation throws on Read
      await assert.rejects(
        () => readTool.run({ file_path: join(process.env.WC_DATA_DIR, 'dreams', 'pending', 'd1.json') }, ctx),
        /isolated from awake sessions/i,
      )
    } finally {
      if (oldDataDir === undefined) delete process.env.WC_DATA_DIR
      else process.env.WC_DATA_DIR = oldDataDir
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('PermissionGate enforces deny > plan > ask > allow and Claude rule syntax', () => {
    assert.equal(matchPermissionRule('Bash(git status:*)', 'Bash', { command: 'git status --short' }), true)
    assert.equal(matchPermissionRule('Bash(git status:*)', 'Bash', { command: 'git push' }), false)
    assert.equal(matchPermissionRule('mcp__composio__*', 'mcp__composio__vercel_deploy', {}), true)

    const gate = new PermissionGate(process.cwd(), 'default', {
      allow: ['Bash(npm test:*)'],
      deny: ['Bash(rm -rf:*)'],
      ask: ['Bash(git push:*)'],
      additionalDirectories: [],
    })

    assert.equal(gate.evaluate('Bash', { command: 'rm -rf /' }, false).behavior, 'deny')
    assert.equal(gate.evaluate('Bash', { command: 'npm test -- --watch' }, false).behavior, 'allow')
    assert.equal(gate.evaluate('Bash', { command: 'git push origin main' }, false).behavior, 'ask')
    assert.equal(gate.evaluate('Read', { file_path: 'README.md' }, true).behavior, 'allow')

    gate.setMode('plan')
    assert.equal(gate.evaluate('Edit', { file_path: 'a.ts' }, false).behavior, 'deny')
    assert.equal(gate.evaluate('Read', { file_path: 'a.ts' }, true).behavior, 'allow')
  })

  it('ToolRegistry resolves aliases and formats close-match unknown tool errors', () => {
    const reg = new ToolRegistry()
    reg.register(createReadTool())
    assert.equal(reg.resolve('read_file')?.name, 'Read')
    const err = reg.unknownToolError('Readd')
    assert.match(err, /<tool_use_error>/)
    assert.match(err, /Did you mean: Read/)
  })

  it('NodePermissionSandbox blocks fs/child_process/env, allows network, and pauses timeout during permission waits', async () => {
    const sandbox = new NodePermissionSandbox()

    // 1. Blocks filesystem access and hides host env secrets
    process.env.WC_SECRET_CANARY = 'do-not-leak'
    try {
      const fsAttempt = await sandbox.run(
        `const fs = require('node:fs'); return { env: process.env.WC_SECRET_CANARY || null, err: (() => { try { fs.readFileSync('package.json'); return 'ALLOWED'; } catch (e) { return e.code || e.message; } })() };`,
        { call: async () => null },
        5000,
      )
      assert.equal(fsAttempt.ok, true)
      assert.equal(fsAttempt.value.env, null)
      assert.equal(fsAttempt.value.err, 'ERR_ACCESS_DENIED')
    } finally {
      delete process.env.WC_SECRET_CANARY
    }

    // 2. Allows outbound network fetch
    const srv = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, msg: 'net-works' }))
    })
    await new Promise((r) => srv.listen(0, '127.0.0.1', r))
    const { port } = srv.address()
    try {
      const netRes = await sandbox.run(
        `const r = await fetch('http://127.0.0.1:${port}/'); return await r.json();`,
        { call: async () => null },
        5000,
      )
      assert.equal(netRes.ok, true)
      assert.deepEqual(netRes.value, { ok: true, msg: 'net-works' })
    } finally {
      srv.close()
    }

    // 3. Pause-aware timeout: 600ms timeout survives an 800ms human permission pause
    const pauseRes = await sandbox.run(
      `return await mcp.demo.act({ n: 7 });`,
      {
        call: async (_s, _t, args, pauseTimer) => {
          pauseTimer(true)
          await new Promise((r) => setTimeout(r, 800))
          pauseTimer(false)
          return { doubled: args.n * 2 }
        },
      },
      600,
    )
    assert.equal(pauseRes.ok, true)
    assert.deepEqual(pauseRes.value, { doubled: 14 })
  })

  it('McpHub connects lazily to a stdio MCP server, generates signatures, and runs chained mcp_run scripts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wc-mcp-'))
    const oldClaudeJson = process.env.WC_CLAUDE_JSON
    const fakeServerPath = join(process.cwd(), 'tests', 'e2e', 'fixtures', 'fake-mcp-server.mjs')
    const claudeJson = join(dir, 'claude.json')
    writeFileSync(
      claudeJson,
      JSON.stringify({
        mcpServers: {
          demo: { command: process.execPath, args: [fakeServerPath] },
        },
      }),
      'utf8',
    )
    process.env.WC_CLAUDE_JSON = claudeJson
    const hub = new McpHub(dir)
    try {
      const sigs = await hub.discover('demo')
      assert.match(sigs, /mcp\.demo\./)

      const runRes = await hub.runScript({
        code: `const sum = await mcp.demo.add({ a: 19, b: 23 }); const msg = await mcp.demo.echo({ message: 'hi' }); return { sum, msg };`,
        authorize: async () => ({ allow: true }),
      })
      assert.equal(runRes.ok, true, runRes.error)
      assert.ok(runRes.value)
    } finally {
      await hub.closeAll()
      if (oldClaudeJson === undefined) delete process.env.WC_CLAUDE_JSON
      else process.env.WC_CLAUDE_JSON = oldClaudeJson
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
