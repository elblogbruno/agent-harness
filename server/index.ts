import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'
import { mkdir, readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { WebSocketServer, WebSocket } from 'ws'
import { providerOf, record, string } from './actions.ts'
import { Engine } from './engine.ts'
import { inspectRepo } from './git.ts'
import { limitsFor, limitsKey, observedRate, usageState } from './scheduler.ts'
import { profileLogin } from './profiles.ts'
import { openStore } from './store.ts'
import { providers } from '../src/types.ts'
import { UsageMonitor } from './usage.ts'
import { redact } from './process.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
const directory = resolve(process.env.HARNESS_DATA_DIR ?? join(root, '.harness'))
const port = Number(process.env.HARNESS_PORT ?? 4317)
const address = '127.0.0.1'
const host = address + ':' + port
const origin = 'http://' + host
const store = openStore(directory)
const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 })
let publication: ReturnType<typeof setTimeout> | undefined
let saveTimer: ReturnType<typeof setTimeout> | undefined
const monitor = new UsageMonitor(root, store.data.history, changed,
  store.data.profiles ??= [], directory, store.data.creditHolds ??= {})
const engine = new Engine(store.data, directory, monitor, changed)
engine.onStream = publishSoon

function snapshot() {
  return {
    usage: monitor.entries().map(profile => {
      const { id, provider } = profile
      const current = monitor.current[id]
      return { provider, profile, settingsKey: limitsKey(current, provider, id),
        login: id !== provider ? profileLogin(directory, profile) : undefined,
        current, state: usageState(current), limits: limitsFor(store.data.settings, current, provider, id),
        rates: current?.windows.map(w => ({ id: w.id, perHour: observedRate(store.data.history, current, w) })) ?? [] }
    }),
    runs: store.data.runs.map(({ logs: _logs, sessions: _sessions, verificationCommand: _command, ...run }) => run),
    repositories: store.data.repositories, verifyingRunId: engine.verifyingRunId
  }
}
function publishSoon() {
  if (publication) return
  publication = setTimeout(() => {
    publication = undefined
    if (!sockets.clients.size) return
    const data = JSON.stringify(snapshot())
    for (const socket of sockets.clients) {
      if (socket.readyState === WebSocket.OPEN && socket.bufferedAmount < 3_000_000) socket.send(data)
    }
  }, 250)
}

function changed() {
  publishSoon()
  if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = undefined; store.save() }, 150)
}

function send(res: ServerResponse, value: unknown, code = 200) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff' })
  res.end(JSON.stringify(value))
}
async function body(req: IncomingMessage) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new Error('Se requiere JSON')
  let text = ''
  for await (const chunk of req) {
    text += chunk
    if (text.length > 128_000) throw new Error('Solicitud demasiado grande')
  }
  return record(JSON.parse(text))
}

