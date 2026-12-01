import { randomUUID } from 'node:crypto'
import { basename, isAbsolute, join, relative } from 'node:path'
import { adapters } from './agent.ts'
import { actions, edits, newTask, protocol, providerOf, record, string, strings } from './actions.ts'
import { applyEdits, checkpoint, createWorktree, diff, head, inspectRepo, integrate, trackedChanges, verificationDiagnostic, verificationScript, verify } from './git.ts'
import { admission, candidates, limitsFor, limitsKey } from './scheduler.ts'
import { defaults, providers, runRepositories, timedOut, turnBudgetExhausted, turnBudgetMessage } from '../src/types.ts'
import type { AgentState, Event, Limits, Mode, Provider, Run, Task } from '../src/types.ts'
import type { Data } from './store.ts'
import type { UsageMonitor } from './usage.ts'
import { redact } from './process.ts'

type Active = { provider: Provider; profile: string; model?: string; account?: string; controller: AbortController }
type Running = { controller: AbortController; turns: Active[]; cooldown: Set<string> }
type RunInput = { repo: string; objective: string; mode: Mode; supervisor: Provider; maxMinutes: number; maxTurns: number;
  maxParallel: number; autoResume: boolean; allowScripts: boolean; verificationCommand?: unknown; extraRepos?: unknown }
const modes = ['Automatic', 'Collaborative', 'Review', 'Debate'] as const
const privateText = (value: unknown, size = 6000) => redact(string(value, size))
const range = (value: unknown, lower: number, upper: number, fallback: number) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(upper, Math.max(lower, value)) : fallback
const initialAgent = (): AgentState => ({ state: 'Idle' })
function verificationArgs(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 20 ||
    !value.every(arg => typeof arg === 'string' && arg.length <= 600 && !arg.includes('\0'))) return false
  const [executable] = value
  return /^[\w.-]{1,90}$/.test(executable) ||
    isAbsolute(executable) && !/[\r\n]/.test(executable) && (process.platform !== 'win32' || /\.exe$/i.test(executable))
}
const verificationCommands = (value: unknown): value is string[][] =>
  Array.isArray(value) && value.length > 0 && value.length <= 6 && value.every(verificationArgs)

function resolveTask(run: Run, id: string): Task | undefined {
  const visited = new Set<string>()
  let task = run.tasks.find(t => t.id === id)
  while (task?.supersededBy) {
    if (visited.has(task.id)) return
    visited.add(task.id)
    const next = task.supersededBy
    task = run.tasks.find(t => t.id === next)
  }
  return task
}

export class Engine {
  readonly data: Data
  readonly directory: string
  readonly monitor: UsageMonitor
  readonly changed: () => void
  readonly running = new Map<string, Running>()
  private starting = false
  private verification?: { runId: string; controller: AbortController }
  get verifyingRunId() { return this.verification?.runId }
  onStream: () => void = () => {}
  constructor(data: Data, directory: string, monitor: UsageMonitor, changed: () => void) {
    this.data = data
    this.directory = directory
    this.monitor = monitor
    this.changed = changed
    for (const run of data.runs) {
      if (run.status !== 'running') continue
      run.status = 'paused'
      for (const agent of [...Object.values(run.agents), ...Object.values(run.activeTurns ?? {}).flatMap(turns => Object.values(turns))]) {
        if (['Working', 'Planning', 'Reviewing'].includes(agent.state)) {
          agent.state = 'Waiting'
          agent.endedAt = agent.lastAt
        }
      }
      run.activeTurns = undefined
      for (const task of run.tasks) if (task.state === 'running') task.state = 'pending'
      this.event(run, 'system', 'team', 'pause', 'La aplicación se reinició. Se conservaron las sesiones y ramas.')
    }
  }

  event(run: Run, from: Event['from'], to: Event['to'], type: string, text: string, task?: string, step?: Event['step']) {
    const event = { id: (run.events.at(-1)?.id ?? 0) + 1, at: Date.now(), from, to, type, text: redact(text).slice(0, 6000), task, step }
    run.events.push(event)
    this.changed()
    return event
  }

  saveLimits(key: string, values: Record<string, unknown>) {
    const profile = this.monitor.entries().find(p => limitsKey(this.monitor.current[p.id], p.provider, p.id) === key)
    if (!profile) throw new Error('La cuenta cambió. Vuelve a abrir los límites.')
    const result = { ...defaults }
    for (const field of Object.keys(defaults) as Exclude<keyof Limits, 'modelCaps' | 'teamCaps' | 'allowCreditRisk' | 'useRunBudget'>[]) {
      if (field === 'enabled') result[field] = values[field] !== false
      else if (field === 'parallel') result[field] = Math.floor(range(values[field], 1, 3, defaults[field]))
      else if (field === 'priority') result[field] = Math.floor(range(values[field], -10, 10, defaults[field]))
      else if (field === 'runTurns') result[field] = Math.floor(range(values[field], 1, 60, defaults[field]))
      else if (field === 'additionalSpend') result[field] = range(values[field], 0, 1000, 0)
      else result[field] = range(values[field], 0, 100, defaults[field])
    }
    result.useRunBudget = values.useRunBudget === true
    result.allowCreditRisk = profile.provider !== 'agy' && Boolean(this.monitor.current[profile.id]?.key) && values.allowCreditRisk === true
    const teamCaps = record(values.teamCaps)
    result.teamCaps = {}
    for (const kind of ['fiveHour', 'week'] as const) {
      const cap = teamCaps[kind]
      if (typeof cap === 'number' && Number.isFinite(cap)) result.teamCaps[kind] = range(cap, 0, 100, defaults[kind])
    }
    const modelCaps = record(values.modelCaps)
    const snapshot = this.monitor.current[profile.id]
    const models = new Set([...Object.keys(this.data.settings.accounts[key]?.modelCaps ?? {}),
      ...(snapshot?.windows.flatMap(window => window.model ? [window.model] : []) ?? [])])
    result.modelCaps = Object.fromEntries([...models].filter(model => typeof modelCaps[model] === 'number')
      .map(model => [model, range(modelCaps[model], 0, 100, result.model)]))
    this.data.settings.accounts[key] = result
    this.changed()
    void this.tick()
  }

