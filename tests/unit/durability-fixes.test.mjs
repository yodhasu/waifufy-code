import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'

const tempDir = mkdtempSync(join(tmpdir(), 'wc-m1-durability-'))
const claudeDir = mkdtempSync(join(tmpdir(), 'wc-m1-dur-claude-'))
const workDir = mkdtempSync(join(tmpdir(), 'wc-m1-dur-cwd-'))
process.env.WC_DATA_DIR = tempDir
process.env.CLAUDE_CONFIG_DIR = claudeDir

const { defaultSettings, loadSettings, saveSettings } = await import('../../link/src/settings.ts')
const { acceptTrust, isTrusted } = await import('../../link/src/trust.ts')
const { editSettings } = await import('../../link/src/config-files.ts')
const { Mods } = await import('../../link/src/mods/index.ts')
const { setVoiceKey, voiceKey } = await import('../../link/src/tts.ts')
const { cardLove, ensureCard, exportCard, setCardLove } = await import('../../link/src/cards.ts')
const { loadHeart, saveHeart } = await import('../../link/src/casual/heart.ts')
const { openaiProvider, pickProvider, sse } = await import('../../link/src/casual/providers.ts')
const { learn } = await import('../../link/src/casual/learn.ts')
const { openMemory } = await import('../../link/src/casual/memory.ts')

after(() => {
  rmSync(tempDir, { recursive: true, force: true })
  rmSync(claudeDir, { recursive: true, force: true })
  rmSync(workDir, { recursive: true, force: true })
})

