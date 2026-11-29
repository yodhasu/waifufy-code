import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { HARNESS_ENGINES, MODEL_KINDS, PROVIDER_KINDS, VOICE_MODELS, type HarnessProfile, type ProviderKind, type Settings } from './protocol.ts'
import { cleanMotions } from './motions.ts'
import { DEFAULT_VOICE_ID, REM_VOICE_STYLE } from './voice-style.ts'

/** Everything the app writes: settings, saves registry, thumbnails, logs. */
export const DATA_DIR = process.env.WC_DATA_DIR || join(process.env.APPDATA ?? join(homedir(), '.config'), 'waifufy-code')
export const AUTH_DIR = join(DATA_DIR, 'auth')
export const DREAMS_DIR = join(DATA_DIR, 'dreams')
export const OVERLAYS_DIR = join(DATA_DIR, 'harness-overlays')
const FILE = join(DATA_DIR, 'settings.json')

/** Where costume folders are looked for when `appearance.modelsDir` is empty or missing, in order. */
export function modelDirCandidates(): string[] {
  // The E2E suite turns the search off to play a first run on a machine without the costumes.
  if (process.env.WC_NO_MODEL_SEARCH === '1') return []
  const home = homedir()
  return [
    join(home, 'Downloads', 'ReZero LiM Live2D Characters', 'Live2D Characters'),
    join(home, 'Documents', 'Work', 'waifufy', 'assets', 'models'),
    ...(process.env.WAIFUFY_HOME ? [join(process.env.WAIFUFY_HOME, 'assets', 'models')] : []),
  ]
}

export function defaultModelsDir() {
  return modelDirCandidates().find((d) => existsSync(d)) ?? ''
}

export function defaultSettings(): Settings {

  return {
    version: 1,
    onboarded: false,
    profile: {
      displayName: 'Master',
      callMe: 'Master',
      honorific: 'kun',
      customHonorific: '',
      pronouns: 'he/him',
      title: 'Developer',
      about: '',
      avatar: '',
      nameColor: '#c9973f',
    },
    waifu: {
      name: 'Rem',
      series: 'Re:Zero − Starting Life in Another World',
      relationship: 'maid',
      relationshipCustom: '',
      personalityPreset: 'devoted',
      personality: 'Devoted, earnest and warm, a little playful. Takes pride in doing work properly, worries when something is risky, and is quietly happy when things go well. Never sarcastic toward the user.',
      formality: 60,
      playfulness: 40,
      verbosity: 45,
      catchphrases: [],
      japanese: true,
      kaomoji: false,
      workVoice: 'full',
      expressiveness: 'normal',
      customInstructions: '',
      activePreset: '',
    },
    presets: [],
    appearance: {
      theme: 'system',
      accent: '#5b8de0',
      fontSize: 21,
      boxOpacity: 0.94,
      background: 'auto',
      petals: true,
      costume: 'ac_base_rem01',
      zoom: 1,
      modelsDir: defaultModelsDir(),
      model: 'live2d',
      mmdFile: '',
      motions: {},
    },
    motion: {
      textCps: 14,
      punctuationPauses: true,
      autoDelayMs: 1200,
      lipSync: true,
      idle: true,
      cursor: true,
      headpats: true,
      taps: true,
      gestures: true,
    },
    claude: { model: '', permissionMode: 'default', defaultDir: '', settingSources: ['user', 'project', 'local'] },
    voice: {
      enabled: true,
      voiceId: DEFAULT_VOICE_ID,
      model: 's2.1-pro-free',
      language: 'ja',
      speed: 1,
      volume: 80,
      subtitles: true,
      styleNotes: REM_VOICE_STYLE,
      pronunciations: '',
    },
    slack: { clientId: '' },
    casual: {
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-6-luna',
      reasoningEffort: 'none',
      claudeModel: 'sonnet',
      toolModel: 'haiku',
      shareWork: true,
      learning: true,
      idleMin: 60,
      judgeThreshold: 7,
      learnWith: 'claude',
      toWork: 'ask',
      initiative: true,
      boundaries: '',
    },
    harness: {
      engine: 'claude',
      work: {
        provider: 'openai-responses',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-6-luna',
        reasoningEffort: 'medium',
        authMode: 'api-key',
        webSearch: true,
        fastMode: false,
      },
      casual: {
        provider: 'openai-chat',
        baseUrl: 'https://raon-api.krafton.ai/v1',
        model: 'raon-1-mini',
        reasoningEffort: 'none',
        appraisalMode: 'async',
        optInBash: false,
        optInMcpServers: [],
      },
      utility: {
        enabled: false,
        provider: 'openai-chat',
        baseUrl: 'https://raon-api.krafton.ai/v1',
        model: 'raon-1-mini',
      },
      profiles: [],
    },
    card: '',
    lastDir: '',
    // UI plugins start off, and the merge below keeps whatever ids the stored file has (see protocol.ts).
    plugins: {},
  }
}

