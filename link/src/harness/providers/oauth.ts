import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ChatGptOAuthStatus, ProviderAuthStatus } from '../../protocol.ts'

// Legal auth store under DATA_DIR/auth/ (0o700 dir, 0o600 files).
// Stores user-provided provider API keys and official Sign-in-with-ChatGPT loopback PKCE OAuth tokens.
// Never reads external product credential files (e.g. ~/.codex/auth.json).

export const AUTHORIZE_URL = 'https://auth.openai.com/oauth/authorize'
export const TOKEN_URL = 'https://auth.openai.com/oauth/token'
export const DEFAULT_SCOPE = 'openid profile email offline_access'
export const DEFAULT_REDIRECT_PORT = 1455
export const DEFAULT_OPENAI_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'

export type AuthStoreOpts = {
  dataDir?: string
  authDir?: string
}

export type StoredKeysFile = {
  version: 1
  keys: Record<string, string>
}

export type StoredOAuthTokens = {
  accessToken: string
  refreshToken?: string
  expiresAt: number
  idToken?: string
  accountId?: string
  email?: string
}

export type OAuthConfig = AuthStoreOpts & {
  clientId?: string
  authorizeUrl?: string
  tokenUrl?: string
  scope?: string
  redirectPort?: number
  timeoutMs?: number
  signal?: AbortSignal
  fetchFn?: typeof fetch
  openUrl?: (url: string) => void | Promise<void>
}

export type ActiveOAuthFlow = {
  authorizeUrl: string
  port: number
  done: Promise<StoredOAuthTokens>
  cancel: () => void
}

const DEFAULT_KNOWN_PROVIDERS = ['openai-responses', 'openai-chat', 'anthropic', 'gemini', 'casual'] as const

export function resolveDataDir(dataDir?: string): string {
  if (dataDir) return dataDir
  return process.env.WC_DATA_DIR || join(process.env.APPDATA ?? join(homedir(), '.config'), 'waifufy-code')
}

export function resolveAuthDir(opts?: AuthStoreOpts): string {
  if (opts?.authDir) return opts.authDir
  return join(resolveDataDir(opts?.dataDir), 'auth')
}

function keysFile(opts?: AuthStoreOpts): string {
  return join(resolveAuthDir(opts), 'keys.json')
}

function oauthFile(opts?: AuthStoreOpts): string {
  return join(resolveAuthDir(opts), 'openai-oauth.json')
}

function legacyCasualKeyFile(opts?: AuthStoreOpts): string {
  return join(resolveDataDir(opts?.dataDir), 'casual-api.key')
}

const fileQueues = new Map<string, Promise<void>>()

function serialFor(filePath: string, job: () => Promise<void>): Promise<void> {
  const prev = fileQueues.get(filePath) ?? Promise.resolve()
  const run = prev.then(job)
  fileQueues.set(filePath, run.catch(() => {}))
  return run
}

export async function ensureAuthDir(authDir: string): Promise<void> {
  await mkdir(authDir, { recursive: true, mode: 0o700 })
  await chmod(authDir, 0o700).catch(() => {})
}

