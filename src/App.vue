<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { defaults, providers, quotaCap, runRepositories, timedOut, turnBudgetExhausted, windowCap } from './types.ts'
import type { AgentState, Limits, Mode, Profile, Provider, Quota, Run, Task, Usage } from './types.ts'
import UsageCards from './UsageCards.vue'

type ViewRun = Omit<Run, 'logs' | 'sessions'>
type UsageRow = { provider: Provider; profile?: Profile; settingsKey?: string; login?: string; current?: Usage; state: string; limits: Limits; rates: { id: string; perHour: number | null }[] }
const teamWindows = [['fiveHour', '5 horas'], ['week', 'Semana']] as const
type LimitDraft = UsageRow & { teamCaps: Record<typeof teamWindows[number][0], number | ''> }
const names = { claude: 'Claude', codex: 'Codex', agy: 'AGY' }
const statuses: Record<string, string> = {
  running: 'En ejecución', paused: 'En pausa', completed: 'Completada', cancelled: 'Cancelada',
  partial: 'Parcial', blocked: 'Bloqueada', failed: 'Fallida', pending: 'Pendiente', done: 'Terminada'
}
const feeds: Record<string, string> = { user: 'Tú', system: 'Sistema', team: 'Equipo', supervisor: 'Supervisor', ...names }
const modes: Mode[] = ['Automatic', 'Collaborative', 'Review', 'Debate']
const usage = ref<UsageRow[]>(providers.map(provider => ({ provider, state: 'Unavailable', limits: { ...defaults }, rates: [] })))
const runs = ref<ViewRun[]>([])
const repositories = ref<string[]>([])
const selected = ref<string>()
const run = computed(() => runs.value.find(r => r.id === selected.value))
const repo = ref('')
type SelectedRepo = { repo: string; branch: string; dirty: boolean; commonDir: string }
const selectedRepos = ref<SelectedRepo[]>([])
const runRepos = computed(() => run.value ? runRepositories(run.value) : [])
const changesRepo = ref('main')
const selectedChangesRepo = computed(() => runRepos.value.find(repo => repo.key === changesRepo.value))
const selectedEvidence = computed(() => run.value?.evidence.filter(check => (check.repository ?? 'main') === changesRepo.value) ?? [])
const repoName = (path: string) => path.split(/[\\/]/).at(-1) || path
const supervisor = ref<Provider>('claude')
const mode = ref<Mode>('Automatic')
const objective = ref('')
const followup = ref('')
const maxParallel = ref(3)
const maxTurns = ref(24)
const maxMinutes = ref(30)
const autoResume = ref(false)
const verificationCommand = ref('')
const verificationDrafts = ref<Record<string, string>>({})
const verifying = ref(false)
const verifyingRunId = ref<string>()
const checking = computed(() => verifying.value || Boolean(verifyingRunId.value))
watch([() => run.value?.id, () => JSON.stringify(run.value?.verificationCommands)], () => {
  verificationDrafts.value = Object.fromEntries(Object.entries(run.value?.verificationCommands ?? {})
    .map(([key, commands]) => [key, commands.map(command => JSON.stringify(command)).join('\n')]))
})
const configDialog = ref<HTMLDialogElement>()
const configProfile = ref<string>()
const newProvider = ref<Provider>('codex')
const profileName = ref('')
const addingProfile = ref(false)
const savingLimits = ref(false)
const settingsError = ref('')
const settingRows = ref<LimitDraft[]>([])
const originalLimits = new Map<string, string>()
const rowId = (row: UsageRow) => row.profile?.id ?? row.provider
const profileLabel = (row: UsageRow) => row.profile && row.profile.id !== row.provider ? row.profile.name : names[row.provider]
const tabs = ['Tareas', 'Cambios', 'Agentes', 'Historial'] as const
const tab = ref<typeof tabs[number]>('Tareas')
const selectedLog = ref<Provider>('claude')
const diffs = ref<{ diff: string; commits: string }>({ diff: '', commits: '' })
const diffTask = ref<Task>()
const originalLogs = ref<Partial<Record<Provider, string>>>({})
const agentHeading = ref<HTMLHeadingElement>()
const agentTimeline = ref<HTMLElement>()
const activityOnly = ref(true)
const runUsage = ref<{ provider: Provider; windows: { id: string; delta: number }[]; turns: number }[]>([])
const now = ref(Date.now())
const error = ref('')
const notice = ref('')
const connection = ref(false)
const sending = ref(false)
const feed = ref<HTMLElement>()
let socket: WebSocket | undefined
let reconnect: ReturnType<typeof setTimeout> | undefined
let timer: ReturnType<typeof setInterval> | undefined
let detailTimer: ReturnType<typeof setInterval> | undefined
let stopped = false
const active = computed(() => runs.value.some(r => r.status === 'running'))
const expired = computed(() => run.value && timedOut(run.value))
const exhausted = computed(() => run.value && turnBudgetExhausted(run.value))
const resumeMinutes = ref(30)
const extraTurns = ref(12)
const canContinue = computed(() => run.value && ['running', 'paused', 'blocked', 'partial'].includes(run.value.status))
const clean = (value: string) => value.trim()

