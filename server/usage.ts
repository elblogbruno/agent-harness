import { homedir } from 'node:os'
import { join } from 'node:path'
import { access, readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline'
import { capture, cli, safeEnv, start, terminate } from './process.ts'
import { providers } from '../src/types.ts'
import type { Profile, Provider, Quota, Usage } from '../src/types.ts'
import { profileEnvironment } from './profiles.ts'

// Vendor payloads are untrusted. Each value used for scheduling is normalized below.
type Payload = Record<string, any>
const home = homedir()
const minute = 60_000
const label = (value: unknown) => typeof value === 'string' ? value.slice(0, 140) : undefined
const email = (value: unknown) => typeof value === 'string' &&
  /^[^\s@]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(value) ? value.slice(0, 200) : undefined
const planName = (value: unknown) => typeof value === 'string' && /^[\w .()+-]{1,100}$/.test(value) ? value : undefined
const id = (provider: Provider, value: string) => provider + ':' + createHash('sha256').update(value).digest('hex').slice(0, 20)
const seconds = (value: unknown) => typeof value === 'number' && value > 0 && Number.isFinite(value) ? value * 1000 : null
const date = (value: unknown) => typeof value === 'string' ? Date.parse(value) || null : null
const percent = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value <= 100
const object = (value: unknown): Payload => value && typeof value === 'object' ? value as Payload : {}
const jsonFile = async (file: string): Promise<Payload> => {
  try { return object(JSON.parse(await readFile(file, 'utf8'))) } catch { return {} }
}
const parsed = (value: string): Payload => {
  try { return object(JSON.parse(value)) } catch { return {} }
}

export function codexWindows(data: Payload): Quota[] {
  const limits = { ...object(data.rateLimitsByLimitId) }
  if (data.rateLimits && !limits.codex) limits.codex = data.rateLimits
  return Object.entries(limits).flatMap(([bucket, limit]) =>
    ['primary', 'secondary'].flatMap(slot => {
      const w = object(limit?.[slot])
      if (!percent(w.usedPercent)) return []
      const kind = bucket !== 'codex' ? 'model' : ({ 300: 'fiveHour', 1440: 'day', 10080: 'week' } as const)[w.windowDurationMins as 300 | 1440 | 10080] ?? 'other'
      return [{ id: bucket + ':' + slot, kind, used: w.usedPercent, resetsAt: seconds(w.resetsAt), model: kind === 'model' ? bucket : undefined }]
    }))
}

export function claudeWindows(data: Payload): Quota[] {
  const candidates: Record<string, Quota['kind']> = {
    five_hour: 'fiveHour', seven_day: 'week', seven_day_oauth_apps: 'week',
    seven_day_opus: 'model', seven_day_sonnet: 'model', one_day: 'day'
  }
  return Object.entries(candidates).flatMap(([name, kind]) => {
    if (name === 'seven_day_oauth_apps' && percent(data.seven_day?.utilization)) return []
    const w = object(data[name])
    return percent(w.utilization) ? [{
      id: name, kind, used: w.utilization, resetsAt: date(w.resets_at),
      model: kind === 'model' ? name.slice('seven_day_'.length) : undefined
    }] : []
  })
}

export function agyWindows(data: Payload): Quota[] {
  return (Array.isArray(data.groups) ? data.groups : []).flatMap(group => {
    const model = planName(group?.name)
    if (!model || !Array.isArray(group.buckets)) return []
    return group.buckets.flatMap((w: Payload) => {
      const bucket = planName(w?.id) ?? planName(w?.name)
      const fraction = w?.remaining_fraction
      const window = (label(w?.name) ?? '') + ' ' + (label(w?.window) ?? '')
      const kind = /week|seven.day/i.test(window) ? 'week' : /five.hour|5.hour/i.test(window) ? 'fiveHour' : /daily|day.limit/i.test(window) ? 'day' : 'model'
      if (!bucket || typeof fraction !== 'number' || !percent(fraction * 100)) return []
      return [{ id: model + ':' + bucket, kind, model, used: (1 - fraction) * 100, resetsAt: date(w.reset_time) }]
    })
  })
}

class UsageError extends Error {
  readonly delay: number
  constructor(message: string, delay = minute) { super(message); this.delay = delay }
}

async function request(url: string, token: string, headers: Record<string, string> = {}, body?: object): Promise<Payload> {
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { Authorization: 'Bearer ' + token, ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined
  })
  if (!response.ok) {
    const retry = response.headers.get('retry-after')
    const delay = retry ? (Number(retry) * 1000 || Date.parse(retry) - Date.now()) : 5 * minute
    throw new UsageError('La fuente devolvió HTTP ' + response.status, response.status === 429 ? Math.max(minute, delay || 0) : minute)
  }
  return object(await response.json())
}