async function writeSecretJson(filePath: string, data: unknown): Promise<void> {
  await serialFor(filePath, async () => {
    await ensureAuthDir(dirname(filePath))
    const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`
    try {
      await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
      await chmod(tmp, 0o600).catch(() => {})
      await rename(tmp, filePath)
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => {})
      throw e
    }
  })
}

function readKeysSync(filePath: string): StoredKeysFile {
  try {
    if (!existsSync(filePath)) return { version: 1, keys: {} }
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<StoredKeysFile>
    const keys: Record<string, string> = {}
    if (raw.keys && typeof raw.keys === 'object') {
      for (const [k, v] of Object.entries(raw.keys)) {
        if (typeof v === 'string' && v.trim()) keys[k] = v.trim()
      }
    }
    return { version: 1, keys }
  } catch {
    return { version: 1, keys: {} }
  }
}

async function readKeys(filePath: string): Promise<StoredKeysFile> {
  try {
    const raw = JSON.parse(await readFile(filePath, 'utf8')) as Partial<StoredKeysFile>
    const keys: Record<string, string> = {}
    if (raw.keys && typeof raw.keys === 'object') {
      for (const [k, v] of Object.entries(raw.keys)) {
        if (typeof v === 'string' && v.trim()) keys[k] = v.trim()
      }
    }
    return { version: 1, keys }
  } catch {
    return { version: 1, keys: {} }
  }
}

/**
 * Migrates legacy `DATA_DIR/casual-api.key` into `DATA_DIR/auth/keys.json` (`0o600`),
 * then removes the legacy root file after verified write.
 */
export async function migrateLegacyCasualKey(opts?: AuthStoreOpts): Promise<boolean> {
  const legacy = legacyCasualKeyFile(opts)
  if (!existsSync(legacy)) return false
  let rawKey = ''
  try {
    rawKey = (await readFile(legacy, 'utf8')).trim()
  } catch {
    return false
  }
  if (!rawKey) {
    await rm(legacy, { force: true }).catch(() => {})
    return false
  }
  const dest = keysFile(opts)
  const store = await readKeys(dest)
  if (!store.keys.casual) {
    store.keys.casual = rawKey
    await writeSecretJson(dest, store)
  }
  await rm(legacy, { force: true }).catch(() => {})
  return true
}

export async function getProviderKey(providerOrId: string, opts?: AuthStoreOpts): Promise<string> {
  const id = providerOrId.trim()
  if (!id) return ''
  if (id === 'casual') {
    const env = process.env.WC_CASUAL_KEY?.trim()
    if (env) return env
  }
  const store = await readKeys(keysFile(opts))
  if (store.keys[id]) return store.keys[id]
  if (id === 'casual') {
    const migrated = await migrateLegacyCasualKey(opts)
    if (migrated) {
      const reloaded = await readKeys(keysFile(opts))
      return reloaded.keys.casual ?? ''
    }
  }
  return ''
}

export function getProviderKeySync(providerOrId: string, opts?: AuthStoreOpts): string {
  const id = providerOrId.trim()
  if (!id) return ''
  if (id === 'casual') {
    const env = process.env.WC_CASUAL_KEY?.trim()
    if (env) return env
  }
  const store = readKeysSync(keysFile(opts))
  if (store.keys[id]) return store.keys[id]
  if (id === 'casual') {
    const legacy = legacyCasualKeyFile(opts)
    try {
      if (existsSync(legacy)) return readFileSync(legacy, 'utf8').trim()
    } catch {
      return ''
    }
  }
  return ''
}

const keyWriteQueue = new Map<string, Promise<boolean>>()

export function setProviderKey(providerOrId: string, key: string, opts?: AuthStoreOpts): Promise<boolean> {
  const id = providerOrId.trim()
  if (!id) return Promise.reject(new Error('Provider id cannot be empty.'))
  const dest = keysFile(opts)
  const prev = keyWriteQueue.get(dest) ?? Promise.resolve(false)
  const run = prev.then(async () => {
    const clean = key.trim()
    const store = await readKeys(dest)
    if (clean) {
      store.keys[id] = clean
    } else {
      delete store.keys[id]
    }
    await writeSecretJson(dest, store)
    if (id === 'casual') {
      await rm(legacyCasualKeyFile(opts), { force: true }).catch(() => {})
    }
    return !!clean
  })
  keyWriteQueue.set(dest, run.catch(() => false))
  return run
}

export function maskSecretHint(key: string): string {
  if (!key) return ''
  return key.length >= 10 ? `...${key.slice(-4)}` : '****'
}

export async function getProviderAuthStatuses(opts?: AuthStoreOpts): Promise<Record<string, ProviderAuthStatus>> {
  await migrateLegacyCasualKey(opts).catch(() => false)
  const store = await readKeys(keysFile(opts))
  const ids = new Set<string>([...DEFAULT_KNOWN_PROVIDERS, ...Object.keys(store.keys)])
  const out: Record<string, ProviderAuthStatus> = {}
  for (const provider of ids) {
    const key = provider === 'casual' ? (process.env.WC_CASUAL_KEY?.trim() || store.keys[provider] || '') : (store.keys[provider] ?? '')
    out[provider] = {
      provider,
      hasKey: key.length > 0,
      ...(key.length > 0 ? { keyHint: maskSecretHint(key) } : {}),
    }
  }
  return out
}

// ---------------------------------------------------------------- Official ChatGPT Loopback PKCE OAuth

export function generatePkce(): { verifier: string; challenge: string; state: string } {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const state = randomBytes(24).toString('base64url')
  return { verifier, challenge, state }
}

export function decodeJwtClaims(token?: string): { email?: string; accountId?: string } {
  if (!token) return {}
  try {
    const parts = token.split('.')
    if (parts.length < 2) return {}
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<string, unknown>
    const email = typeof payload.email === 'string' ? payload.email : undefined
    const authClaim = payload['https://api.openai.com/auth']
    let accountId: string | undefined
    if (authClaim && typeof authClaim === 'object') {
      const id = (authClaim as Record<string, unknown>).chatgpt_account_id
      if (typeof id === 'string' && id) accountId = id
    }
    if (!accountId && typeof payload.chatgpt_account_id === 'string') {
      accountId = payload.chatgpt_account_id
    }
    return { email, accountId }
  } catch {
    return {}
  }
}

async function readOAuthTokens(opts?: AuthStoreOpts): Promise<StoredOAuthTokens | undefined> {
  try {
    const raw = JSON.parse(await readFile(oauthFile(opts), 'utf8')) as Partial<StoredOAuthTokens>
    if (typeof raw.accessToken === 'string' && raw.accessToken && typeof raw.expiresAt === 'number') {
      return {
        accessToken: raw.accessToken,
        ...(typeof raw.refreshToken === 'string' ? { refreshToken: raw.refreshToken } : {}),
        expiresAt: raw.expiresAt,
        ...(typeof raw.idToken === 'string' ? { idToken: raw.idToken } : {}),
        ...(typeof raw.accountId === 'string' ? { accountId: raw.accountId } : {}),
        ...(typeof raw.email === 'string' ? { email: raw.email } : {}),
      }
    }
    return undefined
  } catch {
    return undefined
  }
}

function safeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

let activeOAuthCancel: (() => void) | undefined

export function isChatGptOAuthPending(): boolean {
  return !!activeOAuthCancel
}

export function cancelActiveChatGptOAuth(): void {
  activeOAuthCancel?.()
}

export async function startChatGptOAuth(opts: OAuthConfig = {}): Promise<ActiveOAuthFlow> {
  if (activeOAuthCancel) {
    activeOAuthCancel()
  }

  const clientId = opts.clientId ?? (process.env.WC_OPENAI_OAUTH_CLIENT_ID || DEFAULT_OPENAI_OAUTH_CLIENT_ID)
  const authorizeUrlBase = opts.authorizeUrl ?? AUTHORIZE_URL
  const tokenUrl = opts.tokenUrl ?? TOKEN_URL
  const scope = opts.scope ?? DEFAULT_SCOPE
  const requestedPort = opts.redirectPort ?? DEFAULT_REDIRECT_PORT
  const timeoutMs = opts.timeoutMs ?? 5 * 60_000
  const fetchFn = opts.fetchFn ?? fetch

  const { verifier, challenge, state } = generatePkce()

  let server: Server | undefined
  let settled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let resolveDone!: (tokens: StoredOAuthTokens) => void
  let rejectDone!: (err: Error) => void

  const done = new Promise<StoredOAuthTokens>((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })
  // Prevent unhandledRejection warnings if fail() runs before the caller awaits `done`.
  done.catch(() => {})

  const cleanup = () => {
    if (timer) clearTimeout(timer)
    timer = undefined
    if (activeOAuthCancel === cancel) activeOAuthCancel = undefined
    opts.signal?.removeEventListener('abort', onAbort)
    if (server) {
      const s = server
      server = undefined
      s.close()
    }
  }

  const fail = (err: Error) => {
    if (settled) return
    settled = true
    cleanup()
    rejectDone(err)
  }

  const succeed = (tokens: StoredOAuthTokens) => {
    if (settled) return
    settled = true
    cleanup()
    resolveDone(tokens)
  }

  const cancel = () => fail(new Error('ChatGPT OAuth sign-in cancelled.'))
  const onAbort = () => cancel()
  activeOAuthCancel = cancel
  if (opts.signal) {
    if (opts.signal.aborted) {
      cancel()
      return { authorizeUrl: '', port: 0, done, cancel }
    }
    opts.signal.addEventListener('abort', onAbort, { once: true })
  }

  const listeningPort = await new Promise<number>((resolve, reject) => {
    const srv = createServer((req, res) => {
      const url = new URL(req.url || '/', `http://127.0.0.1`)
      if (url.pathname !== '/auth/callback') {
        res.writeHead(404, { 'Content-Type': 'text/plain' })
        res.end('Not found')
        return
      }
      const errParam = url.searchParams.get('error')
      const errDesc = url.searchParams.get('error_description')
      if (errParam) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end('<html><body><h2>Sign-in failed</h2><p>You may close this tab.</p></body></html>')
        fail(new Error(`ChatGPT OAuth error: ${errDesc || errParam}`))
        return
      }
      const code = url.searchParams.get('code') ?? ''
      const returnedState = url.searchParams.get('state') ?? ''
      if (!code || !returnedState || !safeEqualStr(returnedState, state)) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end('<html><body><h2>Invalid OAuth state</h2><p>Please retry sign-in from Waifufy Code.</p></body></html>')
        fail(new Error('ChatGPT OAuth callback state mismatch or missing code.'))
        return
      }

      const redirectUri = `http://127.0.0.1:${listeningPort}/auth/callback`
      void (async () => {
        try {
          const body = new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: clientId,
            code,
            code_verifier: verifier,
            redirect_uri: redirectUri,
          })
          const tokenRes = await fetchFn(tokenUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: body.toString(),
          })
          if (!tokenRes.ok) {
            const text = await tokenRes.text().catch(() => '')
            throw new Error(`Token exchange failed (${tokenRes.status}): ${text.slice(0, 300)}`)
          }
          const json = (await tokenRes.json()) as {
            access_token?: string
            refresh_token?: string
            expires_in?: number
            id_token?: string
          }
          if (!json.access_token) throw new Error('Token response missing access_token.')
          const claims = decodeJwtClaims(json.id_token ?? json.access_token)
          const tokens: StoredOAuthTokens = {
            accessToken: json.access_token,
            ...(json.refresh_token ? { refreshToken: json.refresh_token } : {}),
            expiresAt: Date.now() + (typeof json.expires_in === 'number' ? json.expires_in : 3600) * 1000,
            ...(json.id_token ? { idToken: json.id_token } : {}),
            ...(claims.email ? { email: claims.email } : {}),
            ...(claims.accountId ? { accountId: claims.accountId } : {}),
          }
          await writeSecretJson(oauthFile(opts), tokens)
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end('<html><body><h2>Signed in to ChatGPT</h2><p>You can close this window and return to Waifufy Code.</p></body></html>')
          succeed(tokens)
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end('<html><body><h2>Token exchange failed</h2><p>You may close this tab.</p></body></html>')
          fail(e instanceof Error ? e : new Error(String(e)))
        }
      })()
    })
    server = srv
    srv.once('error', (err) => {
      cleanup()
      reject(err)
    })
    srv.listen(requestedPort, '127.0.0.1', () => {
      const addr = srv.address()
      const boundPort = typeof addr === 'object' && addr ? addr.port : requestedPort
      resolve(boundPort)
    })
  })

  const redirectUri = `http://127.0.0.1:${listeningPort}/auth/callback`
  const authUrl = new URL(authorizeUrlBase)
  authUrl.searchParams.set('response_type', 'code')
  authUrl.searchParams.set('client_id', clientId)
  authUrl.searchParams.set('redirect_uri', redirectUri)
  authUrl.searchParams.set('scope', scope)
  authUrl.searchParams.set('code_challenge', challenge)
  authUrl.searchParams.set('code_challenge_method', 'S256')
  authUrl.searchParams.set('state', state)

  timer = setTimeout(() => fail(new Error('ChatGPT OAuth sign-in timed out.')), timeoutMs)
  timer.unref?.()

  if (opts.openUrl) {
    try {
      await opts.openUrl(authUrl.toString())
    } catch (e) {
      fail(e instanceof Error ? e : new Error(String(e)))
    }
  }

  return { authorizeUrl: authUrl.toString(), port: listeningPort, done, cancel }
}

