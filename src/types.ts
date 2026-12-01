export const providers = ['claude', 'codex', 'agy'] as const
export const staleAfter = 125_000
export type Provider = typeof providers[number]
export interface Profile { id: string; provider: Provider; name: string }
export type WindowKind = 'fiveHour' | 'week' | 'day' | 'model' | 'other'
export interface Quota {
  id: string
  kind: WindowKind
  used: number
  resetsAt: number | null
  model?: string
}
export interface Usage {
  provider: Provider
  installed: boolean
  version?: string
  auth: 'authenticated' | 'signedOut' | 'unknown'
  account?: string
  plan?: string
  key?: string
  paidFallback: 'disabled' | 'enabled' | 'unknown'
  includedAvailable?: boolean
  creditBalance?: number
  extraUsed?: number
  creditHold?: boolean
  profile?: string
  source: string
  observedAt?: number
  checkedAt: number
  windows: Quota[]
  issue?: string
}
export interface Limits {
  enabled: boolean
  fiveHour: number
  week: number
  day: number
  model: number
  reserve: number
  warn: number
  block: number
  parallel: number
  priority: number
  runTurns: number
  useRunBudget?: boolean
  additionalSpend: number
  allowCreditRisk?: boolean
  modelCaps?: Record<string, number>
  teamCaps?: Partial<Record<'fiveHour' | 'week', number>>
}
export const defaults: Limits = {
  enabled: true, fiveHour: 85, week: 85, day: 85, model: 85, reserve: 15,
  warn: 70, block: 85, parallel: 1, priority: 0, runTurns: 12, additionalSpend: 0
}
export const windowCap = (limits: Limits, kind: WindowKind) =>
  ((kind === 'fiveHour' || kind === 'week') ? limits.teamCaps?.[kind] : undefined) ??
    Math.min(100 - limits.reserve, kind === 'other' ? 100 : limits[kind])
export const quotaCap = (limits: Limits, window: Quota) =>
  Math.min(limits.block, windowCap(limits, window.kind),
    window.model ? limits.modelCaps?.[window.model] ?? limits.model : 100)
export type Mode = 'Automatic' | 'Collaborative' | 'Review' | 'Debate'
export type RunStatus = 'running' | 'paused' | 'cancelled' | 'completed' | 'partial' | 'blocked' | 'failed'
export type TaskKind = 'work' | 'research' | 'review' | 'verify'
export interface Task {
  id: string
  repository?: string
  title: string
  description: string
  kind: TaskKind
  dependencies: string[]
  criteria: string[]
  preferred?: Provider
  recipient?: Provider
  model?: string
  provider?: Provider
  state: 'pending' | 'running' | 'done' | 'blocked' | 'failed'
  attempts: number
  result?: string
  worktree?: string
  commit?: string
  integrated?: boolean
  supersededBy?: string
  files?: string[]
  diff?: string
}
export interface StreamStep {
  kind: 'file' | 'search' | 'command' | 'tool' | 'session' | 'response'
  state?: 'running' | 'done' | 'failed' | 'unconfirmed'
  detail?: string
}
export interface Event {
  id: number
  at: number
  from: Provider | 'user' | 'system'
  to: Provider | 'team' | 'supervisor'
  type: string
  text: string
  task?: string
  step?: StreamStep
}
export interface AgentState {
  state: 'Idle' | 'Planning' | 'Working' | 'Waiting' | 'Reviewing' | 'Blocked' | 'Completed' | 'Failed'
  task?: string
  startedAt?: number
  lastAt?: number
  endedAt?: number
  activity?: string
  model?: string
  session?: string
  profile?: string
}
export interface Verification {
  name: string
  ok: boolean
  output: string
  repository?: string
  revision?: string
  workingTreeModified?: boolean
}
export interface RepositoryCheckout {
  repo: string
  branch: string
  base: string
  integration: string
}
export interface RunRepository extends RepositoryCheckout { key: string; name: string }
export interface Run extends RepositoryCheckout {
  id: string
  extraRepositories?: RunRepository[]
  objective: string
  mode: Mode
  supervisor: Provider
  status: RunStatus
  createdAt: number
  endedAt?: number
  wakeAt?: number
  deadline: number
  maxMinutes: number
  maxTurns: number
  maxParallel: number
  autoResume: boolean
  turns: Partial<Record<Provider, number>>
  profileTurns?: Record<string, number>
  iterations: number
  plan: string
  criteria: string[]
  decisions: string[]
  events: Event[]
  tasks: Task[]
  evidence: Verification[]
  verificationCommand?: string[]
  verificationCommands?: Record<string, string[][]>
  verificationProposals?: Record<string, string[][]>
  verificationScripts?: Record<string, string[][]>
  verificationHead?: string
  agents: Record<Provider, AgentState>
  activeTurns?: Partial<Record<Provider, Record<string, AgentState>>>
  sessions: Record<string, { id?: string; cursor: number }>
  logs: Record<Provider, string>
  summary?: string
}

export function runRepositories(run: RepositoryCheckout & { extraRepositories?: RunRepository[] }): RunRepository[] {
  const { repo, branch, base, integration } = run
  return [{ key: 'main', name: repo.split(/[\\/]/).at(-1) || repo, repo, branch, base, integration },
    ...(run.extraRepositories ?? [])]
}

export function timedOut(run: Pick<Run, 'status' | 'events'>) {
  return (run.status === 'paused' || run.status === 'partial' || run.status === 'blocked') &&
    run.events.findLast(event => ['timeout', 'limit', 'resume', 'pause', 'quota', 'final'].includes(event.type))?.text ===
      'Tiempo máximo de ejecución alcanzado'
}

export const turnBudgetMessage = 'Presupuesto de turnos agotado'

export function turnBudgetExhausted(run: Pick<Run, 'status' | 'iterations' | 'maxTurns'>) {
  return run.iterations >= run.maxTurns && ['paused', 'blocked', 'partial'].includes(run.status)
}