async function route(req: IncomingMessage, res: ServerResponse, url: URL) {
  try {
    const path = url.pathname
    if (req.method === 'GET' && path === '/api/state') return send(res, snapshot())
    if (req.method === 'GET' && path === '/api/usage-history') {
      const key = url.searchParams.get('key')
      const hours = url.searchParams.get('window') === 'week' ? 24 * 7 : 5
      const since = Date.now() - hours * 3600_000
      return send(res, store.data.history.filter(item => item.key === key && (item.observedAt ?? 0) >= since))
    }
    if (req.method === 'GET' && path === '/api/repository') {
      const path = url.searchParams.get('path')
      if (!path) throw new Error('Indica una ruta local')
      const repo = await inspectRepo(path)
      return send(res, repo)
    }
    if (req.method === 'POST' && path === '/api/runs') {
      const input = await body(req)
      const run = await engine.start({
        repo: string(input.repo, 800), objective: string(input.objective, 12_000), mode: input.mode as never,
        supervisor: input.supervisor as never, maxMinutes: input.maxMinutes as number, maxTurns: input.maxTurns as number,
        maxParallel: input.maxParallel as number, autoResume: input.autoResume === true, allowScripts: input.allowScripts !== false,
        verificationCommand: input.verificationCommand,
        extraRepos: input.extraRepos
      })
      return send(res, { id: run.id })
    }
    if (req.method === 'POST' && path === '/api/limits') {
      const input = await body(req)
      engine.saveLimits(string(input.key, 100), record(input.values))
      return send(res, { ok: true })
    }
    if (req.method === 'POST' && path === '/api/profiles') {
      const input = await body(req)
      const provider = providerOf(input.provider)
      const name = string(input.name, 50)
      if (!provider || !name || monitor.profiles.length >= 12) throw new Error('Indica un proveedor y un nombre. Máximo 12 perfiles adicionales.')
      if (monitor.profiles.some(profile => profile.provider === provider && profile.name.toLowerCase() === name.toLowerCase())) {
        throw new Error('Ya existe un perfil con ese nombre para el proveedor')
      }
      const profile = { id: randomUUID(), provider, name }
      await mkdir(join(directory, 'profiles', profile.id), { recursive: true, mode: 0o700 })
      monitor.profiles.push(profile)
      changed()
      return send(res, { profile, login: profileLogin(directory, profile) })
    }
    if (req.method === 'POST' && path === '/api/profiles/check') {
      const input = await body(req)
      const profile = monitor.entries().find(p => p.id === input.id)
      if (!profile) throw new Error('Perfil desconocido')
      await monitor.read(profile.provider, profile.id, true, true)
      if (input.clearHold === true) monitor.clearCreditHold(profile.id)
      return send(res, { ok: true })
    }
    const match = /^\/api\/runs\/([\da-f-]+)\/(changes|logs|usage|control|verify)$/.exec(path)
    const run = match && store.data.runs.find(r => r.id === match[1])
    if (run && req.method === 'GET' && match?.[2] === 'changes') return send(res, await engine.changes(run, url.searchParams.get('repository') ?? 'main'))
    if (run && req.method === 'GET' && match?.[2] === 'logs') return send(res, run.logs)
    if (run && req.method === 'POST' && match?.[2] === 'verify') {
      const input = await body(req)
      void engine.runVerification(run, input.commands === undefined ? undefined : record(input.commands)).catch(() => {})
      return send(res, { ok: true }, 202)
    }
    if (run && req.method === 'GET' && match?.[2] === 'usage') {
      return send(res, providers.map(provider => {
        const samples = store.data.history.filter(s => s.provider === provider && s.observedAt &&
          s.observedAt >= run.createdAt && s.observedAt <= (run.endedAt ?? Date.now()))
        const first = samples[0]
        const last = samples.at(-1)
        const windows = first && last && first !== last && first.key === last.key ? last.windows.flatMap(w => {
          const before = w.resetsAt && first.windows.find(previous => previous.id === w.id && previous.resetsAt === w.resetsAt)
          return before ? [{ id: w.id, delta: w.used - before.used }] : []
        }) : []
        return { provider, windows, turns: run.turns[provider] ?? 0 }
      }))
    }
    if (run && req.method === 'POST' && match?.[2] === 'control') {
      const input = await body(req)
      engine.control(run, string(input.action, 40), string(input.value, 12_000), input.minutes, input.extraTurns)
      return send(res, { ok: true })
    }
    send(res, { error: 'Ruta no encontrada' }, 404)
  } catch (error) {
    send(res, { error: redact(error instanceof Error ? error.message : 'La solicitud falló') }, 400)
  }
}

const server = createServer((req, res) => {
  if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin) ||
    req.headers['sec-fetch-site'] === 'cross-site' || (req.method === 'POST' && req.headers.origin !== origin)) {
    return send(res, { error: 'Origen inválido' }, 403)
  }
  let url: URL
  let pathname: string
  try { url = new URL(req.url ?? '/', origin); pathname = decodeURIComponent(url.pathname) }
  catch { return send(res, { error: 'Ruta inválida' }, 400) }
  if (url.pathname.startsWith('/api/')) return void route(req, res, url)
  if (url.pathname === '/favicon.ico') { res.writeHead(204); return res.end() }
  const contentType = pathname === '/' || pathname === '/index.html' ? 'text/html; charset=utf-8'
    : /^\/assets\/[\w-]+\.js$/.test(pathname) ? 'text/javascript; charset=utf-8'
    : /^\/assets\/[\w-]+\.css$/.test(pathname) ? 'text/css; charset=utf-8' : undefined
  if (!contentType) return send(res, { error: 'Ruta no encontrada' }, 404)
  const file = join(root, 'dist', pathname === '/' ? 'index.html' : pathname.slice(1))
  void readFile(file).then(data => {
    res.writeHead(200, { 'Content-Type': contentType, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://" + host + "; frame-ancestors 'none'" })
    res.end(data)
  }, () => send(res, { error: 'Frontend no encontrado. Ejecuta npm run dev.' }, 404))
})

server.on('upgrade', (req, socket, header) => {
  if (req.url !== '/ws' || req.headers.origin !== origin || req.headers.host !== host) return socket.destroy()
  sockets.handleUpgrade(req, socket, header, client => {
    client.on('error', () => {})
    client.send(JSON.stringify(snapshot()))
  })
})
server.listen(port, address, () => {
  console.log('Agent Harness · ' + origin)
  void monitor.refresh().then(() => engine.tick())
})
const refresh = setInterval(() => void monitor.refresh().then(() => engine.tick()), 60_000)
const tick = setInterval(() => void engine.tick(), 2500)
function shutdown() {
  engine.stopVerification()
  clearInterval(refresh)
  clearInterval(tick)
  for (const run of store.data.runs) if (run.status === 'running') engine.control(run, 'pause')
  store.save()
  for (const client of sockets.clients) client.terminate()
  server.close()
  setTimeout(() => process.exit(), 1800).unref()
}
process.once('SIGTERM', shutdown)
process.once('SIGINT', shutdown)