const refreshInFlight = new Map<string, Promise<StoredOAuthTokens | undefined>>()

export async function getValidChatGptToken(opts: OAuthConfig = {}): Promise<StoredOAuthTokens | undefined> {
  const existing = await readOAuthTokens(opts)
  if (!existing) return undefined
  if (existing.expiresAt - Date.now() > 60_000) return existing
  if (!existing.refreshToken) return undefined

  const file = oauthFile(opts)
  const inflight = refreshInFlight.get(file)
  if (inflight) return inflight

  const clientId = opts.clientId ?? (process.env.WC_OPENAI_OAUTH_CLIENT_ID || DEFAULT_OPENAI_OAUTH_CLIENT_ID)
  const tokenUrl = opts.tokenUrl ?? TOKEN_URL
  const fetchFn = opts.fetchFn ?? fetch

  const refreshPromise = (async (): Promise<StoredOAuthTokens | undefined> => {
    try {
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: clientId,
        refresh_token: existing.refreshToken!,
      })
      const res = await fetchFn(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      })
      if (!res.ok) return undefined
      const json = (await res.json()) as {
        access_token?: string
        refresh_token?: string
        expires_in?: number
        id_token?: string
      }
      if (!json.access_token) return undefined
      const claims = decodeJwtClaims(json.id_token ?? json.access_token)
      const updated: StoredOAuthTokens = {
        accessToken: json.access_token,
        refreshToken: json.refresh_token ?? existing.refreshToken,
        expiresAt: Date.now() + (typeof json.expires_in === 'number' ? json.expires_in : 3600) * 1000,
        ...(json.id_token ? { idToken: json.id_token } : existing.idToken ? { idToken: existing.idToken } : {}),
        ...(claims.email ?? existing.email ? { email: claims.email ?? existing.email } : {}),
        ...(claims.accountId ?? existing.accountId ? { accountId: claims.accountId ?? existing.accountId } : {}),
      }
      await writeSecretJson(file, updated)
      return updated
    } finally {
      refreshInFlight.delete(file)
    }
  })()

  refreshInFlight.set(file, refreshPromise)
  return refreshPromise
}

export async function logoutChatGptOAuth(opts?: AuthStoreOpts): Promise<void> {
  await rm(oauthFile(opts), { force: true }).catch(() => {})
}

export async function getChatGptOAuthStatus(opts?: AuthStoreOpts): Promise<ChatGptOAuthStatus> {
  const tokens = await readOAuthTokens(opts)
  if (!tokens) {
    return { loggedIn: false, pending: isChatGptOAuthPending() }
  }
  return {
    loggedIn: true,
    pending: isChatGptOAuthPending(),
    ...(tokens.email ? { email: tokens.email } : {}),
    ...(tokens.accountId ? { accountId: tokens.accountId } : {}),
    expiresAt: tokens.expiresAt,
  }
}
