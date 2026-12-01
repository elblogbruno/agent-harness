import { defaults, providers, quotaCap, staleAfter } from '../src/types.ts'
import type { Limits, Provider, Quota, Run, Task, Usage } from '../src/types.ts'

export interface Settings { accounts: Record<string, Limits> }
export const limitsKey = (usage: Usage | undefined, provider: Provider, profile: string = usage?.profile ?? provider) =>
  profile !== provider ? profile + ':' + (usage?.key ?? 'pending') : usage?.key ?? provider
export const limitsFor = (settings: Settings, usage: Usage | undefined, provider: Provider, profile: string = usage?.profile ?? provider) =>
  settings.accounts[limitsKey(usage, provider, profile)] ??
  (profile === provider ? settings.accounts[provider] : undefined) ?? defaults

export function usageState(snapshot: Usage | undefined, now = Date.now()) {
  if (!snapshot?.observedAt || !snapshot.windows.length) return 'Unavailable'
  if (snapshot.issue || now - snapshot.observedAt > staleAfter || snapshot.windows.some(w => w.resetsAt !== null && w.resetsAt <= now)) return 'Stale'
  return 'Live'
}

export function observedRate(history: Usage[], snapshot: Usage, window: Quota) {
  if (!snapshot.observedAt || !window.resetsAt) return null
  const samples = history.filter(previous => previous.key === snapshot.key && previous.observedAt &&
    previous.observedAt < snapshot.observedAt! && snapshot.observedAt! - previous.observedAt <= 5 * 60 * 60_000)
  for (const previous of samples) {
    const before = previous.windows.find(w => w.id === window.id && w.resetsAt === window.resetsAt)
    if (before && before.used <= window.used) return (window.used - before.used) * 60 * 60_000 / (snapshot.observedAt - previous.observedAt!)
  }
  return null
}

type BudgetRun = Pick<Run, 'turns' | 'profileTurns' | 'maxParallel' | 'maxTurns' | 'iterations'>
export function admission(provider: Provider, usage: Usage | undefined, limits: Limits, run: BudgetRun,
  history: Usage[], options: { active: number; totalActive: number; model?: string; now?: number; inFlight?: boolean }) {
  const { active, totalActive, model, now = Date.now(), inFlight } = options
  const reject = (reason: string, reset?: number) => ({ ok: false as const, reason, reset })
  if (!limits.enabled) return reject('Cuenta desactivada')
  if (!usage?.installed || usage.auth !== 'authenticated') return reject('CLI o sesión no disponible')
  if (usage.includedAvailable === false) return reject('Codex informa que la cuota incluida no está disponible')
  if (usage.creditHold) return reject('Se observó uso de créditos. Revisa la cuenta para quitar el bloqueo.')
  if (usage.paidFallback !== 'disabled' && (usage.paidFallback !== 'enabled' || !limits.allowCreditRisk || provider === 'agy')) {
    return reject('Consumo adicional posible o sin confirmar')
  }
  if (usageState(usage, now) !== 'Live') return reject('Cuota ' + usageState(usage, now))
  const profileTurns = usage.profile && usage.profile !== provider ? run.profileTurns?.[usage.profile] : run.profileTurns?.[provider] ?? run.turns[provider]
  if (!inFlight && (run.iterations >= run.maxTurns || (!limits.useRunBudget && (profileTurns ?? 0) >= limits.runTurns))) {
    return reject('Presupuesto de turnos alcanzado')
  }
  if (!inFlight && (active >= limits.parallel || totalActive >= run.maxParallel)) return reject('Capacidad simultánea ocupada')

  const applies = (window: Quota) => {
    if (!window.model || !model) return true
    const name = model.toLowerCase()
    const scope = window.model.toLowerCase()
    if (provider === 'agy' && scope === 'gemini models') return name.startsWith('gemini')
    if (provider === 'agy' && scope === 'claude and gpt models') return /^(claude|gpt)/.test(name)
    return name.includes(scope)
  }
  const relevant = usage.windows.filter(applies)
  if (!relevant.length) return reject('El modelo carece de cuota confirmada')
  const blocked = relevant.filter(w => w.used >= quotaCap(limits, w))
  if (blocked.length) {
    const reset = blocked.every(w => w.resetsAt) ? Math.max(...blocked.map(w => w.resetsAt!)) : undefined
    return reject('Límite alcanzado en ' + blocked.map(w => w.id).join(', '), reset)
  }
  const headroom = Math.min(...relevant.map(w => {
    const rate = observedRate(history, usage, w)
    // Synthetic reservation for scheduling only. External traffic prevents per-turn attribution.
    const estimate = inFlight ? 0 : Math.max(0.25, (rate ?? 0) / 60) * (active + 1)
    return quotaCap(limits, w) - w.used - estimate
  }))
  if (headroom <= 0) return reject('Margen insuficiente para el siguiente turno',
    relevant.every(w => w.resetsAt) ? Math.max(...relevant.map(w => w.resetsAt!)) : undefined)
  return { ok: true as const, headroom, warning: relevant.some(w => w.used >= limits.warn),
    reset: Math.min(...relevant.map(w => w.resetsAt ?? Infinity)) }
}

export function candidates(run: BudgetRun, task: Pick<Task, 'preferred' | 'model'>, usage: Partial<Record<string, Usage>>,
  history: Usage[], settings: Settings, active: string[], excluded: string[] = [], now = Date.now()) {
  const profiles = [...new Set([...providers, ...Object.keys(usage)])]
  return profiles.flatMap(profile => {
    const snapshot = usage[profile]
    const provider = snapshot?.provider ?? providers.find(id => id === profile)
    if (!provider || excluded.includes(provider) || excluded.includes(profile)) return []
    const limit = limitsFor(settings, snapshot, provider, profile)
    const concurrent = active.filter(key => key === profile || snapshot?.key && usage[key]?.key === snapshot.key).length
    const decision = admission(provider, snapshot, limit, run, history, {
      active: concurrent, totalActive: active.length,
      model: task.preferred === provider ? task.model : undefined, now
    })
    return [{ provider, profile, decision, score: decision.ok
      ? limit.priority * 10 + decision.headroom + (provider === task.preferred ? 12 : 0) -
        concurrent * 10 + (decision.reset - now < 3600_000 ? 2 : 0)
      : -Infinity }]
  }).sort((a, b) => b.score - a.score || profiles.indexOf(a.profile) - profiles.indexOf(b.profile))
}