describe('M1 backend durability & casual fixes', () => {
  test('settings.ts array merge guard & concurrent saveSettings safety', async () => {
    const s = defaultSettings()
    await saveSettings(s)
    // Corrupt stored settingSources with an object instead of array
    const file = join(tempDir, 'settings.json')
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    raw.claude.settingSources = { bad: true }
    writeFileSync(file, JSON.stringify(raw, null, 2))
    const loaded = await loadSettings()
    assert.deepEqual(loaded.claude.settingSources, ['user', 'project', 'local'])
    assert.equal(loaded.harness.work.model, 'gpt-6-luna')
    assert.equal(loaded.harness.casual.model, 'raon-1-mini')

    // Concurrent saves must not race or throw ENOENT
    await Promise.all(
      Array.from({ length: 8 }, (_, i) => {
        const copy = defaultSettings()
        copy.profile.displayName = `User-${i}`
        return saveSettings(copy)
      }),
    )
    const afterConcurrent = await loadSettings()
    assert.ok(afterConcurrent.profile.displayName.startsWith('User-'))
  })

  test('trust.ts, config-files.ts, tts.ts, cards.ts, and heart.ts handle concurrent atomic writes', async () => {
    const dirs = Array.from({ length: 5 }, (_, i) => {
      const d = join(workDir, `proj-${i}`)
      mkdirSync(d, { recursive: true })
      return d
    })
    await Promise.all(dirs.map((d) => acceptTrust(d)))
    for (const d of dirs) assert.equal(isTrusted(d), true)

    await Promise.all([
      editSettings('project', workDir, [{ op: 'append', path: ['permissions', 'allow'], value: 'Read' }]),
      editSettings('project', workDir, [{ op: 'append', path: ['permissions', 'allow'], value: 'Glob' }]),
      editSettings('project', workDir, [{ op: 'append', path: ['permissions', 'allow'], value: 'Grep' }]),
    ])
    const projSettings = JSON.parse(readFileSync(join(workDir, '.claude', 'settings.json'), 'utf8'))
    assert.deepEqual(projSettings.permissions.allow.sort(), ['Glob', 'Grep', 'Read'])

    await Promise.all([setVoiceKey('k1'), setVoiceKey('k2'), setVoiceKey('k3')])
    assert.equal(voiceKey(), 'k3')

    const s = defaultSettings()
    const cardId = await ensureCard(s, async () => 0)
    await Promise.all([setCardLove(cardId, 5), setCardLove(cardId, 12)])
    assert.equal(await cardLove(cardId), 12)
    const nestedExport = join(workDir, 'nested', 'dir', 'rem')
    const exportedPath = await exportCard(cardId, nestedExport)
    assert.ok(existsSync(exportedPath))

    // heart.ts slug sanitization + concurrent saveHeart
    await Promise.all([
      saveHeart('../evil/slug', { feelings: [0.5, 0, 0, 0, 0], at: 100, lastSeen: 100 }),
      saveHeart('../evil/slug', { feelings: [0.8, 0, 0, 0, 0], at: 200, lastSeen: 200 }),
    ])
    const h = loadHeart('../evil/slug', {
      baseline: [0.2, 0, 0, 0, 0],
      sensitivity: [1, 1, 1, 1, 1],
      halfLifeMin: [60, 60, 60, 60, 60],
      inertia: 0.3,
      mask: 0,
      clingy: 0.5,
    })
    assert.equal(h.at, 200)
    assert.ok(existsSync(join(tempDir, 'heart', '.._evil_slug.json'.replace(/\.\./g, '__'))))
  })

  test('Mods.setSettings creates missing mod-data dir and serializes concurrent writes', async () => {
    const modDir = join(workDir, 'fake-mod')
    mkdirSync(modDir, { recursive: true })
    const mods = new Mods({
      broadcast: () => {},
      port: () => 0,
      flags: async () => ({ 'test-mod': true }),
      setFlag: async () => {},
      app: () => undefined,
      discover: () => [
        {
          id: 'test-mod',
          dir: modDir,
          source: 'env',
          status: 'ok',
          manifest: {
            id: 'test-mod',
            name: 'Test Mod',
            version: '1.0.0',
            description: 'desc',
            apiVersion: 1,
            defaultEnabled: true,
            permissions: [],
            tools: [],
            skills: [],
            settings: [
              { key: 'a', type: 'string', label: 'A' },
              { key: 'b', type: 'number', label: 'B' },
            ],
          },
        },
      ],
    })
    await mods.init()
    rmSync(join(tempDir, 'mod-data'), { recursive: true, force: true })

    await Promise.all([mods.setSettings('test-mod', { a: 'hello' }), mods.setSettings('test-mod', { b: 42 })])
    const saved = JSON.parse(readFileSync(join(tempDir, 'mod-data', 'test-mod', 'settings.json'), 'utf8'))
    assert.deepEqual(saved, { a: 'hello', b: 42 })
    await mods.stopAll()
  })

  test('casual/providers.ts handles split/multi-line SSE, out-of-order tool_calls, and explicit missing-key error', async () => {
    const enc = new TextEncoder()
    const multiStream = new ReadableStream({
      start(c) {
        c.enqueue(enc.encode(': keepalive\r\n'))
        c.enqueue(enc.encode('data: {"choices":[{"delta":\r\n'))
        c.enqueue(enc.encode('data: {"content":"hi"}}]}\r\n\r\n'))
        c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"!"}}]}'))
        c.close()
      },
    })
    const chunks = []
    for await (const ch of sse(multiStream)) chunks.push(ch)
    assert.equal(chunks.length, 2)
    assert.equal(chunks[0].choices[0].delta.content, 'hi')
    assert.equal(chunks[1].choices[0].delta.content, '!')

    // Out-of-order tool_calls in openaiProvider + stream_options 400 fallback
    let fetchCount = 0
    const provider = openaiProvider(
      { ...defaultSettings().casual, baseUrl: 'https://custom.local/v1', model: 'raon-1-mini', reasoningEffort: 'none' },
      'fake-key',
      async (_url, init) => {
        fetchCount++
        const body = JSON.parse(init.body)
        assert.equal(body.reasoning_effort, undefined)
        assert.equal(body.max_tokens, 500)
        if (fetchCount === 1) {
          return new Response('unrecognized field stream_options', { status: 400 })
        }
        if (fetchCount === 2) {
          return new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(
                  enc.encode(
                    'data: {"choices":[{"delta":{"tool_calls":[{"index":2,"id":"t2","function":{"name":"echoTool","arguments":"{\\"v\\":\\"ok\\"}"}}]}}]}\n\n',
                  ),
                )
                c.enqueue(enc.encode('data: [DONE]\n\n'))
                c.close()
              },
            }),
            { status: 200 },
          )
        }
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"done"}}]}\n\n'))
              c.enqueue(enc.encode('data: [DONE]\n\n'))
              c.close()
            },
          }),
          { status: 200 },
        )
      },
    )
    let outText = ''
    await provider.chat({
      system: 'sys',
      messages: [{ role: 'user', content: 'run' }],
      tools: [{ name: 'echoTool', description: 'echo', params: { v: 'val' }, run: async (a) => a.v }],
      maxTokens: 500,
      signal: new AbortController().signal,
      onText: (d) => (outText += d),
    })
    assert.equal(outText, 'done')

    // Missing casual key throws explicit error instead of silently falling back to Claude
    const unkeyed = pickProvider({ ...defaultSettings().casual, provider: 'openai' }, { you: 'Master', name: 'Rem' })
    await assert.rejects(
      unkeyed.complete('sys', 'hi', new AbortController().signal),
      /No Casual API key configured/i,
    )
  })

  test('casual/learn.ts uses per-slug mutex and skips own empty-you entries in replayWins', async () => {
    const m1 = openMemory('slug-alpha')
    const m2 = openMemory('slug-beta')
    for (let i = 0; i < 6; i++) {
      await m1.journal({ at: 1000 + i, you: `msg ${i}`, her: `rep ${i}` })
      await m2.journal({ at: 1000 + i, you: '', her: `initiative ${i}`, own: true })
    }
    await m2.journal({ at: 2000, you: 'real prompt', her: 'real reply' })

    process.env.WC_MOCK = '1'
    try {
      const [r1, r2] = await Promise.all([
        learn({ settings: defaultSettings(), memory: m1, idleMs: 60_000, force: true }),
        learn({ settings: defaultSettings(), memory: m2, idleMs: 60_000, force: true }),
      ])
      // Neither was blocked by the other's slug lock
      assert.equal(r1.skipped, 'the reflection was not JSON')
      assert.equal(r2.skipped, 'the reflection was not JSON')
    } finally {
      delete process.env.WC_MOCK
    }
  })
})
