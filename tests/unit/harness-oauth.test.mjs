import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'

const tempDir = mkdtempSync(join(tmpdir(), 'wc-m1-oauth-'))
process.env.WC_DATA_DIR = tempDir

const {
  generatePkce,
  getChatGptOAuthStatus,
  getProviderAuthStatuses,
  getProviderKey,
  getValidChatGptToken,
  logoutChatGptOAuth,
  migrateLegacyCasualKey,
  resolveAuthDir,
  setProviderKey,
  startChatGptOAuth,
} = await import('../../link/src/harness/providers/oauth.ts')

after(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

function makeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${header}.${body}.sig`
}

describe('M1 auth store & ChatGPT loopback PKCE OAuth', () => {
  test('key CRUD, concurrent writes, masked status, and 0o600 permissions', async () => {
    await Promise.all([
      setProviderKey('openai-responses', 'sk-test-fake-11112222'),
      setProviderKey('openai-chat', 'gw-test-fake-33334444'),
      setProviderKey('anthropic', 'ant-test-fake-55556666'),
    ])
    assert.equal(await getProviderKey('openai-responses'), 'sk-test-fake-11112222')
    assert.equal(await getProviderKey('openai-chat'), 'gw-test-fake-33334444')
    assert.equal(await getProviderKey('anthropic'), 'ant-test-fake-55556666')

    const statuses = await getProviderAuthStatuses()
    assert.equal(statuses['openai-responses'].hasKey, true)
    assert.equal(statuses['openai-responses'].keyHint, '...2222')
    assert.ok(!JSON.stringify(statuses).includes('sk-test-fake'))

    const keysPath = join(resolveAuthDir(), 'keys.json')
    assert.ok(existsSync(keysPath))
    if (process.platform !== 'win32') {
      assert.equal(statSync(resolveAuthDir()).mode & 0o777, 0o700)
      assert.equal(statSync(keysPath).mode & 0o777, 0o600)
    }

    await setProviderKey('anthropic', '')
    assert.equal(await getProviderKey('anthropic'), '')
    assert.equal((await getProviderAuthStatuses()).anthropic.hasKey, false)
  })

  test('migrates legacy casual-api.key into DATA_DIR/auth/keys.json and removes legacy file', async () => {
    const legacyDir = mkdtempSync(join(tmpdir(), 'wc-m1-legacy-'))
    try {
      const legacyFile = join(legacyDir, 'casual-api.key')
      writeFileSync(legacyFile, 'legacy-fake-casual-key-9999\n', 'utf8')
      const migrated = await migrateLegacyCasualKey({ dataDir: legacyDir })
      assert.equal(migrated, true)
      assert.equal(existsSync(legacyFile), false)
      assert.equal(await getProviderKey('casual', { dataDir: legacyDir }), 'legacy-fake-casual-key-9999')
      const keysJson = JSON.parse(readFileSync(join(legacyDir, 'auth', 'keys.json'), 'utf8'))
      assert.equal(keysJson.keys.casual, 'legacy-fake-casual-key-9999')
    } finally {
      rmSync(legacyDir, { recursive: true, force: true })
    }
  })

  test('PKCE S256 generation, loopback flow, state mismatch rejection, token refresh, and abort', async () => {
    const pkce = generatePkce()
    assert.equal(pkce.challenge, createHash('sha256').update(pkce.verifier).digest('base64url'))

    let tokenCalls = 0
    let lastVerifier = ''
    let lastGrant = ''
    const mockIdToken = makeJwt({
      email: 'yodha@example.test',
      'https://api.openai.com/auth': { chatgpt_account_id: 'org_acc_42' },
    })

    const oauthServer = createServer((req, res) => {
      if (req.url === '/oauth/token' && req.method === 'POST') {
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          tokenCalls++
          const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
          lastGrant = form.get('grant_type') ?? ''
          lastVerifier = form.get('code_verifier') ?? ''
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              access_token: tokenCalls === 1 ? 'access-1' : 'access-2',
              refresh_token: 'refresh-1',
              expires_in: tokenCalls === 1 ? 10 : 3600,
              id_token: mockIdToken,
            }),
          )
        })
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise((resolve) => oauthServer.listen(0, '127.0.0.1', resolve))
    const srvAddr = oauthServer.address()
    const oauthBase = `http://127.0.0.1:${srvAddr.port}`

    try {
      // 1. State mismatch rejection
      const badFlow = await startChatGptOAuth({
        clientId: 'test-client',
        authorizeUrl: `${oauthBase}/oauth/authorize`,
        tokenUrl: `${oauthBase}/oauth/token`,
        redirectPort: 0,
        openUrl: async (url) => {
          const u = new URL(url)
          const cb = new URL(u.searchParams.get('redirect_uri'))
          cb.searchParams.set('code', 'auth_code_1')
          cb.searchParams.set('state', 'wrong_state')
          await fetch(cb)
        },
      })
      await assert.rejects(badFlow.done, /state mismatch/i)

      // 2. Successful PKCE loopback flow
      let capturedAuthUrl = ''
      const goodFlow = await startChatGptOAuth({
        clientId: 'test-client',
        authorizeUrl: `${oauthBase}/oauth/authorize`,
        tokenUrl: `${oauthBase}/oauth/token`,
        redirectPort: 0,
        openUrl: async (url) => {
          capturedAuthUrl = url
          const u = new URL(url)
          assert.equal(u.searchParams.get('code_challenge_method'), 'S256')
          const cb = new URL(u.searchParams.get('redirect_uri'))
          cb.searchParams.set('code', 'auth_code_ok')
          cb.searchParams.set('state', u.searchParams.get('state'))
          const r = await fetch(cb)
          assert.equal(r.status, 200)
        },
      })
      const tokens = await goodFlow.done
      assert.ok(capturedAuthUrl.includes('127.0.0.1'))
      assert.equal(tokens.accessToken, 'access-1')
      assert.equal(tokens.email, 'yodha@example.test')
      assert.equal(tokens.accountId, 'org_acc_42')
      assert.ok(lastVerifier.length >= 43)

      const status = await getChatGptOAuthStatus()
      assert.equal(status.loggedIn, true)
      assert.equal(status.email, 'yodha@example.test')

      // 3. Single-flight refresh when expiresAt <= 60s
      const [r1, r2] = await Promise.all([
        getValidChatGptToken({ clientId: 'test-client', tokenUrl: `${oauthBase}/oauth/token` }),
        getValidChatGptToken({ clientId: 'test-client', tokenUrl: `${oauthBase}/oauth/token` }),
      ])
      assert.equal(lastGrant, 'refresh_token')
      assert.equal(tokenCalls, 2)
      assert.equal(r1.accessToken, 'access-2')
      assert.equal(r2.accessToken, 'access-2')

      // 4. AbortSignal cancellation
      const ac = new AbortController()
      const abortFlow = await startChatGptOAuth({
        clientId: 'test-client',
        authorizeUrl: `${oauthBase}/oauth/authorize`,
        tokenUrl: `${oauthBase}/oauth/token`,
        redirectPort: 0,
        signal: ac.signal,
      })
      ac.abort()
      await assert.rejects(abortFlow.done, /cancelled/i)

      // 5. Logout clears stored file
      await logoutChatGptOAuth()
      assert.equal((await getChatGptOAuthStatus()).loggedIn, false)
    } finally {
      oauthServer.close()
    }
  })
})