async function api<T>(path: string, value?: object): Promise<T> {
  const response = await fetch('/api/' + path, value ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) } : undefined)
  const data = await response.json()
  if (!response.ok) throw new Error(data.error || 'La solicitud falló')
  return data as T
}
function showError(reason: unknown) { error.value = reason instanceof Error ? reason.message : 'La solicitud falló' }
function apply(value: { usage: UsageRow[]; runs: ViewRun[]; repositories: string[]; verifyingRunId?: string }) {
  usage.value = value.usage
  runs.value = value.runs
  repositories.value = value.repositories
  verifyingRunId.value = value.verifyingRunId
  if (selected.value === undefined && value.runs.length) selected.value = value.runs[0].id
}
function connect() {
  socket = new WebSocket(new URL('/ws', location.href).href.replace(/^http/, 'ws'))
  socket.onopen = () => { connection.value = true }
  socket.onmessage = event => apply(JSON.parse(event.data))
  socket.onclose = () => {
    connection.value = false
    if (!stopped) reconnect = setTimeout(connect, 1500)
  }
}

async function selectRepo() {
  const path = clean(repo.value)
  if (!path) return
  try {
    const loaded = await api<SelectedRepo>('repository?path=' + encodeURIComponent(path))
    if (selectedRepos.value.some(item => item.commonDir === loaded.commonDir)) throw new Error('Ese repositorio ya está añadido')
    if (selectedRepos.value.length >= 8) throw new Error('Puedes añadir hasta ocho repositorios')
    selectedRepos.value.push(loaded)
    if (clean(repo.value) === path) repo.value = ''
    error.value = ''
  } catch (reason) { showError(reason) }
}

async function start() {
  if (sending.value) return
  sending.value = true
  error.value = ''
  try {
    const paths = [...selectedRepos.value.map(item => item.repo), clean(repo.value)].filter(Boolean)
    const [primary, ...extraRepos] = [...new Set(paths)]
    const data = await api<{ id: string }>('runs', { repo: primary, extraRepos, supervisor: supervisor.value, mode: mode.value,
      objective: clean(objective.value), maxParallel: maxParallel.value, maxTurns: maxTurns.value,
      maxMinutes: maxMinutes.value, autoResume: autoResume.value,
      verificationCommand: clean(verificationCommand.value) ? JSON.parse(verificationCommand.value) : undefined })
    selected.value = data.id
    objective.value = ''
    tab.value = 'Tareas'
    apply(await api('state'))
  } catch (reason) { showError(reason) } finally { sending.value = false }
}

async function control(action: string, value?: string) {
  if (!run.value) return
  try {
    await api('runs/' + run.value.id + '/control', { action, value,
      minutes: action === 'resume' && expired.value ? resumeMinutes.value : undefined,
      extraTurns: action === 'resume' && exhausted.value ? extraTurns.value : undefined })
    if (value) followup.value = ''
    error.value = ''
  } catch (reason) { showError(reason) }
}

function populateSettings() {
  settingRows.value = usage.value.filter(row => !configProfile.value || rowId(row) === configProfile.value).map(row => {
    const limits = { ...row.limits, modelCaps: { ...row.limits.modelCaps } }
    originalLimits.set(rowId(row), JSON.stringify(limits))
    return { ...row, limits, teamCaps: { fiveHour: windowCap(limits, 'fiveHour'), week: windowCap(limits, 'week') } }
  })
}
async function openConfig(profile?: string) {
  configProfile.value = profile
  settingsError.value = ''
  populateSettings()
  await nextTick()
  configDialog.value?.showModal()
}
async function addProfile() {
  addingProfile.value = true
  try {
    const created = await api<{ profile: Profile }>('profiles', { provider: newProvider.value, name: profileName.value })
    profileName.value = ''
    apply(await api('state'))
    configProfile.value = created.profile.id
    populateSettings()
  } catch (error) { settingsError.value = error instanceof Error ? error.message : 'No se pudo añadir el perfil' }
  finally { addingProfile.value = false }
}
async function checkProfile(row: UsageRow, clearHold = false) {
  try {
    await api('profiles/check', { id: rowId(row), clearHold })
    apply(await api('state'))
    const fresh = usage.value.find(item => rowId(item) === rowId(row))
    if (fresh?.settingsKey === row.settingsKey && fresh) {
      row.current = fresh.current
      row.state = fresh.state
    } else populateSettings()
    settingsError.value = ''
  } catch (error) { settingsError.value = error instanceof Error ? error.message : 'No se pudo comprobar el perfil' }
}
const limitGroups = [
  { title: 'Cuándo avisar o parar', fields: [
    ['warn', 'Avisar al consumir (%)', 0, 100], ['block', 'Tope global de seguridad (%)', 0, 100]
  ] },
  { title: 'Topes de consumo por cuota', fields: [
    ['day', 'Por día (%)', 0, 100], ['model', 'Por modelo (%)', 0, 100]
  ] },
  { title: 'Reparto del trabajo', fields: [
    ['parallel', 'Turnos simultáneos', 1, 3], ['runTurns', 'Turnos por ejecución', 1, 60], ['priority', 'Prioridad de asignación', -10, 10]
  ] }
] as const
const modelsFor = (row: UsageRow) => [...new Set([...Object.keys(row.limits.modelCaps ?? {}),
  ...(row.current?.windows.flatMap(w => w.model ? [w.model] : []) ?? [])])]