  async start(input: RunInput) {
    if (this.starting || this.running.size) throw new Error('Ya hay una ejecución activa')
    const objective = privateText(input.objective, 12_000)
    const supervisor = providerOf(input.supervisor)
    if (!objective || !supervisor || !modes.includes(input.mode)) throw new Error('Indica un objetivo, modo y supervisor válidos')
    const verification = input.verificationCommand
    if (verification !== undefined && !verificationArgs(verification)) throw new Error('Comando de verificación inválido')
    const extra = input.extraRepos ?? []
    if (!input.repo || !Array.isArray(extra) || extra.length > 7 ||
      extra.some(path => typeof path !== 'string' || !path.trim() || path.length > 800)) throw new Error('Indica entre uno y ocho repositorios válidos')
    this.starting = true
    try {
      const [repo, ...additional] = await Promise.all([input.repo, ...extra].map(path => inspectRepo(path)))
      if (new Set([repo, ...additional].map(item => item.commonDir)).size !== additional.length + 1) {
        throw new Error('Cada repositorio Git se puede incluir una vez')
      }
      const id = randomUUID().slice(0, 12)
      const integration = join(this.directory, 'worktrees', id, 'integration')
      const maxMinutes = range(input.maxMinutes, 1, 180, 30)
      const now = Date.now()
      const run: Run = {
        id, repo: repo.repo, branch: repo.branch, base: repo.base, integration, objective, mode: input.mode, supervisor, status: 'running', createdAt: now,
        deadline: now + maxMinutes * 60_000, maxMinutes, maxTurns: Math.floor(range(input.maxTurns, 3, 60, 24)),
        maxParallel: Math.floor(range(input.maxParallel, 1, 3, 3)), autoResume: input.autoResume === true,
        turns: {}, iterations: 0, plan: '', criteria: [], decisions: [], events: [], tasks: [], evidence: [],
        verificationCommand: verification,
        extraRepositories: additional.map(({ repo, branch, base }, i) => ({
          repo, branch, base, key: 'repo-' + (i + 2), name: basename(repo),
          integration: join(this.directory, 'worktrees', id, 'integration-' + (i + 2))
        })),
        agents: { claude: initialAgent(), codex: initialAgent(), agy: initialAgent() },
        sessions: {}, logs: { claude: '', codex: '', agy: '' }
      }
      const repositories = runRepositories(run)
      for (const checkout of repositories) {
        await createWorktree({ id, repo: checkout.repo }, checkout.integration,
          checkout.key === 'main' ? 'integration' : 'integration-' + checkout.key, checkout.base)
      }
      this.data.runs.unshift(run)
      this.data.repositories = [...new Set([...repositories.map(checkout => checkout.repo), ...this.data.repositories])].slice(0, 15)
      this.data.allowScripts[id] = input.allowScripts === true
      this.event(run, 'user', 'team', 'objective', objective)
      for (const checkout of [repo, ...additional].filter(value => value.dirty)) {
        this.event(run, 'system', 'team', 'git', basename(checkout.repo) + ' parte de HEAD. Los cambios locales quedan en tu checkout.')
      }
      this.launch(run)
      return run
    } finally { this.starting = false }
  }

  launch(run: Run) {
    if (this.running.size || this.starting && run.status !== 'running') throw new Error('Ya hay una ejecución activa')
    const active: Running = { controller: new AbortController(), turns: [], cooldown: new Set() }
    this.running.set(run.id, active)
    run.status = 'running'
    run.wakeAt = undefined
    run.endedAt = undefined
    this.changed()
    void this.loop(run, active).catch(error => {
      if (run.status === 'running') {
        run.status = 'failed'
        this.event(run, 'system', 'team', 'error', error instanceof Error ? error.message : 'Error de ejecución')
      }
    }).finally(() => {
      active.controller.abort()
      this.running.delete(run.id)
      for (const task of run.tasks) if (task.state === 'running') task.state = 'pending'
      if (run.status !== 'paused') run.endedAt = Date.now()
      this.changed()
    })
  }