/** Deep-merges `stored` over the defaults, so settings written by an older version gain new keys. */
function merge<T>(base: T, stored: unknown): T {
  if (Array.isArray(base)) return (Array.isArray(stored) ? stored : base) as T
  if (typeof base !== 'object' || base === null) {
    return stored === undefined || (stored !== null && typeof stored !== typeof base) ? base : (stored as T)
  }
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) }
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    for (const [k, v] of Object.entries(stored)) out[k] = k in out ? merge(out[k], v) : v
  }
  return out as T
}

export async function loadSettings(): Promise<Settings> {
  let stored: unknown
  try {
    stored = JSON.parse(await readFile(FILE, 'utf8'))
  } catch {
    stored = undefined
  }
  const s = merge(defaultSettings(), stored)
  // v0 stored only { userName }. Migrated once: a file that already has a profile is v1, and the old key is
  // dropped so it is never written back (it would otherwise undo a later "Master" or a Reset on every load).
  const old = stored as { userName?: unknown; profile?: unknown } | undefined
  if (typeof old?.userName === 'string' && old.userName.trim() && !old.profile) {
    s.profile.displayName = s.profile.callMe = old.userName.trim()
  }
  delete (s as { userName?: unknown }).userName
  // Before 0.5.1 voice was a placeholder, { provider: 'off' }; the merge kept that key next to the new ones.
  delete (s.voice as { provider?: unknown }).provider
  if (!VOICE_MODELS.includes(s.voice.model)) s.voice.model = 's2.1-pro-free'
  if (s.voice.language !== 'en') s.voice.language = 'ja'
  if (typeof s.voice.pronunciations !== 'string') s.voice.pronunciations = ''
  // Only an empty folder gets the default here. A saved folder that is missing right now (an external drive not
  // plugged in yet) is kept; listing and serving costumes fall back to the default on their own meanwhile.
  if (!s.appearance.modelsDir) s.appearance.modelsDir = defaultModelsDir()
  if (!MODEL_KINDS.includes(s.appearance.model)) s.appearance.model = 'live2d'
  s.appearance.motions = cleanMotions(s.appearance.motions)
  const c = s.casual
  if (c.provider !== 'claude') c.provider = 'openai'
  if (c.learnWith !== 'casual') c.learnWith = 'claude'
  if (c.toWork !== 'compact' && c.toWork !== 'keep') c.toWork = 'ask'
  c.initiative = c.initiative !== false
  c.boundaries = typeof c.boundaries === 'string' ? c.boundaries.slice(0, 2000) : ''
  c.idleMin = Math.max(1, Math.min(24 * 60, Math.round(Number(c.idleMin)) || 60))
  c.judgeThreshold = Math.max(0, Math.min(10, Number(c.judgeThreshold) || 7))
  const h = s.harness
  const isKind = (v: unknown): v is ProviderKind => typeof v === 'string' && (PROVIDER_KINDS as readonly string[]).includes(v)
  if (!HARNESS_ENGINES.includes(h.engine)) h.engine = 'claude'
  if (!isKind(h.work.provider)) h.work.provider = 'openai-responses'
  if (h.work.authMode !== 'chatgpt-oauth') h.work.authMode = 'api-key'
  h.work.webSearch = h.work.webSearch !== false
  h.work.fastMode = h.work.fastMode === true
  if (!isKind(h.casual.provider)) h.casual.provider = 'openai-chat'
  if (h.casual.appraisalMode !== 'inline') h.casual.appraisalMode = 'async'
  h.casual.optInBash = h.casual.optInBash === true
  h.casual.optInMcpServers = Array.isArray(h.casual.optInMcpServers)
    ? h.casual.optInMcpServers.filter((x): x is string => typeof x === 'string' && x.trim() !== '')
    : []
  if (!isKind(h.utility.provider)) h.utility.provider = 'openai-chat'
  h.utility.enabled = h.utility.enabled === true
  h.profiles = Array.isArray(h.profiles)
    ? h.profiles.filter((p): p is HarnessProfile => {
        if (!p || typeof p !== 'object') return false
        const x = p as Record<string, unknown>
        return typeof x.id === 'string' && typeof x.label === 'string' && isKind(x.kind) && typeof x.baseUrl === 'string' && typeof x.model === 'string'
      })
    : []
  return s
}

let writeQueue: Promise<void> = Promise.resolve()

/** Writes atomically (unique temp file + rename, serialized), so a crash or concurrent save never corrupts settings. */
export function saveSettings(s: Settings): Promise<void> {
  const run = writeQueue.then(async () => {
    await mkdir(DATA_DIR, { recursive: true })
    const tmp = `${FILE}.${process.pid}.${randomUUID()}.tmp`
    try {
      await writeFile(tmp, JSON.stringify(s, null, 2) + '\n')
      await rename(tmp, FILE)
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => {})
      throw e
    }
  })
  writeQueue = run.catch(() => {})
  return run
}

export { addressOf } from './address.ts'
