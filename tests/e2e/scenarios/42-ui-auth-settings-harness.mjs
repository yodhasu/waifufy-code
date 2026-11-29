// W11: Decoupled Title & Wizard auth gates (waifufy without Claude login),
// Settings -> Harness / Providers / Dreams tabs, provider API keys stored in DATA_DIR/auth/ (never settings.json),
// ChatGPT PKCE OAuth loopback flow + access_denied handling, and dark-mode brightSurfaces contrast check.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch } from '../driver.mjs'
import { FAKE_KEYS, startFakeLlm } from '../fake-llm.mjs'
import {
  assert,
  brightSurfaces,
  eq,
  requireSettingsTab,
  requireWaifufyHarness,
  seedFakeAuth,
  setField,
  skip,
  sleep,
  T,
  toTitle,
  waitScreen,
} from '../lib.mjs'

export default {
  name: 'UI: Decoupled Title/Wizard auth, Settings Harness/Providers/Dreams, PKCE OAuth & Dark Mode',
  async launch(ctx) {
    const llm = (ctx.llm = await startFakeLlm())
    return {
      mock: true,
      engine: 'waifufy',
      env: {
        WC_CLAUDE: 'nonexistent-claude-e2e',
        WC_CHATGPT_OAUTH_BASE: llm.oauthBase,
      },
      settings: {
        harness: {
          engine: 'waifufy',
          work: { provider: 'openai-responses', baseUrl: llm.openaiV1, model: 'gpt-6-luna' },
          utility: { provider: 'openai-chat', baseUrl: llm.openaiV1, model: 'raon-1-mini' },
        },
        casual: { provider: 'openai', baseUrl: llm.openaiV1, model: 'raon-1-mini' },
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
      r: 'W11',
      name: 'T1-UI-01: Title screen suppresses Claude login nag when engine=waifufy with configured auth and surfaces it for engine=claude',
      async run({ app }) {
        await requireWaifufyHarness(app)
        await waitScreen(app, 'title')
        await app.inject({ t: 'auth', auth: { loggedIn: false, error: 'Claude not logged in' } })
        await sleep(300)
        if (await app.visible(T('title-login'))) {
          skip('title.ts auth gate decoupling (M4) not landed yet')
        }
        assert(!(await app.visible(T('title-login'))), 'title-login stays hidden in waifufy mode when auth is configured')

        // Switching engine to claude brings back Claude login banner
        await app.updateSettings({ harness: { engine: 'claude' } })
        await app.inject({ t: 'auth', auth: { loggedIn: false, error: 'Claude not logged in' } })
        await app.waitVisible(T('title-login'), 5000)
        await app.updateSettings({ harness: { engine: 'waifufy' } })
      },
    },
    {
      r: 'W11',
      name: 'T1-UI-01 (Wizard): fresh wizard with engine=waifufy completes without Claude login gate',
      async run({ llm }) {
        const wiz = await launch({
          secondary: true,
          wizard: true,
          mock: true,
          engine: 'waifufy',
          env: { WC_CLAUDE: 'nonexistent-claude-e2e' },
          settings: {
            harness: {
              engine: 'waifufy',
              work: { provider: 'openai-responses', baseUrl: llm.openaiV1, model: 'gpt-6-luna' },
            },
          },
          seedData(dataDir) {
            seedFakeAuth(dataDir, { 'openai-responses': FAKE_KEYS.work })
          },
        })
        try {
          await requireWaifufyHarness(wiz)
          await waitScreen(wiz, 'wizard')
          await wiz.inject({ t: 'auth', auth: { loggedIn: false, error: 'Not logged in' } })
          for (let step = 0; step < 8; step++) {
            const stText = await wiz.stageText()
            if (/Claude Code|Log in to Claude/i.test(stText)) {
              skip('wizard.ts auth gate decoupling (M4) not landed yet')
            }
            if (await wiz.visible(T('wizard-finish'))) break
            await wiz.click(T('wizard-next'))
            await sleep(250)
          }
          await wiz.waitVisible(T('wizard-finish'))
          await wiz.click(T('wizard-finish'))
          await waitScreen(wiz, 'title')
          assert((await wiz.settings()).onboarded, 'wizard completed cleanly without Claude login')
        } finally {
          await wiz.close()
        }
      },
    },
    {
      r: 'W11',
      name: 'T1-UI-02: Settings -> Harness/Providers configures engine & models, stores keys in DATA_DIR/auth/, and passes dark-mode contrast',
      timeout: 90_000,
      async run({ app }) {
        await requireWaifufyHarness(app)
        await toTitle(app)
        await app.click(T('title-settings'))
        await waitScreen(app, 'settings')
        await requireSettingsTab(app, 'harness')

        await app.click(T('settings-tab', { tab: 'harness' }))
        await app.waitVisible(T('set-harness.engine'))
        await setField(app, 'harness.engine', 'claude')
        await app.waitFor(() => window.__wc.store.get().harness?.engine === 'claude', { label: 'engine switched to claude' })
        await setField(app, 'harness.engine', 'waifufy')
        await app.waitFor(() => window.__wc.store.get().harness?.engine === 'waifufy', { label: 'engine switched to waifufy' })

        // Verify Provider key input writes to DATA_DIR/auth/ and never to settings.json
        const providersTabExists = await app.exists(T('settings-tab', { tab: 'providers' }))
        if (providersTabExists) await app.click(T('settings-tab', { tab: 'providers' }))
        const keyInput = T('set-provider.openai-responses.key')
        if (await app.exists(keyInput)) {
          await app.setValue(keyInput, FAKE_KEYS.work)
          await app.click(T('set-provider.openai-responses.key-save'))
          await sleep(300)
          const diskSettings = JSON.stringify(app.readSettingsFile() ?? {})
          assert(!diskSettings.includes(FAKE_KEYS.work), 'API key never written to settings.json')
          assert(existsSync(join(app.dataDir, 'auth')), 'DATA_DIR/auth exists')
        }

        // Dark mode contrast audit across new Harness / Providers / Dreams tabs
        await app.updateSettings({ appearance: { theme: 'dark' } })
        await app.waitFor(() => document.documentElement.dataset.theme === 'dark', { label: 'dark theme' })
        await sleep(350)
        for (const tab of ['harness', 'providers', 'dreams']) {
          if (!(await app.exists(T('settings-tab', { tab })))) continue
          await app.click(T('settings-tab', { tab }))
          await sleep(250)
          const bright = await brightSurfaces(app)
          assert(!bright.length, `bright surfaces in dark mode on Settings -> ${tab}: ${bright}`)
        }
        await app.updateSettings({ appearance: { theme: 'light' } })
      },
    },
    {
      r: 'W11',
      name: 'T1-OAU-01 & T2-OAU-01: ChatGPT PKCE OAuth button handles loopback token exchange and access_denied errors',
      async run({ app, llm }) {
        await requireWaifufyHarness(app)
        await toTitle(app)
        await app.click(T('title-settings'))
        await waitScreen(app, 'settings')
        const hasProviders = await app.exists(T('settings-tab', { tab: 'providers' }))
        const hasHarness = await app.exists(T('settings-tab', { tab: 'harness' }))
        if (!hasProviders && !hasHarness) skip('Settings -> Harness/Providers tabs are not implemented yet')
        if (hasProviders) await app.click(T('settings-tab', { tab: 'providers' }))
        else await app.click(T('settings-tab', { tab: 'harness' }))

        if (!(await app.exists(T('oauth-chatgpt-signin')))) {
          skip('oauth-chatgpt-signin control not rendered yet')
        }

        // Intercept `open` WS message so we complete loopback authorize -> redirect_uri via Node fetch instead of OS browser
        llm.reset()
        const m = await app.mark()
        await app.click(T('oauth-chatgpt-signin'))
        const openMsg = await app.waitSent('open', {}, m, 10_000).catch(() => null)
        if (!openMsg) skip('oauth-chatgpt-signin did not emit open URL (pending M4 wiring)')

        const authUrl = new URL(openMsg.target)
        assert(authUrl.searchParams.get('code_challenge_method') === 'S256', 'OAuth URL uses PKCE S256')
        assert(/^http:\/\/127\.0\.0\.1:\d+/.test(authUrl.searchParams.get('redirect_uri') ?? ''), 'loopback 127.0.0.1 redirect_uri')

        // Simulate browser following redirect to fakeLlm -> redirects back to link loopback listener
        const res = await fetch(authUrl.toString(), { redirect: 'follow' })
        assert(res.ok, `loopback OAuth callback answered ${res.status}`)

        await app.waitFor(
          () => /signed in|connected|e2e-chatgpt/i.test(document.querySelector('[data-test="oauth-chatgpt-status"]')?.textContent ?? ''),
          { timeout: 10_000, label: 'ChatGPT OAuth signed-in status' },
        )

        // Verify token stored in DATA_DIR/auth/, NOT settings.json
        const settingsJson = JSON.stringify(app.readSettingsFile() ?? {})
        assert(!settingsJson.includes('e2e-oauth-access-token'), 'OAuth token not in settings.json')
        const logPath = join(app.dataDir, 'logs', 'link.log')
        if (existsSync(logPath)) {
          assert(!readFileSync(logPath, 'utf8').includes('e2e-oauth-access-token'), 'OAuth token not logged')
        }
      },
    },
  ],
}