  control(run: Run, action: string, value?: string, extension?: unknown, extraTurns?: unknown) {
    if (action === 'message' || action === 'objective') {
      const text = privateText(value, 12_000)
      if (!text || !['running', 'paused', 'blocked', 'partial'].includes(run.status)) throw new Error('La ejecución ya terminó o el mensaje está vacío')
      if (action === 'objective') {
        run.objective = text
        run.criteria = []
        run.evidence = []
        run.verificationHead = undefined
      }
      this.event(run, 'user', 'team', action, text)
      return
    }
    if (action === 'resume') {
      const exhausted = turnBudgetExhausted(run)
      if (!['paused', 'blocked', 'partial'].includes(run.status) || this.running.size || this.starting) throw new Error('Espera al cierre del turno activo')
      if (extension !== undefined && (typeof extension !== 'number' || !Number.isInteger(extension) || extension < 1 || extension > 180)) throw new Error('Indica un plazo de 1 a 180 minutos')
      if (exhausted) {
        if (extraTurns === undefined) throw new Error(turnBudgetMessage)
        if (typeof extraTurns !== 'number' || !Number.isInteger(extraTurns) || extraTurns < 1 || extraTurns > 60) throw new Error('Indica entre 1 y 60 turnos adicionales')
        run.maxTurns += extraTurns
        this.event(run, 'user', 'team', 'resume', 'Reanudación con ' + extraTurns + ' turnos adicionales')
      }
      if (typeof extension === 'number') {
        run.maxMinutes = extension
        this.event(run, 'user', 'team', 'resume', 'Reanudación con ' + extension + ' min adicionales')
      }
      if (run.status === 'partial' && !exhausted && extension === undefined) {
        this.event(run, 'user', 'team', 'resume', 'Continuación de la ejecución parcial')
      }
      run.deadline = Date.now() + run.maxMinutes * 60_000
      this.launch(run)
      return
    }
    if (!['pause', 'cancel'].includes(action) || (!timedOut(run) && !['running', 'paused', 'blocked'].includes(run.status))) throw new Error('Acción no disponible')
    run.status = action === 'pause' ? 'paused' : 'cancelled'
    run.wakeAt = undefined
    if (action === 'cancel') run.endedAt = Date.now()
    this.running.get(run.id)?.controller.abort()
    this.event(run, 'user', 'team', action, action === 'pause' ? 'Pausa solicitada' : 'Cancelación solicitada')
  }

  async tick() {
    const now = Date.now()
    for (const [id, active] of this.running) {
      const run = this.data.runs.find(r => r.id === id)!
      if (now >= run.deadline && run.status === 'running') {
        run.status = 'paused'
        run.wakeAt = undefined
        active.controller.abort()
        this.event(run, 'system', 'team', 'timeout', 'Tiempo máximo de ejecución alcanzado')
        continue
      }
      const counts: Record<string, number> = {}
      for (const turn of active.turns) {
        if (turn.controller.signal.aborted) continue
        const snapshot = this.monitor.current[turn.profile]
        const limits = limitsFor(this.data.settings, snapshot, turn.provider)
        const account = turn.account ?? turn.profile
        counts[account] = (counts[account] ?? 0) + 1
        if (limits.allowCreditRisk && snapshot?.paidFallback === 'enabled') void this.monitor.read(turn.provider, turn.profile, true)
        const result = admission(turn.provider, snapshot, limits,
          run, this.monitor.history, { active: 0, totalActive: 0, model: turn.model, inFlight: true })
        if (result.ok && turn.account === snapshot?.key && counts[account] <= limits.parallel) continue
        turn.controller.abort()
        this.event(run, 'system', turn.provider, 'limit', !result.ok ? result.reason :
          turn.account !== snapshot?.key ? 'Cambió la cuenta activa' : 'Cambió el límite de simultaneidad')
      }
    }
    if (this.running.size || this.starting) return
    const run = this.data.runs.find(r => r.status === 'paused' && r.autoResume && r.wakeAt !== undefined && r.wakeAt <= now)
    if (run && run.iterations < run.maxTurns && this.eligible(run, { preferred: run.supervisor }, []).some(c => c.decision.ok)) {
      this.control(run, 'resume')
    }
  }

  private eligible(run: Run, task: Pick<Task, 'preferred' | 'model'>, active: string[], excluded: string[] = []) {
    return candidates(run, task, this.monitor.current, this.monitor.history, this.data.settings, active, excluded)
  }

  private pauseForQuota(run: Run, choices: ReturnType<Engine['eligible']>) {
    run.status = 'paused'
    const resets = choices.flatMap(c => !c.decision.ok && c.decision.reset ? [c.decision.reset] : [])
    run.wakeAt = resets.length ? Math.min(...resets) : undefined
    this.event(run, 'system', 'team', 'quota', choices.map(c => c.provider + ' · ' + (c.decision.ok ? 'Disponible' : c.decision.reason)).join('\n') || 'Los proveedores elegibles agotaron sus reintentos o su cuota')
  }

