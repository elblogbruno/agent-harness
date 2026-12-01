<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { quotaCap, staleAfter } from './types.ts'
import type { Limits, Profile, Provider, Usage } from './types.ts'

type Row = { provider: Provider; profile?: Profile; current?: Usage; state: string; limits: Limits; rates: { id: string; perHour: number | null }[] }
const props = defineProps<{ usage: Row[]; now: number }>()
const emit = defineEmits<{ editLimits: [profile: string] }>()
const names = { claude: 'Claude Code', codex: 'OpenAI Codex', agy: 'Antigravity CLI' }
const windowLabels = { fiveHour: '5 horas', week: 'Semanal', day: 'Diaria', model: 'Modelo', other: 'Otra ventana' }
const chosen = ref<string>()
const rowId = (row: Row) => row.profile?.id ?? row.provider
const period = ref('five')
const samples = ref<Usage[]>([])
const historyError = ref(false)
const row = computed(() => props.usage.find(row => rowId(row) === chosen.value))
const pct = (value: number) => new Intl.NumberFormat('es', { maximumFractionDigits: 1 }).format(value) + ' %'
const stamp = (time?: number | null) => time ? new Date(time).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : '—'
const remaining = (time?: number | null) => {
  if (!time) return '—'
  const minutes = Math.max(0, Math.ceil((time - props.now) / 60_000))
  return minutes >= 60 ? Math.floor(minutes / 60) + ' h ' + minutes % 60 + ' min' : minutes + ' min'
}
const windowStatus = (w: NonNullable<Row['current']>['windows'][number], row: Row) => {
  const limits = row.limits
  return w.used >= quotaCap(limits, w) ? 'blocked'
    : w.used >= limits.warn ? 'warning' : 'normal'
}
const status = (row: Row) => row.state === 'Live' && row.current?.observedAt &&
  (props.now - row.current.observedAt >= staleAfter || row.current.windows.some(w => w.resetsAt && w.resetsAt <= props.now)) ? 'Stale' : row.state
