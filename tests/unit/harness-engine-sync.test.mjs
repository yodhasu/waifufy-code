// Unit check of the engine-switch transcript sync (link/src/harness/store/transcript.ts): one conversation moving
// Claude Code -> harness -> Claude Code -> harness keeps every turn on both sides, and nothing echoes back.
// Run: node --test tests/unit/harness-engine-sync.test.mjs
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const dataDir = mkdtempSync(join(tmpdir(), 'wc-sync-data-'))
const claudeDir = mkdtempSync(join(tmpdir(), 'wc-sync-claude-'))
const cwd = mkdtempSync(join(tmpdir(), 'wc-sync-cwd-'))
process.env.WC_DATA_DIR = dataDir
process.env.CLAUDE_CONFIG_DIR = claudeDir

const { readTranscript, syncFromClaude, syncToClaude, transcriptPath } = await import('../../link/src/harness/store/transcript.ts')

after(() => {
  for (const d of [dataDir, claudeDir, cwd]) rmSync(d, { recursive: true, force: true })
})

const id = randomUUID()
const claudeFile = join(claudeDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`)
const claudeLines = () => readFileSync(claudeFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
const texts = (records) => records.filter((r) => r.type === 'user' || r.type === 'assistant').map((r) => `${r.mode}:${r.type}:${r.text}`)

function claudeLine(type, text, at, parentUuid) {
  const uuid = randomUUID()
  const message = type === 'user' ? { role: 'user', content: text } : { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text }] }
  appendFileSync(claudeFile, JSON.stringify({ type, uuid, parentUuid, isSidechain: false, sessionId: id, cwd, version: '9.9.9', timestamp: new Date(at).toISOString(), message }) + '\n')
  return uuid
}
const harnessRecord = (r) => appendFileSync(transcriptPath(id), JSON.stringify({ uuid: randomUUID(), ...r }) + '\n')

test('Claude -> harness -> Claude -> harness keeps one conversation', async () => {
  const t0 = Date.now() - 60_000
  mkdirSync(join(claudeFile, '..'), { recursive: true })
  writeFileSync(claudeFile, '')
  const u1 = claudeLine('user', 'fix the bug', t0, null)
  claudeLine('assistant', 'Fixed it.', t0 + 1000, u1)

  // First switch to the harness: the Claude save is imported.
  assert.equal(await syncFromClaude(id, cwd), true)
  assert.deepEqual(texts((await readTranscript(id)).active), ['work:user:fix the bug', 'work:assistant:Fixed it.'])

  // The harness runs a work turn with a tool, and a casual exchange.
  const t1 = t0 + 10_000
  harnessRecord({ type: 'user', ts: t1, mode: 'work', text: 'now add a test' })
  harnessRecord({ type: 'tool_use', ts: t1 + 1, mode: 'work', id: 'tu1', name: 'Write', input: { file_path: 'a.test.ts' } })
  harnessRecord({ type: 'tool_result', ts: t1 + 2, mode: 'work', id: 'tu1', name: 'Write', output: 'ok', isError: false })
  harnessRecord({ type: 'assistant', ts: t1 + 3, mode: 'work', text: 'Test added.', model: 'gpt-6-luna' })
  harnessRecord({ type: 'user', ts: t1 + 4, mode: 'casual', text: 'tired?' })
  harnessRecord({ type: 'assistant', ts: t1 + 5, mode: 'casual', text: 'A little.' })

  // Back to Claude Code: the harness's turns are appended, chained to the last Claude line.
  const before = claudeLines().length
  assert.equal(await syncToClaude(id, cwd), true)
  const added = claudeLines().slice(before)
  assert.deepEqual(added.map((l) => l.type), ['user', 'assistant', 'user'])
  assert.equal(added[0].message.content, 'now add a test')
  assert.match(added[1].message.content[0].text, /\[Write\][\s\S]*Test added\./)
  assert.match(added[2].message.content, /<you>tired\?<\/you>[\s\S]*<her>A little\.<\/her>/)
  assert.equal(added[0].parentUuid, claudeLines()[before - 1].uuid)
  assert.equal(added[1].parentUuid, added[0].uuid)
  assert.equal(added[0].version, '9.9.9')

  // Nothing echoes: neither side has anything new for the other now.
  assert.equal(await syncToClaude(id, cwd), false)
  assert.equal(await syncFromClaude(id, cwd), false)

  // Claude Code answers once more; the next switch to the harness brings only that.
  const last = claudeLines().at(-1).uuid
  const u2 = claudeLine('user', 'ship it', Date.now(), last)
  claudeLine('assistant', 'Shipped.', Date.now() + 1, u2)
  assert.equal(await syncFromClaude(id, cwd), true)
  const all = texts((await readTranscript(id)).active)
  assert.deepEqual(all.slice(-2), ['work:user:ship it', 'work:assistant:Shipped.'])
  assert.equal(all.filter((x) => x === 'work:user:now add a test').length, 1)
})

test('a session that began on the harness gets a Claude save created', async () => {
  const fresh = randomUUID()
  appendFileSync(transcriptPath(fresh), JSON.stringify({ type: 'meta', uuid: randomUUID(), ts: Date.now(), sessionId: fresh, cwd, engine: 'waifufy', createdAt: Date.now() }) + '\n')
  appendFileSync(transcriptPath(fresh), JSON.stringify({ type: 'user', uuid: randomUUID(), ts: Date.now(), mode: 'work', text: 'hello' }) + '\n')
  assert.equal(await syncToClaude(fresh, cwd), true)
  const file = join(claudeDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${fresh}.jsonl`)
  const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(lines.length, 1)
  assert.equal(lines[0].parentUuid, null)
  assert.equal(lines[0].message.content, 'hello')
})