  private async loop(run: Run, active: Running) {
    const signal = active.controller.signal
    const activeState = () => run.status === 'running' && !signal.aborted
    // Recover finished worker commits that were persisted before integration.
    await this.integrateReady(run, active)
    if (await this.applyVerificationProposals(run, signal)) await this.verifyRevision(run, signal)
    let emptyPlans = 0
    while (activeState() && run.iterations < run.maxTurns) {
      await this.monitor.refresh()
      if (!activeState()) return
      if (run.tasks.some(t => t.state === 'done') && !run.verificationHead) await this.verifyRevision(run, signal)
      if (!activeState()) return
      const choices = this.eligible(run, { preferred: run.supervisor }, [], [...active.cooldown])
      const supervisor = choices.find(c => c.provider === run.supervisor && c.decision.ok) ?? choices.find(c => c.decision.ok)
      if (!supervisor) return this.pauseForQuota(run, choices)
      if (supervisor.provider !== run.supervisor) this.event(run, 'system', 'team', 'assignment', 'Supervisión reasignada a ' + supervisor.provider + ' por disponibilidad de cuenta')
      const command = await this.exchange(run, active, supervisor.provider, 'supervisor', run.integration, undefined, undefined, undefined, supervisor.profile)
      if (!activeState()) return
      if (!command) continue
      const finish = await this.handle(run, supervisor.provider, command, undefined, true)
      if (!activeState()) return
      if (await this.applyVerificationProposals(run, signal)) await this.verifyRevision(run, signal)
      if (!activeState()) return
      emptyPlans = run.tasks.length ? 0 : emptyPlans + 1
      if (finish) {
        const unfinished = run.tasks.filter(t => !t.recipient && (t.state === 'pending' || t.state === 'running'))
        const canAdvance = unfinished.some(t => t.state === 'running' || this.ready(run, t))
        if (!unfinished.length || finish.criteriaMet === false && !canAdvance) {
          const substantial = run.tasks.some(t => t.integrated)
          const modifiedRepos = new Set(run.tasks.filter(t => t.integrated).map(t => t.repository ?? 'main'))
          const verified = run.evidence.every(e => e.ok && !e.workingTreeModified) && [...modifiedRepos].every(repository =>
            run.evidence.some(e => (e.repository ?? 'main') === repository && e.name !== 'git diff --check' && e.ok))
          const reviews = run.tasks.filter(t => t.kind === 'review' && t.state === 'done')
          const independentlyReviewed = run.tasks.filter(t => t.integrated).every(work =>
            reviews.some(review => review.provider !== work.provider &&
              (review.dependencies.some(id => id === work.id || resolveTask(run, id)?.id === work.id) ||
                run.tasks.some(rejected => rejected.dependencies.includes(work.id) && rejected.supersededBy &&
                  review.dependencies.includes(resolveTask(run, rejected.id)?.id ?? '')))))
          const blocked = run.tasks.some(t => !t.supersededBy && (t.state === 'failed' || t.state === 'blocked'))
          const completed = finish.criteriaMet === true && run.criteria.length > 0 && verified && independentlyReviewed && !blocked && run.tasks.some(t => t.state === 'done')
          // Give the supervisor a full correction turn after any new verification evidence.
          if (run.evidence.length || !substantial) {
            run.summary = privateText(finish.summary)
            run.status = completed ? 'completed' : run.tasks.some(t => t.state === 'done') ? 'partial' : 'blocked'
            this.event(run, supervisor.provider, 'team', 'final', run.summary || run.status)
            return
          }
        }
      }
      const ran = await this.batch(run, active)
      if (!activeState()) return
      if (ran) continue
      if (run.iterations >= run.maxTurns) break
      if (emptyPlans >= 3) {
        run.status = 'blocked'
        this.event(run, 'system', 'team', 'limit', 'El supervisor no creó tareas tras tres turnos de planificación')
        return
      }
      if (run.tasks.some(t => t.state === 'pending' && !t.recipient)) {
        const ready = run.tasks.filter(t => t.state === 'pending' && this.ready(run, t))
        const rejected = ready.flatMap(t => this.eligible(run, t, [], this.exclusions(run, active, t)))
        if (ready.length && rejected.every(c => !c.decision.ok)) return this.pauseForQuota(run, rejected)
      }
    }
    if (activeState() && run.tasks.some(t => t.integrated) && !run.verificationHead) {
      await this.verifyRevision(run, signal)
    }
    if (activeState()) {
      run.status = run.tasks.some(t => t.state === 'done') ? 'partial' : 'blocked'
      this.event(run, 'system', 'team', 'limit', turnBudgetMessage)
    }
  }

  runVerification(run: Run, commands?: Record<string, unknown>) {
    if (this.starting || this.running.size || run.status === 'running') throw new Error('Pausa la ejecución antes de verificar')
    const repositories = runRepositories(run)
    const configured: Record<string, string[][]> = commands ? {} : { ...run.verificationCommands }
    for (const [key, value] of Object.entries(commands ?? {})) {
      if (!repositories.some(repo => repo.key === key) || !verificationCommands(value)) throw new Error('Comandos de verificación inválidos')
      configured[key] = value
    }
    const controller = new AbortController()
    this.starting = true
    this.verification = { runId: run.id, controller }
    run.verificationCommands = configured
    run.evidence = []
    run.verificationHead = undefined
    this.changed()
    return this.applyVerificationProposals(run, controller.signal).then(() => this.verifyRevision(run, controller.signal)).catch(error => {
      this.event(run, 'system', 'team', 'error', 'Verificación interrumpida · ' + privateText(error instanceof Error ? error.message : error))
      throw error
    }).finally(() => {
      this.verification = undefined
      this.starting = false
      this.changed()
    })
  }

  stopVerification() { this.verification?.controller.abort() }

  private async applyVerificationProposals(run: Run, signal: AbortSignal) {
    let added = false
    for (const repo of runRepositories(run)) {
      const proposals = run.verificationProposals?.[repo.key]
      if (!proposals) continue
      for (const command of proposals) {
        if (signal.aborted) return added
        if (verificationScript(command)) {
          const automatic = run.verificationScripts ??= {}
          const scripts = automatic[repo.key] ??= []
          if (scripts.some(script => JSON.stringify(script) === JSON.stringify(command))) continue
          if (scripts.length < 6) {
            scripts.push(command)
            run.verificationHead = undefined
            added = true
            this.event(run, 'system', 'team', 'plan', 'Verificación automática · ' + repo.name + ' · ' + command.join(' '))
            continue
          }
        }
        const result = await verificationDiagnostic(repo, command)
        if (signal.aborted) return added
        const text = result ? 'Diagnóstico ' + repo.name + ' · ' + command.slice(0, 2).join(' ') + '\n' + privateText(result.stdout + result.stderr, 5000)
          : 'El backend no pudo programar la verificación automática de ' + repo.name + ' · ' + privateText(command.join(' '), 240)
        if (!run.events.slice(-40).some(event => event.type === 'context' && event.text === text)) {
          this.event(run, 'system', 'supervisor', 'context', text)
        }
      }
      delete run.verificationProposals?.[repo.key]
      this.changed()
    }
    return added
  }