export async function codexAccount(cwd: string, withUsage = true, env?: NodeJS.ProcessEnv): Promise<{ account: Payload; usage: Payload; quotaError: boolean }> {
  const executable = cli('codex')
  if (!executable) throw new Error('CLI unavailable')
  return new Promise((resolve, reject) => {
    const child = start(executable, ['app-server', '-c', 'model_provider="openai"',
      ...(env?.CODEX_HOME ? ['-c', 'cli_auth_credentials_store="file"'] : [])], cwd, env)
    const stdin = child.stdin
    const send = (data: object) => stdin.write(JSON.stringify(data) + '\n')
    let account: Payload | undefined
    let done = false
    const timer = setTimeout(() => finish(), 12_000)
    function finish(usage: Payload = {}, quotaError = withUsage) {
      if (done) return
      done = true
      clearTimeout(timer)
      terminate(child)
      if (account) resolve({ account, usage, quotaError })
      else reject(new Error('app-server no devolvió la cuenta'))
    }
    child.stderr.resume()
    child.on('error', () => finish())
    child.on('close', () => finish())
    stdin.on('error', () => finish())
    createInterface({ input: child.stdout }).on('line', line => {
      const event = parsed(line)
      if (event.id === 1) {
        if (event.error) return finish()
        send({ method: 'initialized' })
        send({ id: 2, method: 'account/read', params: { refreshToken: false } })
      }
      if (event.id === 2) {
        if (event.error) return finish()
        account = object(event.result?.account)
        if (!withUsage || account.type !== 'chatgpt') return finish({}, false)
        send({ id: 3, method: 'account/rateLimits/read' })
      }
      if (event.id === 3) finish(object(event.result), Boolean(event.error))
    })
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'agent_harness', title: 'Agent Harness', version: '0.1.0' } } })
  })
}

export class UsageMonitor {
  readonly current: Partial<Record<string, Usage>> = {}
  readonly history: Usage[]
  readonly inflight = new Map<string, Promise<Usage>>()
  readonly next: Partial<Record<string, number>> = {}
  readonly versions: Partial<Record<Provider, string>> = {}
  readonly cwd: string
  readonly changed: () => void

  readonly profiles: Profile[]
  readonly directory: string
  readonly creditHolds: Record<string, boolean>
  constructor(cwd: string, history: Usage[], changed: () => void, profiles: Profile[] = [], directory = cwd, creditHolds: Record<string, boolean> = {}) {
    this.cwd = cwd
    this.history = history
    this.changed = changed
    this.profiles = profiles
    this.directory = directory
    this.creditHolds = creditHolds
    for (const { id } of this.entries()) {
      const latest = history.findLast(item => (item.profile ?? item.provider) === id)
      if (latest) this.current[id] = { ...latest, issue: 'Actualizando fuente de cuota' }
    }
  }

  entries(): Profile[] {
    return [...providers.map(provider => ({ id: provider, provider, name: 'Sesión habitual' })), ...this.profiles]
  }
  environment(key: string) {
    const profile = this.profiles.find(item => item.id === key)
    return profile ? profileEnvironment(this.directory, profile) : undefined
  }

  clearCreditHold(profile: string) {
    const snapshot = this.current[profile]
    if (!snapshot?.key || snapshot.issue || !snapshot.observedAt || snapshot.includedAvailable === false) {
      throw new Error('Comprueba que la cuota incluida está disponible antes de quitar el bloqueo')
    }
    delete this.creditHolds[snapshot.key]
    for (const other of Object.values(this.current)) if (other?.key === snapshot.key) other.creditHold = false
    this.changed()
  }

  async refresh() { return Promise.all(this.entries().map(profile => this.read(profile.provider, profile.id))) }

