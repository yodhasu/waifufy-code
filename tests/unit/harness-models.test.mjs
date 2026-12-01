// Unit check of Settings' Detect models (link/src/harness/providers/models.ts): each provider's list endpoint,
// auth header and id shape, with a fake fetch. Run: node --test tests/unit/harness-models.test.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'

const tempDir = mkdtempSync(join(tmpdir(), 'wc-models-'))
process.env.WC_DATA_DIR = tempDir

const { setProviderKey } = await import('../../link/src/harness/providers/oauth.ts')
const { listModels } = await import('../../link/src/harness/providers/models.ts')

after(() => rmSync(tempDir, { recursive: true, force: true }))

/** A fetch that records the request and answers with `body`. */
function fakeFetch(body, status = 200) {
  const calls = []
  const fn = async (url, init) => {
    calls.push({ url, headers: init.headers })
    return new Response(JSON.stringify(body), { status })
  }
  return { fn, calls }
}

describe('listModels', () => {
  test('OpenAI-compatible: GET {base}/models with the role key, ids sorted and unique', async () => {
    await setProviderKey('casual', 'k-casual')
    const f = fakeFetch({ data: [{ id: 'raon-1-mini' }, { id: 'raon-1' }, { id: 'raon-1' }] })
    const ids = await listModels({ provider: 'openai-chat', baseUrl: 'https://raon.example/v1/', profileId: 'casual' }, f.fn)
    assert.deepEqual(ids, ['raon-1', 'raon-1-mini'])
    assert.equal(f.calls[0].url, 'https://raon.example/v1/models')
    assert.equal(f.calls[0].headers.Authorization, 'Bearer k-casual')
  })

  test('Anthropic: /v1/models with x-api-key and a version header', async () => {
    await setProviderKey('work', 'k-work')
    const f = fakeFetch({ data: [{ id: 'claude-opus-5-5' }] })
    const ids = await listModels({ provider: 'anthropic', baseUrl: '', profileId: 'work' }, f.fn)
    assert.deepEqual(ids, ['claude-opus-5-5'])
    assert.match(f.calls[0].url, /^https:\/\/api\.anthropic\.com\/v1\/models/)
    assert.equal(f.calls[0].headers['x-api-key'], 'k-work')
    assert.ok(f.calls[0].headers['anthropic-version'])
  })

  test('Gemini: chat models only, without the models/ prefix', async () => {
    const f = fakeFetch({
      models: [
        { name: 'models/gemini-3-pro', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/text-embedding-9', supportedGenerationMethods: ['embedContent'] },
      ],
    })
    const ids = await listModels({ provider: 'gemini', baseUrl: '', profileId: 'work' }, f.fn)
    assert.deepEqual(ids, ['gemini-3-pro'])
    assert.equal(f.calls[0].headers['x-goog-api-key'], 'k-work')
  })

  test('a provider error and a missing key are reported, not swallowed', async () => {
    const f = fakeFetch({ error: 'bad key' }, 401)
    await assert.rejects(listModels({ provider: 'openai-chat', baseUrl: 'https://x.example/v1', profileId: 'casual' }, f.fn), /401/)
    await assert.rejects(listModels({ provider: 'gemini', baseUrl: '', profileId: 'nobody' }, f.fn), /No API key/)
  })
})