  private async verifyRevision(run: Run, signal: AbortSignal) {
    const repositories = runRepositories(run)
    const revisions = await Promise.all(repositories.map(repo => head(repo.integration)))
    const evidence = []
    for (const [index, repo] of repositories.entries()) {
      if (signal.aborted) return
      const commands = run.verificationCommands?.[repo.key] ??
        (repo.key === 'main' && run.verificationCommand ? [run.verificationCommand] : [])
      const modifiedBefore = await trackedChanges(repo.integration)
      const checks = await verify(repo, commands, run.verificationScripts?.[repo.key] ?? [], this.data.allowScripts[run.id] !== false, signal)
      if (signal.aborted) return
      const workingTreeModified = modifiedBefore || await trackedChanges(repo.integration)
      evidence.push(...checks.map(check => ({ ...check, repository: repo.key, revision: revisions[index], workingTreeModified })))
    }
    const current = await Promise.all(repositories.map(repo => head(repo.integration)))
    if (signal.aborted) return
    if (current.some((revision, index) => revision !== revisions[index])) throw new Error('Cambió un commit integrado durante la verificación')
    if (signal.aborted) return
    run.evidence = evidence
    run.verificationHead = revisions.join(',')
    for (const check of evidence) this.event(run, 'system', 'team', 'verification', (check.ok ? 'PASS ' : 'FAIL ') +
      (repositories.length > 1 ? this.repository(run, check.repository).name + ' · ' : '') + check.name +
      (check.workingTreeModified ? ' · Con cambios locales' : '') + '\n' + check.output)
  }

  private ready(run: Run, task: Task) {
    return task.dependencies.every(id => resolveTask(run, id)?.state === 'done')
  }

  private exclusions(run: Run, active: Running, task: Task) {
    const excluded = [...active.cooldown]
    if (task.recipient) excluded.push(...providers.filter(p => p !== task.recipient))
    if (task.kind === 'review') for (const id of task.dependencies) {
      const provider = resolveTask(run, id)?.provider
      if (provider) excluded.push(provider)
    }
    return excluded
  }

  private async batch(run: Run, active: Running) {
    await this.monitor.refresh()
    if (active.controller.signal.aborted) return false
    const ready = run.tasks.filter(t => t.state === 'pending' && this.ready(run, t))
    const scheduled: { task: Task; provider: Provider; profile: string; model?: string }[] = []
    for (const task of ready) {
      if (scheduled.length >= run.maxParallel || run.iterations + scheduled.length >= run.maxTurns) break
      const chosen = this.eligible(run, task, scheduled.map(s => s.profile), this.exclusions(run, active, task)).find(c => c.decision.ok)
      if (!chosen) continue
      if (task.provider && task.provider !== chosen.provider || task.preferred && task.preferred !== chosen.provider) {
        this.event(run, 'system', 'team', 'assignment', task.id + ' → ' + chosen.provider + ' según cuota y capacidad', task.id)
      }
      scheduled.push({ task, provider: chosen.provider, profile: chosen.profile, model: task.preferred === chosen.provider ? task.model : undefined })
    }
    if (!scheduled.length) return false
    await Promise.all(scheduled.map(async ({ task, provider, profile, model }) => {
      try {
        if (active.controller.signal.aborted) return
        const path = task.worktree ?? join(this.directory, 'worktrees', run.id, task.id)
        if (!task.worktree) {
          const checkout = this.repository(run, task.repository)
          await createWorktree({ id: run.id, repo: checkout.repo }, path, task.id, await head(checkout.integration))
          task.worktree = path
        }
        if (active.controller.signal.aborted) return
        const previous = task.provider
        task.provider = provider
        task.state = 'running'
        task.attempts++
        this.event(run, 'system', provider, 'assignment', task.title, task.id)
        const result = await this.exchange(run, active, provider, task.id, path, task, model, previous, profile)
        if (active.controller.signal.aborted) { task.state = 'pending'; return }
        if (result) await this.handle(run, provider, result, task, false)
        if (task.state === 'running') task.state = task.attempts < 3 ? 'pending' : 'failed'
        await checkpoint(task)
      } catch (error) {
        task.state = 'blocked'
        await checkpoint(task).catch(() => {})
        this.event(run, 'system', 'team', 'error', error instanceof Error ? error.message : 'Error en tarea', task.id)
      } finally {
        this.changed()
        void this.monitor.refresh().then(() => this.tick())
      }
    }))
    await this.integrateReady(run, active)
    await this.monitor.refresh()
    return true
  }

  private async integrateReady(run: Run, active: Running) {
    for (const task of run.tasks) {
      if (active.controller.signal.aborted) break
      if (task.state !== 'done' || !task.commit || task.integrated) continue
      const checkout = this.repository(run, task.repository)
      if (await integrate(checkout, task)) {
        run.evidence = []
        run.verificationHead = undefined
        this.event(run, 'system', 'team', 'commit', checkout.name + ' · Integrado ' + task.commit.slice(0, 12), task.id)
        if (!run.tasks.some(t => t.kind === 'review' && t.dependencies.includes(task.id))) {
          this.add(run, task.provider!, { title: 'Revisar ' + task.title, description: 'Inspecciona el cambio, sus criterios y posibles regresiones. Envía tu evaluación al autor.',
            repository: checkout.key, kind: 'review', dependencies: [task.id], criteria: task.criteria }, undefined)
        }
      } else {
        task.state = 'blocked'
        this.event(run, 'system', 'team', 'conflict', 'Conflicto de integración. Se conserva el commit ' + task.commit + ' en ' + task.worktree, task.id)
      }
    }
  }

