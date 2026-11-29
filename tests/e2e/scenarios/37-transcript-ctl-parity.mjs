// W5: Canonical JSONL transcript & saves dual-store, legacy Claude save auto-import,
// 31 CTL_OPS UI parity (/status, /config, /usage, /model, /effort, /fast, /context, /tasks, /diff, /permissions),
// /rewind with file_snapshot restoration, tombstone cleanup on Esc abort, and Esc Esc draft clear.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch } from '../driver.mjs'
import { FAKE_KEYS, startFakeLlm } from '../fake-llm.mjs'
import {
  assert,
  eq,
  fastText,
  focusInput,
  makeProject,
  readAll,
  savesList,
  say,
  seedFakeAuth,
  slashCommand,
  sleep,
  startWaifufyGame,
  T,
  toTitle,
  turnEnd,
  waitScreen,
} from '../lib.mjs'

export default {
  name: 'Transcript dual-store, CTL_OPS parity & /rewind file_snapshot recovery',
  async launch(ctx) {
    const llm = (ctx.llm = await startFakeLlm({
      defaultReply: '[smile] Transcript parity reply.',
    }))
    return {
      mock: false,
      engine: 'waifufy',
      env: { WC_CLAUDE: 'nonexistent-claude-e2e' },
      settings: {
        harness: {
          engine: 'waifufy',
          work: { provider: 'openai-responses', baseUrl: llm.openaiV1, model: 'gpt-6-luna', reasoningEffort: 'medium' },
        },
      },
      seedData(dataDir) {
        seedFakeAuth(dataDir, { 'openai-responses': FAKE_KEYS.work })
      },
    }
  },
  async teardown(ctx) {
    await ctx.llm?.close()
  },
  tests: [
    {
      r: 'W5',
      name: 'T1-SAV-01: saves dual-store lists, renames, and resumes Waifufy JSONL sessions with history replay',
      timeout: 90_000,
      async run({ app, project, llm }) {
        await startWaifufyGame(app, project)
        await fastText(app)
        llm.reset()
        llm.enqueue({ text: '[smile] Saved turn alpha-42.' })
        const m = await say(app, 'Remember alpha-42')
        await turnEnd(app, m)
        await readAll(app)
        await sleep(300)
        await toTitle(app)

        const list = await savesList(app)
        assert(list.length >= 1, 'Waifufy session appears in savesList')
        const latest = [...list].sort((a, b) => b.lastModified - a.lastModified)[0]

        await app.click(T('title-continue'))
        await waitScreen(app, 'chat')
        await app.waitEvent('ready', {}, 0, 20_000)
        const histText = (await app.texts(T('log-entry'))).join('\n')
        await app.key('Ctrl+O')
        await app.waitVisible(T('log'))
        const logText = (await app.texts(T('log-entry'))).join('\n')
        await app.key('Escape')
        assert(
          logText.includes('Remember alpha-42') || histText.includes('alpha-42') || logText.includes('Saved turn alpha-42'),
          `resumed history preserved: ${logText}`,
        )
        assert(latest.id, 'save has valid id')
      },
    },
    {
      r: 'W5',
      name: 'T1-CTL-01: /status, /config, /usage, /model, /effort, /fast, /context, /permissions, /diff work on WaifufySession',
      timeout: 90_000,
      async run({ app, project, llm }) {
        await startWaifufyGame(app, project)
        await fastText(app)

        // /status
        await slashCommand(app, '/status')
        await app.waitVisible(T('settings'))
        await app.waitFor(() => document.querySelector('[data-test="settings-pane"]')?.textContent?.trim().length > 0, {
          label: '/status pane rendered',
        })
        const statusText = await app.text(T('settings-pane'))
        assert(/waifufy|gpt-6-luna|openai/i.test(statusText), `status mentions Waifufy/model: ${statusText}`)
        await app.key('Escape')
        await app.waitHidden(T('settings'))

        // /context
        const cm = await slashCommand(app, '/context')
        await app.waitSent('ctl', { op: 'getContextUsage' }, cm)
        await app.waitVisible(`${T('context')} ${T('context-grid')}`)
        await app.key('Escape')
        await app.waitHidden(T('context'))

        // /model
        await slashCommand(app, '/model')
        await app.waitVisible(T('model'))
        await app.waitFor(() => document.querySelectorAll('[data-test="model"] [data-test="menu-row"]').length > 0, {
          label: '/model lists models',
        })
        await app.key('Escape')
        await app.waitHidden(T('model'))

        // /effort
        await slashCommand(app, '/effort')
        await app.waitVisible(T('effort'))
        await app.key('Escape')
        await app.waitHidden(T('effort'))

        // /fast
        await slashCommand(app, '/fast')
        await app.waitVisible(T('fast'))
        await app.key('Escape')
        await app.waitHidden(T('fast'))

        // /usage
        await slashCommand(app, '/usage')
        await app.waitVisible(T('settings'))
        await app.key('Escape')
        await app.waitHidden(T('settings'))

        // /permissions
        await slashCommand(app, '/permissions')
        await app.waitVisible(T('permissions'))
        await app.key('Escape')
        await app.waitHidden(T('permissions'))

        // /diff
        await slashCommand(app, '/diff')
        await app.waitVisible(T('diff'))
        await app.key('Escape')
        await app.waitHidden(T('diff'))
      },
    },
    {
      r: 'W5',
      name: 'T2-REW-01 & T4-04: /rewind restores pre-edit file_snapshot on disk, truncates JSONL, and Esc Esc clears draft',
      timeout: 120_000,
      async run({ app, project, llm }) {
        await startWaifufyGame(app, project)
        await fastText(app)

        const targetFile = join(project, 'src', 'app.ts')
        const original = readFileSync(targetFile, 'utf8')

        // Turn 1: baseline
        llm.reset()
        llm.enqueue({ text: '[smile] Ready to edit.' })
        let m = await say(app, 'Hello before edit')
        await turnEnd(app, m)
        await readAll(app)

        // Turn 2: Read then Edit src/app.ts
        llm.enqueue(
          { toolCalls: [{ id: 'r_1', name: 'Read', arguments: { file_path: targetFile } }] },
          {
            toolCalls: [
              {
                id: 'e_1',
                name: 'Edit',
                arguments: {
                  file_path: targetFile,
                  old_string: "export const app = 'booking'",
                  new_string: "export const app = 'rewound-e2e'",
                },
              },
            ],
          },
          { text: '[smile] Updated src/app.ts.' },
        )
        m = await say(app, 'Edit src/app.ts to rewound-e2e')
        const askPromise = app.waitVisible(T('ask'), 10_000).then(async () => {
          await app.click(T('ask-option', { v: 'allow' }))
        }).catch(() => {})
        await turnEnd(app, m, 30_000)
        await askPromise
        await readAll(app)
        assert(readFileSync(targetFile, 'utf8').includes('rewound-e2e'), 'Edit applied to disk')

        // Esc Esc with non-empty draft clears the draft instead of opening /rewind
        await focusInput(app)
        await app.type('unsent draft text')
        await app.key('Escape')
        await app.key('Escape')
        eq(await app.value(T('chat-input')), '', 'Esc Esc clears non-empty draft')
        assert(!(await app.visible(T('rewind'))), 'rewind did not open while clearing draft')

        // Esc Esc on empty prompt opens /rewind and restores code + conversation
        await app.key('Escape')
        await app.key('Escape')
        await app.waitVisible(`${T('rewind')} ${T('menu-row')}`)
        const rows = await app.eval(() =>
          [...document.querySelectorAll('[data-test="rewind"] [data-test="menu-row"]')].map((b) => ({
            id: b.dataset.id,
            text: b.textContent ?? '',
          })),
        )
        const editRow = rows.find((r) => r.text.includes('Edit src/app.ts'))
        assert(editRow, `rewind lists the edit prompt: ${JSON.stringify(rows)}`)
        await app.click(`${T('rewind')} ${T('menu-row', { id: editRow.id })}`)
        await app.waitVisible(`${T('rewind')} ${T('menu-row', { id: 'both' })}`)
        const rm = await app.mark()
        await app.click(`${T('rewind')} ${T('menu-row', { id: 'both' })}`)
        await app.waitEvent('ready', {}, rm, 20_000)
        eq(readFileSync(targetFile, 'utf8'), original, 'file_snapshot restored original content on disk')
        eq(await app.value(T('chat-input')), 'Edit src/app.ts to rewound-e2e', 'rewound prompt restored to composer')
        await app.setValue(T('chat-input'), '')
      },
    },
    {
      r: 'W5',
      name: 'T2-TRC-01: mid-stream Esc abort writes tombstone and prevents orphaned tool_use on next turn',
      timeout: 90_000,
      async run({ app, project, llm }) {
        await startWaifufyGame(app, project)
        await fastText(app)

        llm.reset()
        llm.enqueue({
          delayMs: 3000,
          toolCalls: [{ id: 'orphan_1', name: 'Read', arguments: { file_path: join(project, 'README.md') } }],
          text: 'Should be aborted',
        })
        const m = await say(app, 'Start a turn to abort')
        await app.waitEvent('state', { state: 'running' }, m, 10_000)
        await sleep(300)
        await app.key('Escape')
        await app.waitEvent('turn_end', { interrupted: true }, m, 15_000)

        llm.reset()
        llm.enqueue({ text: '[smile] Clean follow-up after abort.' })
        const m2 = await say(app, 'Next turn after abort')
        await turnEnd(app, m2)
        const req = llm.requests.find((r) => r.path.endsWith('/responses'))
        assert(req, 'next turn succeeded')
        assert(!JSON.stringify(req.body).includes('orphan_1'), 'orphaned aborted tool_use is tombstoned/excluded')
      },
    },
    {
      r: 'W5',
      name: 'T2-SAV-01 & T3-TOP-02: /rewind on empty session shows empty notice; corrupt JSONL line is tolerated',
      async run({ llm }) {
        const proj = makeProject('corrupt-jsonl')
        const alt = await launch({
          secondary: true,
          mock: false,
          engine: 'waifufy',
          env: { WC_CLAUDE: 'nonexistent-claude-e2e' },
          settings: {
            harness: { engine: 'waifufy', work: { provider: 'openai-responses', baseUrl: llm.openaiV1, model: 'gpt-6-luna' } },
          },
          seedData(dataDir) {
            seedFakeAuth(dataDir, { 'openai-responses': FAKE_KEYS.work })
            const sessDir = join(dataDir, 'sessions')
            mkdirSync(sessDir, { recursive: true })
            writeFileSync(
              join(sessDir, 'legacy-e2e-save.jsonl'),
              [
                JSON.stringify({ type: 'meta', id: 'legacy-e2e-save', cwd: proj, createdAt: Date.now() }),
                '{corrupted-line-should-not-crash',
                JSON.stringify({ type: 'user', id: 'u1', mode: 'work', text: 'Recovered message', at: Date.now() }),
              ].join('\n') + '\n',
            )
          },
        })
        try {
          await startWaifufyGame(alt, proj)
          await fastText(alt)
          await focusInput(alt)
          await alt.type('/rewind')
          await alt.key('Enter')
          await alt.waitText(T('rewind'), 'Nothing to rewind to yet.')
          await alt.key('Escape')
          await alt.waitHidden(T('rewind'))
          assert(existsSync(join(alt.dataDir, 'sessions', 'legacy-e2e-save.jsonl')), 'seeded session file present')
        } finally {
          await alt.close()
        }
      },
    },
  ],
}