  read(provider: Provider, key: string = provider, recent = false, afterLogin = false): Promise<Usage> {
    const pending = this.inflight.get(key)
    if (pending) return pending
    const previous = this.current[key]
    if (previous && Date.now() < (this.next[key] ?? 0) &&
      !(afterLogin && previous.auth !== 'authenticated' && previous.issue?.startsWith('Inicia sesión')) &&
      (!recent || previous.issue || Date.now() - previous.checkedAt < 15_000)) return Promise.resolve(previous)
    const lookup = this.query(provider, key).finally(() => this.inflight.delete(key))
    this.inflight.set(key, lookup)
    return lookup
  }

  private async query(provider: Provider, key: string) {
    const previous = this.current[key]
    const env = this.environment(key)
    const usage: Usage = {
      provider, profile: key, installed: Boolean(cli(provider)), auth: 'unknown', paidFallback: 'unknown',
      source: { codex: 'Codex app-server', claude: 'Claude Code auth + OAuth usage', agy: 'AGY /usage · informe local' }[provider],
      checkedAt: Date.now(), windows: []
    }
    let delay = minute
    try {
      if (!usage.installed) throw new UsageError('CLI no encontrada en PATH')
      if (!this.versions[provider]) {
        const v = await capture(provider, ['--version'], this.cwd, { timeout: 9000 })
        this.versions[provider] = v.stdout.match(/\b\d+\.\d+\.\d+(?:[-.][\w.-]+)?/)?.[0]
      }
      usage.version = this.versions[provider]
      if (provider === 'codex') await this.codex(usage, env)
      if (provider === 'claude') await this.claude(usage, env)
      if (provider === 'agy') await this.agy(usage, env)
      if (usage.windows.length) usage.observedAt = Date.now()
      else usage.issue ||= 'La fuente no devolvió ventanas de cuota'
    } catch (error) {
      usage.issue = error instanceof UsageError ? error.message : 'La fuente de cuota no respondió'
      if (error instanceof UsageError) delay = error.delay
      if (usage.key && previous?.key === usage.key && previous.observedAt) {
        usage.windows = previous.windows
        usage.observedAt = previous.observedAt
      }
    }
    usage.checkedAt = Date.now()
    if (usage.key) {
      const last = previous?.key === usage.key && (previous.creditBalance !== undefined || previous.extraUsed !== undefined) ? previous :
        this.history.findLast(item => item.key === usage.key && (item.creditBalance !== undefined || item.extraUsed !== undefined))
      if (last && creditUseObserved(last, usage)) {
        this.creditHolds[usage.key] = true
      }
      usage.creditHold = this.creditHolds[usage.key] === true
    }
    this.current[key] = usage
    this.next[key] = usage.checkedAt + delay
    if (usage.observedAt && usage.observedAt !== previous?.observedAt) {
      this.history.push({ ...usage })
      const oldest = Date.now() - 8 * 24 * 60 * minute
      while (this.history.length && this.history[0].checkedAt < oldest) this.history.shift()
    }
    this.changed()
    return usage
  }

  private async codex(usage: Usage, env?: NodeJS.ProcessEnv) {
    if (env?.CODEX_HOME && !await access(join(env.CODEX_HOME, 'auth.json')).then(() => true, () => false)) {
      usage.auth = 'signedOut'
      throw new UsageError('Inicia sesión en este perfil de Codex')
    }
    const { account, usage: data, quotaError } = await codexAccount(this.cwd, true, env)
    usage.auth = account.type ? 'authenticated' : 'signedOut'
    usage.account = email(account.email)
    usage.plan = planName(account.planType)
    if (account.type !== 'chatgpt' || !usage.account) throw new UsageError('Inicia sesión con una cuenta de ChatGPT')
    usage.key = id('codex', usage.account)
    if (quotaError) throw new UsageError('account/rateLimits/read no disponible')
    usage.windows = codexWindows(data)
    usage.includedAvailable = typeof data.ordinaryUsageAllowed === 'boolean' ? data.ordinaryUsageAllowed : undefined
    const credits = data.rateLimits?.credits ?? data.rateLimitsByLimitId?.codex?.credits
    // shortcut: the RPC omits credits for some subscriptions, require an explicit no-credit response.
    usage.paidFallback = credits?.hasCredits === false && credits?.unlimited !== true ? 'disabled'
      : credits?.hasCredits === true || credits?.unlimited === true ? 'enabled' : 'unknown'
    if (typeof credits?.balance === 'number' || typeof credits?.balance === 'string' && /^\d+(?:\.\d+)?$/.test(credits.balance)) {
      usage.creditBalance = Number(credits.balance)
    }
  }