  private async exchange(run: Run, active: Running, provider: Provider, key: string, cwd: string, task?: Task, model?: string, previous?: Provider, profile: string = provider) {
    const controller = new AbortController()
    const signal = AbortSignal.any([active.controller.signal, controller.signal])
    if (signal.aborted) return
    let snapshot = this.monitor.current[profile]
    if (snapshot?.paidFallback === 'enabled' && limitsFor(this.data.settings, snapshot, provider).allowCreditRisk) {
      snapshot = await this.monitor.read(provider, profile, true)
    }
    if (signal.aborted) return
    const budget = admission(provider, snapshot, limitsFor(this.data.settings, snapshot, provider),
      run, this.monitor.history, { active: active.turns.filter(turn => turn.profile === profile || snapshot?.key && turn.account === snapshot.key).length, totalActive: active.turns.length, model })
    if (!budget.ok) {
      this.event(run, 'system', provider, 'quota', budget.reason, task?.id)
      return
    }
    const turn = { provider, profile, model, controller, account: snapshot?.key }
    active.turns.push(turn)
    run.iterations++
    const profileTurns = run.profileTurns ??= { ...run.turns }
    profileTurns[profile] = (profileTurns[profile] ?? 0) + 1
    run.turns[provider] = (run.turns[provider] ?? 0) + 1
    const sessionKey = profile + ':' + (snapshot?.key ?? '') + ':' + key
    const session = run.sessions[sessionKey] ??= { cursor: 0 }
    const inbox = run.events.filter(e => e.type !== 'activity' && e.id > session.cursor && (e.to === provider || e.to === 'team' || !task && e.to === 'supervisor') &&
      (e.type !== 'assignment' || e.task === task?.id)).slice(-40)
    const last = run.events.at(-1)?.id ?? 0
    const state: AgentState = run.agents[provider] = { task: task?.id, profile, model, session: session.id, activity: 'Iniciando la CLI',
      startedAt: Date.now(), lastAt: Date.now(), state: !task ? 'Planning' : task.kind === 'review' ? 'Reviewing' : 'Working' }
    const providerTurns = ((run.activeTurns ??= {})[provider] ??= {})
    providerTurns[key] = state
    if (budget.warning) this.event(run, 'system', 'team', 'quota', 'Umbral de advertencia alcanzado en ' + provider, task?.id)
    const dependencyIds = task && new Set(task.dependencies.map(id => resolveTask(run, id)?.id))
    const context = {
      objective: run.objective, mode: run.mode, plan: run.plan, criteria: run.criteria, decisions: run.decisions.slice(-12),
      agents: Object.fromEntries(providers.map(p => {
        const accounts = this.eligible(run, { preferred: p }, [], [...active.cooldown]).filter(choice => choice.provider === p)
        const available = accounts.find(choice => choice.decision.ok) ?? accounts[0]
        return [p, { status: run.agents[p].state, eligible: available?.decision.ok ?? false,
          reason: available?.decision.ok === false ? available.decision.reason : undefined,
          quota: available && this.monitor.current[available.profile]?.windows.map(w => ({ id: w.id, used: w.used })) }]
      })),
      role: task?.kind ?? 'supervisor', task,
      repository: this.repository(run, task?.repository).key,
      repositories: runRepositories(run).map(({ key, name, repo, branch, integration }) =>
        ({ key, name, selectedPath: repo, branch, checkout: key === (task?.repository ?? 'main') ? cwd : integration })),
      instructions: (!task ? this.modeInstruction(run.mode) : 'Atiende los mensajes y devuelve un resultado estructurado para ' + task.id) +
        (run.extraRepositories?.length ? ' Usa checkout para inspeccionar cada repositorio. Las rutas de edición son relativas al checkout de la tarea. Los repositorios adicionales tienen su propio checkout.' : ''),
      tasks: run.tasks.map(({ diff: _diff, worktree: _path, result, ...t }) => ({ ...t, result: result?.slice(0, 1000) })),
      dependencyDiffs: run.tasks.filter(t => dependencyIds ? dependencyIds.has(t.id) : t.state === 'blocked')
        .map(t => ({ id: t.id, repository: t.repository ?? 'main', diff: t.diff?.slice(0, 12_000) })),
      verification: run.evidence, inbox,
      verificationSetup: task ? undefined : {
        configuredRepositories: Object.keys(run.verificationCommands ?? {}),
        automaticScripts: run.verificationScripts,
        legacyMainCommand: Boolean(run.verificationCommand?.length),
        allowPackageScripts: this.data.allowScripts[run.id] === true
      },
      handoff: previous && previous !== provider ? 'La tarea viene de ' + previous + '. Conserva y revisa el contenido del worktree.' : undefined
    }
    this.event(run, provider, provider, 'activity', 'Turno iniciado', task?.id)
    const recordedSteps = new Map<string, Event>()
    let recordedCount = 0
    try {
      const readDirectories = runRepositories(run).filter(repo => repo.key !== (task?.repository ?? 'main')).map(repo => repo.integration)
      const result = await adapters[provider].run({ provider, cwd, readDirectories, env: this.monitor.environment(profile), session: session.id, model, signal,
        prompt: protocol + '\n\n' + JSON.stringify(context),
        update: ({ session: sessionId, model: modelName, log, activity, activityKey, step }) => {
          if (sessionId) { session.id = sessionId; state.session = sessionId }
          if (modelName) state.model = modelName
          const existing = activityKey ? recordedSteps.get(activityKey) : undefined
          const isNewStep = activity && !existing && (activityKey || activity !== state.activity)
          if (activity) state.activity = existing?.text ?? activity
          if (log) run.logs[provider] = (run.logs[provider] + '\n' + (task?.id ?? 'supervisor') + ' ' + log).slice(-48_000)
          state.lastAt = Date.now()
          if (existing?.step && step) {
            const detail = step.detail ?? existing.step.detail
            const status = step.state === 'running' && existing.step.state !== 'running' ? existing.step.state : step.state
            if (detail !== existing.step.detail || status !== existing.step.state) {
              existing.step = { ...existing.step, detail, state: status }
              this.changed()
            }
          } else if (isNewStep && activity && recordedCount < 100) {
            recordedCount++
            const event = this.event(run, provider, provider, 'activity', activity, task?.id, step)
            if (activityKey) recordedSteps.set(activityKey, event)
          } else if (sessionId) this.changed()
          else this.onStream()
        }
      })
      if (signal.aborted) {
        state.state = 'Waiting'
        this.event(run, provider, provider, 'activity', 'Turno interrumpido', task?.id)
        return
      }
      if (!result.ok) {
        state.state = result.quota ? 'Blocked' : 'Failed'
        if (result.quota || !task) active.cooldown.add(profile)
        this.event(run, provider, 'team', result.quota ? 'quota' : 'error',
          result.quota ? 'La CLI informó un límite de uso. Se mantiene el contexto para reasignar.' : 'El turno de CLI falló. Consulta los logs.', task?.id)
        return
      }
      const received = actions(result.response)
      if (!received.length) {
        state.state = 'Failed'
        this.event(run, provider, 'team', 'error', 'La CLI no devolvió acciones JSON válidas', task?.id)
        return
      }
      session.cursor = last
      if (inbox.some(e => e.type === 'message' && providers.some(p => p === e.from) && e.from !== provider)) {
        this.event(run, 'system', provider, 'delivery', 'Mensajes entregados a la sesión ' + (session.id ?? provider), task?.id)
      }
      state.state = 'Completed'
      this.event(run, provider, provider, 'activity', 'Turno finalizado', task?.id)
      return received
    } finally {
      state.endedAt = Date.now()
      for (const event of recordedSteps.values()) {
        if (event.step?.state === 'running') event.step.state = 'unconfirmed'
      }
      delete providerTurns[key]
      run.agents[provider] = Object.values(providerTurns).at(-1) ?? state
      active.turns.splice(active.turns.indexOf(turn), 1)
      this.changed()
    }
  }