const timelines = computed(() => row.value?.current?.windows.map(w => ({
  ...w, points: samples.value.flatMap(s => {
    const point = s.windows.find(p => p.id === w.id)
    return point && s.observedAt ? [{ at: s.observedAt, used: point.used }] : []
  })
})) ?? [])
function plotted(points: { at: number; used: number }[]) {
  const width = (period.value === 'week' ? 168 : 5) * 3600_000
  const end = samples.value.at(-1)?.observedAt ?? props.now
  return points.map(p => [Math.max(0, 400 * (1 - (end - p.at) / width)), 84 - p.used * 0.8].join(',')).join(' ')
}
const refreshing = ref<string>()
async function refresh(id: string) {
  refreshing.value = id
  // The WebSocket pushes the new snapshot; the backend keeps its backoff (for example a 429 Retry-After).
  try { await fetch('/api/profiles/check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) }) }
  catch { /* the visible issue shows the cause */ }
  finally { refreshing.value = undefined }
}
let request = 0
watch([chosen, period, () => row.value?.current?.observedAt], async () => {
  const version = ++request
  samples.value = []
  historyError.value = false
  if (!row.value?.current?.key) return
  try {
    const response = await fetch('/api/usage-history?key=' + encodeURIComponent(row.value.current.key) + '&window=' + period.value)
    if (!response.ok) throw new Error()
    const data = await response.json()
    if (version === request) samples.value = data
  } catch { if (version === request) historyError.value = true }
})
</script>

<template>
  <section class="usage-section" aria-labelledby="usage-heading">
    <div class="section-title"><h2 id="usage-heading">Cuotas de suscripción</h2><span class="sub">Actualización cada minuto</span></div>
    <div class="usage-grid">
      <article v-for="item in usage" :key="rowId(item)" class="usage-card panel">
        <div class="usage-head"><span class="avatar" :data-agent="item.provider">{{ names[item.provider].slice(0,1) }}</span>
          <div><h3>{{ names[item.provider] }}</h3><span class="sub">{{ item.current?.version ? 'CLI ' + item.current.version : item.current?.installed === false ? 'CLI sin instalar' : 'Comprobando CLI' }}</span></div>
          <span class="status" :data-status="status(item)">{{ status(item) }}</span>
        </div>
        <div class="account"><strong>{{ item.profile?.name || 'Sesión habitual' }}</strong> · {{ item.current?.account || 'Cuenta sin identificar' }} <span v-if="item.current?.plan">· {{ item.current.plan }}</span></div>
        <div class="quota-windows">
          <div v-for="window in item.current?.windows" :key="window.id" class="quota-row">
            <div class="quota-line"><strong>{{ window.model ? window.model + (window.kind === 'model' ? '' : ' · ' + windowLabels[window.kind]) : windowLabels[window.kind] }}</strong><span>{{ pct(window.used) }} usado · {{ pct(100 - window.used) }} restante</span></div>
            <div class="meter" :data-level="windowStatus(window, item)" role="meter" :aria-label="window.model || windowLabels[window.kind]" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="window.used"><span :style="{ width: window.used + '%' }"></span></div>
            <div class="sub">Reinicio {{ stamp(window.resetsAt) }} · {{ remaining(window.resetsAt) }}</div>
          </div>
          <p v-if="!item.current?.windows.length" class="muted">{{ item.current?.issue ?? 'Consultando la fuente de cuota…' }}</p>
        </div>
        <div class="quota-meta">
          <span>{{ item.current?.auth === 'authenticated' ? 'Sesión iniciada' : item.current?.auth === 'signedOut' ? 'Sesión cerrada' : 'Sesión sin confirmar' }}</span>
          <span v-if="item.current?.creditHold">Asignación bloqueada · actividad de créditos detectada</span>
          <span v-else-if="item.current?.includedAvailable === false">Asignación bloqueada · cuota incluida agotada</span>
          <span v-else-if="item.current?.paidFallback === 'enabled'">{{ item.limits.allowCreditRisk ? 'Créditos disponibles · riesgo autorizado' : 'Asignación bloqueada · créditos disponibles' }}</span>
          <span v-else-if="item.current?.paidFallback === 'unknown'">Asignación bloqueada · créditos sin confirmar</span>
          <span v-if="item.current?.creditBalance !== undefined">Saldo observado · {{ item.current.creditBalance }} créditos</span>
          <span v-if="item.current?.issue && item.current.windows.length" role="status">⚠ {{ item.current.issue }}</span>
          <span>{{ item.current?.source ?? 'Fuente pendiente' }} · {{ stamp(item.current?.observedAt) }}</span>
        </div>
        <div class="usage-actions">
          <button class="quiet" :disabled="refreshing === rowId(item)" @click="refresh(rowId(item))">{{ refreshing === rowId(item) ? 'Actualizando…' : 'Actualizar' }}</button>
          <button class="quiet" :aria-label="'Editar límites de ' + names[item.provider] + (item.profile && rowId(item) !== item.provider ? ' · ' + item.profile.name : '')" @click="emit('editLimits', rowId(item))">Editar límites</button>
          <button class="quiet" :aria-pressed="chosen === rowId(item)" @click="chosen = chosen === rowId(item) ? undefined : rowId(item)">Historial de cuota</button>
        </div>
      </article>
    </div>
    <div v-if="row" class="panel chart-section">
      <div class="section-title"><h3>{{ names[row.provider] }} · Consumo observado</h3><select v-model="period" aria-label="Período del historial"><option value="five">Últimas 5 horas</option><option value="week">Últimos 7 días</option></select></div>
      <p v-if="historyError" class="muted">No se pudo cargar el historial.</p>
      <p v-else-if="!samples.length" class="muted">Todavía no hay snapshots para esta cuenta.</p>
      <div v-else class="chart-grid">
        <article v-for="window in timelines" :key="window.id">
          <strong>{{ window.model || windowLabels[window.kind] }}</strong>
          <svg viewBox="0 0 400 86" role="img" :aria-label="'Historial de ' + window.id"><path d="M0 4 H400 M0 44 H400 M0 84 H400" class="gridline" /><polyline v-if="window.points.length > 1" :points="plotted(window.points)" class="trend" /><circle v-if="window.points.length === 1" cx="396" :cy="84 - window.points[0].used * 0.8" r="3" class="sample" /></svg>
          <span class="sub" v-if="row.rates.find(rate => rate.id === window.id)?.perHour != null">
            {{ row.rates.find(rate => rate.id === window.id)?.perHour?.toFixed(2) }} pp/h observados
            <template v-if="(row.rates.find(rate => rate.id === window.id)?.perHour ?? 0) > 0"> · Agotamiento estimado en {{ Math.round((100 - window.used) / (row.rates.find(rate => rate.id === window.id)?.perHour ?? 1)) }} h al mismo ritmo</template>
          </span>
        </article>
      </div>
    </div>
  </section>
</template>