  private async claude(usage: Usage, env?: NodeJS.ProcessEnv) {
    const auth = await capture('claude', ['auth', 'status', '--json'], this.cwd, { env })
    const status = parsed(auth.stdout)
    usage.auth = status.loggedIn === true ? 'authenticated' : status.loggedIn === false ? 'signedOut' : 'unknown'
    usage.account = email(status.email)
    usage.plan = planName(status.subscriptionType)
    if (status.authMethod !== 'claude.ai' || usage.auth !== 'authenticated' || !usage.account) {
      throw new UsageError('Inicia sesión con una cuenta de Claude.ai')
    }
    usage.key = id('claude', usage.account)
    const config = env?.CLAUDE_CONFIG_DIR ?? safeEnv.CLAUDE_CONFIG_DIR ?? join(home, '.claude')
    const creds = object((await jsonFile(join(config, '.credentials.json'))).claudeAiOauth)
    usage.plan ??= planName(creds.subscriptionType)
    if (typeof creds.accessToken !== 'string' || (typeof creds.expiresAt === 'number' && creds.expiresAt <= Date.now())) {
      throw new UsageError('OAuth local no disponible o caducado · /usage en Claude Code')
    }
    const data = await request('https://api.anthropic.com/api/oauth/usage?cedar_ember=1', creds.accessToken, {
      'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'claude-code/' + (usage.version ?? '2')
    })
    usage.windows = claudeWindows(data)
    usage.paidFallback = data.extra_usage?.is_enabled === false ? 'disabled'
      : data.extra_usage?.is_enabled === true ? 'enabled' : 'unknown'
    if (typeof data.extra_usage?.used_credits === 'number') usage.extraUsed = data.extra_usage.used_credits
  }

  private async agy(usage: Usage, env?: NodeJS.ProcessEnv) {
    if (env?.HOME) {
      const credentials = await jsonFile(join(env.HOME, '.gemini', 'oauth_creds.json'))
      if (typeof credentials.access_token !== 'string' && typeof credentials.refresh_token !== 'string') {
        usage.auth = 'signedOut'
        throw new UsageError('Inicia sesión en este perfil de AGY')
      }
    }
    const version = usage.version?.split('.').map(Number) ?? []
    if (!version.length || version[0] < 1 || (version[0] === 1 && (version[1] < 1 || version[1] === 1 && version[2] < 11))) {
      throw new UsageError('AGY requiere la versión 1.1.11 o posterior para /usage')
    }
    const result = await capture('agy', ['-p', '/usage', '--output-format', 'json', '--settings', '{"useG1Credits":false}'],
      this.cwd, { timeout: 22_000, env: { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } })
    const report = parsed(result.stdout)
    if (result.code || report.status !== 'SUCCESS' || report.command?.name !== 'usage') {
      if (/sign.in|log.in|unauthenticated/i.test(result.stderr)) usage.auth = 'signedOut'
      throw new UsageError('AGY no devolvió un informe /usage válido')
    }
    const data = object(report.command.data)
    usage.auth = 'authenticated'
    usage.account = email(data.email)
    usage.plan = planName(data.plan)
    // shortcut: /usage may omit identity. Automatic account attribution then follows the local AGY profile.
    usage.key = usage.account ? id('agy', usage.account) : usage.profile ?? 'agy'
    usage.windows = agyWindows(data)
    usage.paidFallback = 'disabled'
  }
}

export function creditUseObserved(previous: Usage, current: Usage) {
  return Boolean(previous.key && previous.key === current.key &&
    ((current.creditBalance !== undefined && previous.creditBalance !== undefined && current.creditBalance < previous.creditBalance) ||
      (current.extraUsed !== undefined && previous.extraUsed !== undefined && current.extraUsed > previous.extraUsed)))
}