const quotaLabels = { fiveHour: '5 horas', week: 'Semana', day: 'Día', model: 'Modelo', other: 'Otra ventana' }
const quotaLabel = (window: Quota) => [window.model, window.kind !== 'model' || !window.model ? quotaLabels[window.kind] : ''].filter(Boolean).join(' · ')
const percent = (n: number) => new Intl.NumberFormat('es', { maximumFractionDigits: 1 }).format(n) + ' %'
function draftLimits(row: LimitDraft): Limits {
  const limits = { ...row.limits }
  for (const [kind] of teamWindows) {
    const cap = row.teamCaps[kind]
    if (cap !== '' && cap !== windowCap(row.limits, kind)) {
      limits.teamCaps = { ...limits.teamCaps, [kind]: cap }
    }
  }
  return limits
}
function quotaPreview(row: LimitDraft) {
  const limits = draftLimits(row)
  return row.current?.windows.map(window => {
    const cap = quotaCap(limits, window)
    return { window, cap, reduced: cap < windowCap(limits, window.kind), margin: Math.max(0, cap - window.used) }
  }) ?? []
}
async function saveSettings() {
  savingLimits.value = true
  settingsError.value = ''
  try {
    for (const row of settingRows.value) {
      const limits = draftLimits(row)
      const serialized = JSON.stringify(limits)
      if (serialized === originalLimits.get(rowId(row))) continue
      await api('limits', { key: row.settingsKey ?? row.current?.key ?? row.provider, values: limits })
      originalLimits.set(rowId(row), serialized)
    }
    configDialog.value?.close()
    notice.value = 'Límites guardados'
  } catch (reason) { settingsError.value = reason instanceof Error ? reason.message : 'No se pudieron guardar los límites' }
  finally { savingLimits.value = false }
}

async function loadDetail() {
  const id = selected.value
  if (!id) return
  try {
    if (tab.value === 'Cambios') {
      const repository = changesRepo.value
      const changes = await api<typeof diffs.value>('runs/' + id + '/changes?repository=' + encodeURIComponent(repository))
      if (selected.value === id && changesRepo.value === repository) diffs.value = changes
    }
    if (tab.value === 'Agentes') {
      const logs = await api<typeof originalLogs.value>('runs/' + id + '/logs')
      if (selected.value === id) originalLogs.value = logs
    }
    if (tab.value === 'Historial') runUsage.value = await api('runs/' + id + '/usage')
  } catch (reason) { showError(reason) }
}
async function runChecks(custom = false) {
  const id = run.value?.id
  if (!id || active.value || checking.value) return
  verifying.value = true
  error.value = ''
  try {
    const commands = custom ? Object.fromEntries(runRepos.value.flatMap(({ key }) => {
      const draft = clean(verificationDrafts.value[key] ?? '')
      return draft ? [[key, draft.split(/\r?\n/).filter(line => clean(line)).map(line => JSON.parse(line))]] : []
    })) : undefined
    await api('runs/' + id + '/verify', { commands })
    apply(await api('state'))
  } catch (reason) { showError(reason) }
  finally { verifying.value = false }
}
const clock = (timestamp?: number) => timestamp ? new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—'
const date = (timestamp?: number) => timestamp ? new Date(timestamp).toLocaleString() : '—'
const elapsed = (start?: number, end?: number) => start ? Math.max(0, Math.floor(((end ?? now.value) - start) / 1000)) + ' s' : '—'
const agentLabels: Record<AgentState['state'], string> = {
  Idle: 'Sin tarea', Planning: 'Planificando', Working: 'Trabajando', Waiting: 'En espera',
  Reviewing: 'Revisando', Blocked: 'Bloqueado', Completed: 'Turno terminado', Failed: 'Error'
}
const activeStates = new Set(['Working', 'Planning', 'Reviewing'])
const agentCards = computed(() => providers.map(provider => {
  const current = run.value
  const turns = Object.values(current?.activeTurns?.[provider] ?? {})
  return { provider, turns: turns.length ? turns : [current?.agents[provider] ?? { state: 'Idle' as const }] }
}))
const agentDetail = computed(() => agentCards.value.find(card => card.provider === selectedLog.value))
const conversation = computed(() => run.value?.events.filter(event => event.type !== 'activity') ?? [])
const agentHistory = computed(() => {
  const provider = selectedLog.value
  const taskIds = new Set(run.value?.tasks.filter(task => task.provider === provider).map(task => task.id))
  return run.value?.events.filter(event => event.from === provider || event.to === provider ||
    (event.to === 'team' && ['objective', 'message', 'plan', 'verification', 'pause', 'cancel'].includes(event.type)) ||
    (event.task && taskIds.has(event.task) && ['commit', 'conflict', 'error'].includes(event.type)) ||
    (event.to === 'supervisor' && provider === run.value?.supervisor)) ?? []
})
const visibleAgentHistory = computed(() => activityOnly.value ? agentHistory.value.filter(event => event.type === 'activity') : agentHistory.value)
const stepLabels = { file: 'Archivo', search: 'Búsqueda', command: 'Comando', tool: 'Herramienta', session: 'Sesión', response: 'Respuesta' }
const stepStates = { running: 'En curso', done: 'Terminó', failed: 'Error', unconfirmed: 'Sin resultado' }
const timelineLabels: Record<string, string> = {
  activity: 'Paso', message: 'Mensaje', objective: 'Objetivo', assignment: 'Asignación', task: 'Tarea',
  review: 'Revisión', result: 'Resultado', delivery: 'Entrega', verification: 'Verificación', plan: 'Plan',
  error: 'Error', blocker: 'Bloqueo', quota: 'Cuota', proposal: 'Propuesta', final: 'Cierre', commit: 'Integración',
  conflict: 'Conflicto', pause: 'Pausa', cancel: 'Cancelación'
}
function titleFor(turn: AgentState) {
  return turn.task ? run.value?.tasks.find(task => task.id === turn.task)?.title ?? turn.task
    : turn.startedAt ? 'Supervisión' : 'Sin asignación'
}
function openAgent(provider: Provider, focus = false) {
  const switched = tab.value !== 'Agentes' || selectedLog.value !== provider
  selectedLog.value = provider
  if (tab.value === 'Agentes') void loadDetail()
  else tab.value = 'Agentes'
  void nextTick(() => {
    if (focus) agentHeading.value?.focus()
    const timeline = agentTimeline.value
    if (switched && timeline) timeline.scrollTop = timeline.scrollHeight
  })
}
watch(selected, () => { originalLogs.value = {}; changesRepo.value = 'main' })
watch([tab, selected, changesRepo], () => {
  diffTask.value = undefined
  diffs.value = { diff: '', commits: '' }
  void loadDetail()
})
watch(() => conversation.value.length, async () => {
  const el = feed.value
  if (el && el.scrollHeight - el.clientHeight - el.scrollTop < 130) requestAnimationFrame(() => { el.scrollTop = el.scrollHeight })
})
watch(() => visibleAgentHistory.value.length, () => {
  const el = agentTimeline.value
  if (el && el.scrollHeight - el.clientHeight - el.scrollTop < 100) void nextTick(() => { el.scrollTop = el.scrollHeight })
})
onMounted(() => {
  connect()
  void api<Parameters<typeof apply>[0]>('state').then(apply).catch(showError)
  timer = setInterval(() => { now.value = Date.now() }, 1000)
  detailTimer = setInterval(() => { if (tab.value === 'Agentes' && active.value) void loadDetail() }, 1300)
})
onUnmounted(() => { stopped = true; socket?.close(); clearTimeout(reconnect); clearInterval(timer); clearInterval(detailTimer) })
</script>