  private add(run: Run, provider: Provider, value: Record<string, unknown>, source?: Task) {
    if (run.tasks.filter(t => t.state === 'pending' || t.state === 'running').length >= 30) {
      this.event(run, 'system', provider, 'error', 'Tarea rechazada: hay 30 tareas pendientes o en ejecución. Vuelve a intentarlo cuando se libere espacio.')
      return
    }
    const task = newTask(value, run.tasks, provider, 't' + (run.tasks.length + 1))
    if (!task || task.dependencies.includes(source?.id ?? '')) return
    const key = value.repository ?? source?.repository ?? 'main'
    if (!runRepositories(run).some(repo => repo.key === key)) {
      this.event(run, 'system', provider, 'error', 'Tarea rechazada: usa una clave de repositorio de repositories.')
      return
    }
    task.repository = key as string
    if (run.tasks.some(t => (t.repository ?? 'main') === key && t.title === task.title && ['pending', 'running'].includes(t.state))) return
    run.tasks.push(task)
    this.event(run, provider, task.preferred ?? 'team', 'task', task.id + ' · ' + task.title, task.id)
    return task
  }

  private async handle(run: Run, provider: Provider, received: Record<string, unknown>[], task?: Task, supervisor = false) {
    let finish: Record<string, unknown> | undefined
    for (const action of received) {
      if (run.status !== 'running') return
      const text = privateText(action.text)
      const type = action.type
      if (type === 'send_message' || type === 'broadcast') {
        const to = type === 'broadcast' ? 'team' : providerOf(action.to) ?? (action.to === 'supervisor' ? 'supervisor' : undefined)
        if (!text || !to || to === provider || run.events.slice(-30).some(e => e.from === provider && e.to === to && e.text === text)) continue
        this.event(run, provider, to, 'message', text, task?.id)
        if (to !== 'supervisor' && to !== 'team' && !run.tasks.some(t => t.preferred === to && t.state === 'pending')) {
          const delivery = this.add(run, provider, { title: 'Responder a ' + provider, description: 'Lee el mensaje de ' + provider + ' y responde mediante send_message.', kind: 'research', provider: to }, task)
          if (delivery) delivery.recipient = to
        }
      }
      if (type === 'create_task') this.add(run, provider, action, task)
      if (type === 'delegate_task') {
        const target = run.tasks.find(t => t.id === action.id && t.state === 'pending')
        const to = providerOf(action.provider)
        if (target && to) {
          target.preferred = to
          this.event(run, provider, to, 'assignment', 'Delegación de ' + target.title, target.id)
        }
      }
      if (type === 'request_review') {
        const target = run.tasks.find(t => t.id === action.id)
        if (target && target.kind === 'work') this.add(run, provider, {
          title: 'Revisar ' + target.title, description: 'Revisa el cambio y comunica hallazgos al autor.',
          repository: target.repository ?? 'main', kind: 'review', provider: providerOf(action.provider), dependencies: [target.id], criteria: target.criteria
        })
      }
      if (type === 'reopen_task' && supervisor) {
        const target = run.tasks.find(t => t.id === action.id && !t.supersededBy && ['failed', 'blocked'].includes(t.state))
        if (target) {
          const description = privateText(action.description) || target.description
          const correction = this.add(run, provider, {
            title: privateText(action.title, 120) || 'Corregir ' + target.title,
            description: description + '\nCorrige ' + target.id + '. Resultado anterior: ' + (target.result ?? 'sin resultado') +
              (target.diff ? '\nDiff conservado:\n' + target.diff.slice(0, 2500) : ''),
            repository: target.repository ?? 'main', dependencies: target.dependencies, kind: 'work', criteria: target.criteria, provider: action.provider
          })
          if (correction) target.supersededBy = correction.id
        }
      }
      if (type === 'get_task_status' || type === 'read_inbox' || type === 'list_agents') {
        const target = run.tasks.find(t => t.id === action.id)
        if (type === 'get_task_status' && target) this.event(run, 'system', provider, 'context', target.id + ' · ' + target.state + ' · ' + (target.result ?? target.title))
        if (type === 'read_inbox') this.event(run, 'system', provider, 'context', 'Los mensajes nuevos se entregan en el siguiente turno.')
        if (type === 'list_agents') this.event(run, 'system', provider, 'context', providers.map(p => p + ' · ' + run.agents[p].state).join('\n'))
      }
      if (type === 'report_blocker' && text) {
        if (task) { task.state = 'blocked'; task.result = text }
        this.event(run, provider, 'team', 'blocker', text, task?.id)
      }
      if (type === 'propose_verification' && supervisor && verificationCommands(action.commands)) {
        const repo = runRepositories(run).find(repo => repo.key === action.repository)
        if (!repo) continue
        const current = run.verificationProposals?.[repo.key] ?? run.verificationCommands?.[repo.key] ??
          (repo.key === 'main' && run.verificationCommand ? [run.verificationCommand] : undefined)
        if (JSON.stringify(current) === JSON.stringify(action.commands)) continue
        const proposals = run.verificationProposals ??= {}
        proposals[repo.key] = action.commands
        this.changed()
      }
      if (type === 'update_plan') {
        const plan = privateText(action.plan)
        const decision = privateText(action.decision)
        if (supervisor) {
          if (plan) run.plan = plan
          const criteria = strings(action.criteria, 20, 240).map(redact)
          if (criteria.length) run.criteria = criteria
          if (decision) run.decisions.push(decision)
        }
        if (plan || decision) this.event(run, provider, 'team', supervisor ? 'plan' : 'proposal', [plan, decision].filter(Boolean).join('\n'))
      }
      if (type === 'submit_result' && task?.state === 'running') {
        const result = privateText(action.summary)
        if (!result) continue
        if (task.kind === 'work' && task.worktree && action.edits !== undefined) {
          const proposed = edits(action.edits)
          const checkout = this.repository(run, task.repository)
          const nested = runRepositories(run).map(repo => relative(checkout.repo, repo.repo).replaceAll('\\', '/').toLowerCase())
            .filter(path => path && path !== '..' && !path.startsWith('../') && !isAbsolute(path))
          if (proposed.some(edit => nested.some(path => edit.path.toLowerCase() === path || edit.path.toLowerCase().startsWith(path + '/')))) {
            throw new Error('La edición apunta a otro repositorio de la ejecución. Asígnala a una tarea de ese repositorio.')
          }
          await applyEdits(task.worktree, proposed)
        }
        task.result = result
        task.state = ['review', 'verify'].includes(task.kind) && action.passed !== true ? 'failed' : 'done'
        this.event(run, provider, 'team', task.kind === 'review' ? 'review' : 'result', result, task.id)
      }
      if (type === 'finish' && supervisor) finish = action
    }
    return finish
  }

  private modeInstruction(mode: Mode) {
    return {
      Automatic: 'Decide roles dinámicos. Distribuye trabajo independiente entre proveedores distintos cuando haya capacidad.',
      Collaborative: 'Crea tareas independientes para distintos proveedores y define las dependencias de la integración.',
      Review: 'Selecciona un implementador y asigna revisiones independientes a los otros proveedores elegibles.',
      Debate: 'Primero asigna investigaciones independientes a los proveedores elegibles. Haz que intercambien propuestas; después decide en update_plan.'
    }[mode] + ' Usa la disponibilidad indicada por el scheduler. Evita crear trabajo duplicado si ya existe una tarea pendiente. Define criterios verificables. El backend ejecuta las verificaciones autorizadas y te comunica los resultados. Si los tests o las revisiones fallan, crea una tarea de corrección y revisa su nuevo commit. Cierra con finish cuando haya evidencia.'
  }

  private repository(run: Run, key = 'main') {
    const checkout = runRepositories(run).find(repo => repo.key === key)
    if (!checkout) throw new Error('Repositorio no incluido en la ejecución')
    return checkout
  }

  changes(run: Run, repository = 'main') { return diff(this.repository(run, repository)) }
}
