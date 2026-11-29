import type { Mood } from './affection.ts'
import type { Mods } from './mods/index.ts'
import type { ChatMode, CtlOp, Image, PermissionModeName, SessionEvent, Settings } from './protocol.ts'

export type PermissionUpdateDestination = 'userSettings' | 'projectSettings' | 'localSettings' | 'session' | 'cliArg'
export type PermissionRuleValue = { toolName: string; ruleContent?: string }
export type HarnessPermissionUpdate =
  | { type: 'addRules' | 'replaceRules' | 'removeRules'; rules: PermissionRuleValue[]; behavior: 'allow' | 'deny' | 'ask'; destination: PermissionUpdateDestination }
  | { type: 'setMode'; mode: PermissionModeName | 'dontAsk'; destination: PermissionUpdateDestination }
  | { type: 'addDirectories' | 'removeDirectories'; directories: string[]; destination: PermissionUpdateDestination }

export type ToolPermissionResult =
  | { behavior: 'allow'; updatedInput?: Record<string, unknown>; updatedPermissions?: HarnessPermissionUpdate[]; toolUseID?: string }
  | { behavior: 'deny'; message: string; interrupt?: boolean; toolUseID?: string }

export type ToolPermissionOptions = {
  signal: AbortSignal
  suggestions?: HarnessPermissionUpdate[]
  blockedPath?: string
  mcpServer?: { name: string; source: string }
  decisionReason?: string
  toolUseID: string
  agentID?: string
  requestId: string
  title?: string
  displayName?: string
  description?: string
  suppressAlwaysAllowRule?: boolean
  defaultToNo?: boolean
}

export type PermitTool = (toolName: string, input: Record<string, unknown>, options: ToolPermissionOptions) => Promise<ToolPermissionResult | null>

/** Contract between server.ts and a session implementation: session.ts (real SDK) or mock.ts (E2E tests). */
export type SessionOptions = {
  /** Chosen by the app in `start`; server.ts tags every emitted event with it. */
  epoch: number
  cwd: string
  resume?: string
  /** With `resume`: keep the transcript up to and including this entry (a rewind). */
  resumeAt?: string
  /** With `resumeAt`: the prompt whose turn the rewind drops. */
  dropsTurn?: string
  settings: Settings
  /** Full path to the Claude Code executable (bundled claude.exe in release); undefined = SDK default lookup. */
  claudePath?: string
  emit(e: SessionEvent): void
  /** The mods whose tools and skills the agent gets; absent (tests) = none. */
  mods?: Mods
}

export interface SessionApi {
  readonly epoch: number
  readonly cwd: string
  /** Current SDK session id; changes after /clear. */
  sessionId(): string | undefined
  /** Starts the CLI and completes the handshake; emits `ready` (and `stats`). Never throws: failures are emitted as `error` + `ended`. */
  start(): Promise<void>
  /** `now`: while a turn runs, deliver it to that turn at once (the CLI's Ctrl+Enter) instead of after it. */
  say(text: string, images?: Image[], now?: boolean, mood?: Mood): void
  /** `!cmd`: runs it in `cwd`, emits `shell_result`, and appends input+output to context without a turn. */
  shell(command: string): Promise<void>
  interrupt(): Promise<void>
  /** Intentional shutdown: no `error` for the resulting abort; emits `ended` with reason 'closed'. */
  close(): void
  setMode(mode: PermissionModeName): Promise<void>
  setModel(model: string): Promise<void>
  answerPermission(id: string, decision: 'allow' | 'always' | 'deny' | 'feedback', message?: string, option?: string): void
  answerQuestion(id: string, answers: Record<string, string>): void
  /** Calls an SDK session control (CTL_OPS); rejects with its error. */
  control(op: CtlOp, args: unknown[]): Promise<unknown>
  /** The user's answer to an `ask_elicit`; throws when an accepted form doesn't fit the server's schema. */
  answerElicit(id: string, action: 'accept' | 'decline' | 'cancel', content?: Record<string, unknown>): void
  answerPlan(id: string, decision: 'auto' | 'manual' | 'keep', message?: string): void
  /** Adds a user-role text to the transcript without a turn (a casual exchange, so work mode remembers it). */
  appendContext(text: string): void
  /** The permission check a side run (her casual toolkit) asks through: the same prompts as the session's own tools. */
  permit: PermitTool
  /** Work or casual (casual/modes.ts wraps every session with it). `compact`: back to work from a summary. */
  setChatMode?(mode: ChatMode, compact?: boolean): Promise<void>
  /** A client's composer has a draft or not (casual/modes.ts): her own messages wait while anyone types. */
  typing?(client: string, on: boolean): void
}

export type SessionFactory = (opts: SessionOptions) => SessionApi