<template>
  <header class="topbar">
    <a href="/" class="brand"><span class="mark" aria-hidden="true">⌘</span> Agent Harness</a>
    <div class="repo-select">
      <label class="sr-only" for="repo">Ruta del repositorio Git</label>
      <input id="repo" v-model="repo" list="repos" placeholder="Ruta de un repositorio Git" @keydown.enter="selectRepo">
      <datalist id="repos"><option v-for="path in repositories" :key="path" :value="path" /></datalist>
      <button class="quiet" :disabled="!clean(repo)" @click="selectRepo">Añadir repo</button>
    </div>
    <div class="top-actions">
      <label class="supervisor"><span>Supervisor</span><select v-model="supervisor"><option v-for="p in providers" :key="p" :value="p">{{ names[p] }}</option></select></label>
      <button class="quiet settings" @click="openConfig()">Configuración</button>
    </div>
  </header>

  <main class="shell">
    <div v-if="selectedRepos.length" class="repo-list" aria-label="Repositorios para la próxima ejecución">
      <div v-for="(item, i) in selectedRepos" :key="item.commonDir" class="repo-chip" :title="item.repo">
        <strong>{{ repoName(item.repo) }}</strong><span class="sub">{{ item.branch }}{{ i === 0 ? ' · Principal' : '' }}</span>
        <button class="quiet" :aria-label="'Quitar ' + repoName(item.repo)" @click="selectedRepos.splice(i, 1)">×</button>
      </div>
    </div>
    <UsageCards :usage="usage" :now="now" @edit-limits="openConfig" />
    <div v-if="error" role="alert" class="banner error"><span>{{ error }}</span><button aria-label="Cerrar error" @click="error = ''">×</button></div>
    <div v-if="notice" role="status" class="banner"><span>{{ notice }}</span><button aria-label="Cerrar aviso" @click="notice = ''">×</button></div>
    <section v-if="run" class="agent-overview" aria-labelledby="agent-overview-heading">
      <h2 id="agent-overview-heading">Actividad de los agentes</h2>
      <div class="agent-grid">
        <article v-for="{ provider, turns } in agentCards" :key="provider" class="agent-card panel" :aria-label="names[provider]">
          <div class="agent-heading">
            <span class="avatar" :data-agent="provider" aria-hidden="true">{{ names[provider].slice(0, 1) }}</span>
            <h3>{{ names[provider] }}</h3>
            <button class="quiet" :aria-label="'Ver pasos de ' + names[provider]" @click="openAgent(provider, true)">Ver pasos</button>
          </div>
          <div v-for="turn in turns" :key="turn.task ?? 'supervisor'" class="agent-turn">
            <div class="agent-turn-state">
              <span class="status" :data-status="activeStates.has(turn.state) ? 'running' : turn.state.toLowerCase()">{{ agentLabels[turn.state] }}</span>
              <span v-if="turn.startedAt" class="sub">{{ elapsed(turn.startedAt, turn.endedAt ?? (activeStates.has(turn.state) ? undefined : turn.lastAt)) }}</span>
            </div>
            <p v-if="turn.startedAt" class="agent-task">{{ titleFor(turn) }}</p>
            <p v-if="turn.profile && turn.profile !== provider" class="sub">{{ usage.find(row => rowId(row) === turn.profile)?.profile?.name }}</p>
            <p v-if="turn.activity" class="sub agent-activity">{{ turn.activity }} <time v-if="turn.lastAt">· {{ clock(turn.lastAt) }}</time></p>
          </div>
        </article>
      </div>
    </section>
    <div class="workspace">
      <section class="panel conversation" aria-label="Conversación">
        <div class="panel-title">
          <div><h2>Conversación</h2><div class="sub" v-if="run">{{ runRepos.map(repo => repo.name + ' (' + repo.branch + ')').join(' · ') }} · {{ run.mode }} · {{ names[run.supervisor] }}</div></div>
          <div class="status" :data-status="run?.status">{{ run ? statuses[run.status] : 'Sin ejecución' }}</div>
        </div>
        <div v-if="run" class="run-meta">
          <span>{{ run.iterations }}/{{ run.maxTurns }} turnos</span>
          <span v-if="run.wakeAt">Capacidad prevista {{ date(run.wakeAt) }}</span>
          <button v-if="run.status === 'running'" @click="control('pause')">Pausar</button>
          <template v-if="expired || exhausted">
            <label v-if="expired">Tiempo adicional
              <select v-model.number="resumeMinutes"><option :value="15">15 min</option><option :value="30">30 min</option><option :value="60">60 min</option><option :value="120">120 min</option></select>
            </label>
            <label v-if="exhausted">Turnos adicionales
              <select v-model.number="extraTurns"><option :value="6">6</option><option :value="12">12</option><option :value="24">24</option><option :value="60">60</option></select>
            </label>
            <button @click="control('resume')">{{ exhausted ? 'Añadir turnos y reanudar' : 'Reanudar' }}</button>
          </template>
          <button v-else-if="['paused', 'blocked', 'partial'].includes(run.status)" @click="control('resume')">{{ run.status === 'partial' ? 'Continuar ejecución' : 'Reanudar' }}</button>
          <button v-if="run.status === 'partial' && !active" @click="selected = ''">Nueva ejecución</button>
          <button v-if="canContinue && (run.status !== 'partial' || expired)" class="danger" @click="control('cancel')">Cancelar</button>
        </div>
        <div ref="feed" class="feed" aria-live="polite">
          <div v-if="!run" class="empty conversation-empty"><span class="empty-icon" aria-hidden="true">⌘</span><h1>¿Qué quieres construir?</h1><p>Abre un repositorio Git y describe el objetivo del equipo.</p></div>
          <article v-for="event in conversation" :key="event.id" class="event" :data-kind="event.type">
            <span class="avatar" :data-agent="event.from">{{ feeds[event.from].slice(0,1) }}</span>
            <div><div class="event-meta"><strong>{{ feeds[event.from] }}</strong><span>→ {{ feeds[event.to] }}</span><span v-if="event.task">{{ event.task }}</span><time>{{ clock(event.at) }}</time></div>
            <p>{{ event.text }}</p></div>
          </article>
        </div>
        <form v-if="canContinue" class="composer" @submit.prevent="control('message', followup)">
          <label class="sr-only" for="followup">Instrucciones adicionales</label>
          <textarea id="followup" v-model="followup" placeholder="Añade una instrucción…" rows="2"></textarea>
          <div class="compose-actions"><button type="button" :disabled="!clean(followup)" @click="control('objective', followup)">Modificar objetivo</button><button class="primary" :disabled="!clean(followup)">Enviar</button></div>
        </form>
        <form v-else class="composer" @submit.prevent="start">
          <label class="sr-only" for="objective">Objetivo del equipo</label>
          <textarea id="objective" v-model="objective" placeholder="Describe el cambio, la investigación o la revisión…" rows="3"></textarea>
          <div class="compose-actions">
            <label><span class="sr-only">Modo de trabajo</span><select v-model="mode"><option v-for="option in modes" :key="option">{{ option }}</option></select></label>
            <button class="primary" :disabled="!clean(objective) || (!clean(repo) && !selectedRepos.length) || active || sending">{{ sending ? 'Preparando…' : 'Iniciar ejecución' }}</button>
          </div>
        </form>
      </section>

      <aside class="panel inspector" aria-label="Inspector de ejecución">
        <nav class="tabs" aria-label="Vistas de ejecución">
          <button v-for="option in tabs" :key="option" :aria-pressed="tab === option" @click="tab = option">{{ option }}</button>
        </nav>
        <div v-if="tab === 'Tareas'" class="detail">
          <h2>Plan de trabajo</h2>
          <p v-if="!run?.plan" class="muted empty-inline">El plan, las dependencias y los criterios aparecerán aquí.</p>
          <p v-else class="body-text">{{ run.plan }}</p>
          <ul v-if="run?.criteria.length" class="criteria"><li v-for="criterion in run.criteria" :key="criterion">{{ criterion }}</li></ul>
          <article v-for="task in run?.tasks" :key="task.id" class="task">
            <div class="task-line"><span class="mono muted">{{ task.id }}</span><strong>{{ task.title }}</strong><span class="status" :data-status="task.state">{{ statuses[task.state] }}</span></div>
            <div class="sub">{{ task.provider ? names[task.provider] : task.preferred ? names[task.preferred] : 'Por asignar' }} · {{ task.kind }}<span v-if="task.dependencies.length"> · Depende de {{ task.dependencies.join(', ') }}</span></div>
            <p v-if="runRepos.length > 1" class="sub">{{ runRepos.find(repo => repo.key === (task.repository ?? 'main'))?.name }}</p>
            <details><summary>Detalle</summary><p>{{ task.description }}</p><ul v-if="task.criteria.length"><li v-for="criterion in task.criteria" :key="criterion">{{ criterion }}</li></ul><p v-if="task.result">{{ task.result }}</p></details>
          </article>
        </div>
        <div v-else-if="tab === 'Agentes'" class="detail">
          <h2 ref="agentHeading" tabindex="-1">Actividad de la CLI</h2>
          <div class="agent-log-picker" role="group" aria-label="Agente de la cronología">
            <button v-for="provider in providers" :key="provider" class="quiet" :aria-pressed="selectedLog === provider" @click="openAgent(provider)">{{ names[provider] }}</button>
          </div>
          <article v-for="turn in agentDetail?.turns.filter(turn => turn.startedAt)" :key="turn.task ?? 'supervisor'" class="task">
            <strong>{{ titleFor(turn) }}</strong>
            <p class="sub">{{ turn.model ?? 'Modelo sin informar' }}<template v-if="turn.task"> · {{ run?.tasks.find(task => task.id === turn.task)?.files?.length ?? 0 }} archivos modificados</template></p>
            <p v-if="turn.session" class="mono sub wrap">Sesión {{ turn.session }}</p>
          </article>
          <div class="agent-log-picker" role="group" aria-label="Eventos que se muestran">
            <button class="quiet" :aria-pressed="activityOnly" @click="activityOnly = true">Acciones de la CLI</button>
            <button class="quiet" :aria-pressed="!activityOnly" @click="activityOnly = false">Acciones y mensajes</button>
          </div>
          <p v-if="!visibleAgentHistory.length" class="muted">{{ activityOnly ? 'Las acciones aparecerán aquí cuando la CLI las emita.' : 'Todavía no hay actividad para este agente.' }}</p>
          <ol v-else :key="selectedLog" ref="agentTimeline" class="agent-timeline" aria-label="Cronología del agente" tabindex="0">
            <li v-for="event in visibleAgentHistory" :key="event.id" :data-kind="event.type" :data-step="event.step?.kind">
              <div class="event-meta">
                <time :datetime="new Date(event.at).toISOString()">{{ clock(event.at) }}</time>
                <strong>{{ event.step ? stepLabels[event.step.kind] : timelineLabels[event.type] ?? 'Actividad' }}</strong>
                <span v-if="event.type !== 'activity'">{{ feeds[event.from] }} → {{ feeds[event.to] }}</span>
                <span v-if="event.task">{{ event.task }}</span>
              </div>
              <div v-if="event.step" class="step-body">
                <p>{{ event.text }}</p>
                <span v-if="event.step.state" class="status" :data-status="event.step.state">{{ stepStates[event.step.state] }}</span>
                <code v-if="event.step.detail">{{ event.step.detail }}</code>
              </div>
              <p v-else>{{ event.text }}</p>
            </li>
          </ol>
          <details class="agent-raw-logs">
            <summary>Salida de la CLI</summary>
            <pre tabindex="0" :aria-label="'Salida CLI de ' + names[selectedLog]">{{ originalLogs[selectedLog] || 'Todavía no hay salida para este agente.' }}</pre>
          </details>
        </div>
        <div v-else-if="tab === 'Cambios'" class="detail">
          <h2>Cambios y verificación</h2>
          <label v-if="runRepos.length > 1" class="repo-filter">Repositorio
            <select v-model="changesRepo"><option v-for="repo in runRepos" :key="repo.key" :value="repo.key">{{ repo.name }} · {{ repo.branch }}</option></select>
          </label>
          <p v-if="selectedChangesRepo" class="mono sub wrap">{{ selectedChangesRepo.integration }}</p>
          <button v-if="run" class="quiet" @click="loadDetail">Actualizar cambios</button>
          <button v-if="run" :disabled="active || checking" @click="runChecks()">{{ checking ? 'Verificando…' : 'Ejecutar verificaciones ahora' }}</button>
          <details v-if="run">
            <summary>Comandos personalizados de verificación</summary>
            <form @submit.prevent="runChecks(true)">
              <p class="sub">Añade un comando por línea como argumentos JSON para herramientas externas a las pruebas del repositorio.</p>
              <label v-for="repo in runRepos" :key="repo.key">{{ repo.name }}
                <textarea v-model="verificationDrafts[repo.key]" rows="3" placeholder='["pnpm", "test"]' spellcheck="false" :disabled="checking"></textarea>
              </label>
              <p v-if="active" class="sub">Pausa la ejecución para verificar los commits integrados.</p>
              <button class="primary" :disabled="active || checking">Guardar y ejecutar</button>
            </form>
          </details>
          <article v-for="task in run?.tasks.filter(t => t.files?.length && (t.repository ?? 'main') === changesRepo)" :key="task.id" class="task">
            <button class="quiet" @click="diffTask = task">{{ task.id }} · {{ task.files?.length }} archivos</button>
            <p class="mono sub wrap">{{ task.files?.join(' · ') }}</p>
          </article>
          <h3>Commits integrados</h3><pre>{{ diffs.commits || 'Sin commits.' }}</pre>
          <h3>{{ diffTask ? 'Diff de ' + diffTask.id : 'Diff integrado' }}</h3><button v-if="diffTask" @click="diffTask = undefined">Ver integrado</button><pre>{{ (diffTask ? diffTask.diff : diffs.diff) || 'Sin cambios.' }}</pre>
          <h3>Evidencias</h3><p v-if="!selectedEvidence.length" class="muted">Aún no hay verificaciones para este repositorio.</p>
          <details v-for="(check, index) in selectedEvidence" :key="index"><summary>{{ check.ok ? 'PASS' : 'FAIL' }} · {{ check.name }}{{ check.revision ? ' · ' + check.revision.slice(0, 12) : '' }}{{ check.workingTreeModified ? ' · Con cambios locales' : '' }}</summary><pre>{{ check.output || 'Sin salida.' }}</pre></details>
        </div>
        <div v-else class="detail">
          <h2>Historial de ejecuciones</h2>
          <p v-if="!runs.length" class="muted">Las ejecuciones guardadas aparecerán aquí.</p>
          <button v-for="item in runs" :key="item.id" class="history-item" :aria-pressed="selected === item.id" @click="selected = item.id">
            <strong>{{ item.objective }}</strong><span class="sub">{{ statuses[item.status] }} · {{ date(item.createdAt) }}</span>
          </button>
          <h3>Variación de cuota observada</h3>
          <div v-for="item in runUsage" :key="item.provider" class="task">
            <strong>{{ names[item.provider] }}</strong><p class="sub">{{ item.turns }} turnos · {{ item.windows.map(w => w.id + ' ' + w.delta.toFixed(1) + ' pp').join(' · ') || 'Sin muestras comparables' }}</p>
          </div>
          <p class="muted">La variación incluye consumo externo a esta ejecución.</p>
        </div>
      </aside>
    </div>
    <footer><span class="connection"><span :class="{ online: connection }"></span>{{ connection ? 'Conectado al servidor local' : 'Reconectando…' }}</span></footer>
  </main>

  <dialog ref="configDialog" class="dialog panel" aria-labelledby="config-title" @cancel="savingLimits && $event.preventDefault()">
    <form class="settings-form" @submit.prevent="saveSettings">
      <div class="panel-title"><h2 id="config-title">{{ configProfile && settingRows[0] ? 'Perfil de ' + profileLabel(settingRows[0]) : 'Configuración' }}</h2>
        <button type="button" class="quiet" aria-label="Cerrar configuración" :disabled="savingLimits" @click="configDialog?.close()">×</button></div>
      <div class="config-body">
        <fieldset v-if="!configProfile"><legend>Añadir perfil</legend>
          <div class="settings-grid">
            <label>Proveedor<select v-model="newProvider"><option v-for="provider in providers" :key="provider" :value="provider">{{ names[provider] }}</option></select></label>
            <label>Nombre del perfil<input v-model.trim="profileName" maxlength="50" placeholder="Personal, trabajo…"></label>
          </div>
          <button type="button" :disabled="!profileName || addingProfile" @click="addProfile">Añadir perfil</button>
        </fieldset>
        <p id="team-cap-help" class="sub settings-help">Elige cuánto se puede consumir en cada ventana. El equipo se detiene si alguna llega a su tope. Tu consumo personal también cuenta.</p>
        <section v-for="row in settingRows" :key="rowId(row)" class="limit-card">
          <div class="limit-head">
            <span class="avatar" :data-agent="row.provider">{{ names[row.provider].slice(0, 1) }}</span>
            <div><h3>{{ profileLabel(row) }}</h3><p class="sub wrap">{{ row.current?.account || names[row.provider] }}</p></div>
            <label class="toggle account-toggle"><input v-model="row.limits.enabled" type="checkbox" :aria-label="'Permitir tareas en ' + profileLabel(row)">Permitir tareas</label>
          </div>
          <details v-if="row.login" :open="row.current?.auth !== 'authenticated'">
            <summary>Iniciar sesión en este perfil</summary>
            <p class="sub">Ejecuta este comando en una terminal aparte y elige la cuenta. Después comprueba la sesión.</p>
            <pre>{{ row.login }}</pre>
            <button type="button" @click="checkProfile(row)">Comprobar sesión</button>
          </details>
          <p v-if="!row.limits.enabled" class="sub">Cuenta desactivada.</p>
          <p v-else-if="row.current?.creditHold" class="sub">Bloqueado por un cambio observado en el saldo o el consumo de créditos.</p>
          <p v-else-if="row.current?.includedAvailable === false" class="sub">Codex informa que la cuota incluida se agotó.</p>
          <p v-else-if="row.current?.paidFallback === 'enabled' && !row.limits.allowCreditRisk" class="sub">Asignación bloqueada porque hay créditos disponibles.</p>
          <p v-else-if="row.state !== 'Live'" class="sub">Asignación en espera de datos de cuota vigentes.</p>
          <p v-else-if="row.current?.paidFallback === 'unknown'" class="sub">Asignación bloqueada hasta confirmar el estado de los créditos.</p>
          <template v-if="row.provider !== 'agy' && row.current?.paidFallback === 'enabled' && row.current?.key">
            <label class="toggle"><input v-model="row.limits.allowCreditRisk" type="checkbox">Permitir tareas con créditos disponibles</label>
            <p class="sub">Harness aplica tus topes y detiene esta cuenta si observa cargos. Una petición en curso puede consumir créditos antes de la siguiente lectura.</p>
          </template>
          <button v-if="row.current?.creditHold" type="button" class="quiet" @click="checkProfile(row, true)">He revisado los créditos. Quitar bloqueo</button>
          <div v-for="[kind, label] in teamWindows" :key="kind" class="team-cap-row">
            <label :for="'team-cap-' + rowId(row) + '-' + kind">{{ label }} · El equipo puede trabajar hasta</label>
            <div class="team-cap-choices" role="group" :aria-label="'Topes sugeridos de ' + label + ' para ' + names[row.provider]">
              <button v-for="value in [30, 70, 85]" :key="value" type="button" class="quiet" :aria-pressed="row.teamCaps[kind] === value" @click="row.teamCaps[kind] = value">{{ value }} %</button>
            </div>
            <div class="team-cap-input">
              <input :id="'team-cap-' + rowId(row) + '-' + kind" v-model.number="row.teamCaps[kind]" type="number" min="0" max="100" step="any" required aria-describedby="team-cap-help"><span aria-hidden="true">%</span>
            </div>
          </div>
          <div v-if="row.current?.windows.length" class="quota-preview">
            <div class="quota-preview-head"><span>Cuota</span><span>{{ row.state === 'Live' ? 'Ya usado' : 'Última lectura' }}</span><span>Margen del equipo</span></div>
            <div v-for="{ window, cap, reduced, margin } in quotaPreview(row)" :key="window.id" :data-reached="margin === 0">
              <span>{{ quotaLabel(window) }}</span><span>{{ percent(window.used) }}</span>
              <span><strong>{{ margin > 0 ? percent(margin) + ' más' : 'Tope alcanzado' }}</strong>
                <small v-if="reduced" class="sub lower-cap">Tope avanzado: {{ percent(cap) }}</small>
              </span>
            </div>
          </div>
          <details class="limit-details">
            <summary>Límites avanzados</summary>
            <fieldset v-for="group in limitGroups" :key="group.title">
              <legend>{{ group.title }}</legend>
              <div class="settings-grid">
                <label v-for="[key, title, min, max] in group.fields" :key="key">{{ title }}
                  <input v-model.number="row.limits[key]" type="number" :min="min" :max="max" :step="max === 100 ? 'any' : 1"
                    :disabled="key === 'runTurns' && row.limits.useRunBudget" required>
                </label>
              </div>
              <label v-if="group.title === 'Reparto del trabajo'" class="toggle">
                <input v-model="row.limits.useRunBudget" type="checkbox">Usar el presupuesto de la ejecución
              </label>
            </fieldset>
            <fieldset v-if="row.limits.modelCaps && modelsFor(row).length">
              <legend>Topes específicos por modelo o grupo</legend>
              <div class="settings-grid"><label v-for="model in modelsFor(row)" :key="model">{{ model }} (%)
                <input v-model.number="row.limits.modelCaps[model]" type="number" min="0" max="100" step="any" :placeholder="String(row.limits.model)">
              </label></div>
            </fieldset>
            <p v-if="row.provider === 'agy'" class="sub">Harness desactiva los créditos de Google One en AGY.</p>
          </details>
        </section>
        <details v-if="!configProfile" class="run-settings">
          <summary>Próxima ejecución</summary>
          <div class="settings-grid">
            <label>Máx. turnos simultáneos<input v-model.number="maxParallel" type="number" min="1" max="3"></label>
            <label>Presupuesto de turnos<input v-model.number="maxTurns" type="number" min="3" max="60"></label>
            <label>Tiempo máximo (min)<input v-model.number="maxMinutes" type="number" min="1" max="180"></label>
          </div>
          <label class="toggle"><input v-model="autoResume" type="checkbox">Reanudar al renovar la cuota</label>
          <label class="toggle verification-input">Comando de verificación del repositorio principal (argumentos JSON)
            <input v-model="verificationCommand" placeholder='["python", "-m", "pytest"]' spellcheck="false">
          </label>
        </details>
        <p v-if="settingsError" role="alert" class="banner error">{{ settingsError }}</p>
      </div>
      <div class="settings-footer"><p class="sub">Los límites se aplican a la ejecución en curso al guardar.</p>
        <button class="primary" :disabled="savingLimits">{{ savingLimits ? 'Guardando…' : 'Guardar límites' }}</button></div>
    </form>
  </dialog>
</template>
