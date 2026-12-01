import { capture, redact } from './process.ts'
import { isAbsolute, relative, resolve } from 'node:path'
import type { Provider, StreamStep } from '../src/types.ts'

type WireEvent = Record<string, any>
export interface TurnOptions {
  provider: Provider
  cwd: string
  readDirectories?: string[]
  env?: NodeJS.ProcessEnv
  prompt: string
  session?: string
  model?: string
  signal: AbortSignal
  update: (data: { session?: string; model?: string; log?: string; activity?: string; activityKey?: string; step?: StreamStep }) => void
}
export interface AgentAdapter {
  run(options: TurnOptions): Promise<{ response: string; ok: boolean; quota: boolean }>
}

const codexBase = ['--sandbox', 'read-only', '--ask-for-approval', 'never', '-c', 'model_provider="openai"']
const agySettings = JSON.stringify({ useG1Credits: false, permissions: {
  deny: ['command(*)', 'write_file(*)', 'read_url(*)', 'mcp(*)']
} })
export const adapters: Record<Provider, AgentAdapter> = {
  claude: { run: options => turn(options, ['--print', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--tools', 'Read,Glob,Grep', '--permission-mode', 'default', '--setting-sources', '',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    ...(options.readDirectories ?? []).flatMap(path => ['--add-dir', path]),
    ...(options.session ? ['--resume', options.session] : []), ...(options.model ? ['--model', options.model] : [])]) },
  codex: { run: options => turn(options, [...codexBase,
    ...(options.env?.CODEX_HOME ? ['-c', 'cli_auth_credentials_store="file"'] : []), 'exec', ...(options.session ? ['resume'] : []),
    '--ignore-user-config', '--json', ...(options.model ? ['--model', options.model] : []), ...(options.session ? [options.session] : []), '-']) },
  agy: { run: options => turn(options, ['--input-format', 'stream-json', '--output-format', 'stream-json',
    '--sandbox', '--disable-slash-commands', '--settings', agySettings,
    ...(options.readDirectories ?? []).flatMap(path => ['--add-dir', path]),
    ...(options.session ? ['--resume', options.session] : []), ...(options.model ? ['--model', options.model] : [])]) }
}

function json(line: string): WireEvent | undefined {
  try { return JSON.parse(line) ?? undefined } catch { return undefined }
}

// Descriptions use event types only. Tool arguments and streamed text can contain sensitive data.
export function describeActivity(provider: Provider, event: WireEvent): string | undefined {
  if (provider === 'codex') {
    if (event.type === 'thread.started') return 'Sesión iniciada'
    if (event.type === 'item.started' || event.type === 'item.updated') {
      if (event.item?.type === 'command_execution') return 'Ejecutando un comando de inspección'
      if (event.item?.type === 'reasoning') return 'Analizando la tarea'
    }
    if (event.type === 'item.completed' && event.item?.type === 'command_execution') {
      return event.item.exit_code === 0 ? 'Terminó el comando de inspección' : 'El comando de inspección terminó con un error'
    }
    if (event.type === 'item.completed' && event.item?.type === 'agent_message') return 'Respuesta recibida'
  }
  if (provider === 'claude') {
    if (event.type === 'system' && event.subtype === 'init') return 'Sesión iniciada'
    const block = event.type === 'stream_event' ? event.event?.content_block : event.message?.content?.find?.((value: WireEvent) => value?.type === 'tool_use')
    if (block?.type === 'tool_use') {
      if (block.name === 'Read') return 'Leyendo un archivo'
      if (block.name === 'Glob') return 'Buscando archivos'
      if (block.name === 'Grep') return 'Buscando en el código'
      return 'Usando una herramienta'
    }
    if (event.event?.delta?.type === 'text_delta') return 'Preparando la respuesta'
    if (event.type === 'result' && event.subtype === 'success') return 'Respuesta recibida'
  }
  if (provider === 'agy') {
    if (event.event === 'init') return 'Sesión iniciada'
    if (event.event === 'result' && event.result?.status === 'SUCCESS') return 'Respuesta recibida'
    if (event.event === 'step_update') {
      const step = event.step_update
      if (step?.step_type === 'agent_response') return 'Preparando la respuesta'
      if (step?.tool_info) return step.state === 'DONE' ? 'Terminó de usar una herramienta' : 'Usando una herramienta'
    }
  }
}

function workspacePath(cwd: string, value: unknown) {
  if (typeof value !== 'string' || !value || value.includes('\0')) return
  const path = relative(cwd, resolve(cwd, value)).replaceAll('\\', '/')
  if (!path || path === '..' || path.startsWith('../') || isAbsolute(path)) return
  if (!/^[\p{L}\p{N} _./()@+-]+$/u.test(path)) return
  return redact(path).slice(0, 180)
}

function inspectionCommand(command: unknown) {
  if (typeof command !== 'string') return
  // Keep recognized command names. Flags, arguments, embedded shell commands and output may hold secrets.
  return command.match(/(?:^|[\s"'\\/])\b(git (?:status|diff|log|show|ls-files|rev-parse)|rg|grep|Get-Content|Get-ChildItem|cat|find|ls)(?=$|[\s"'])/i)?.[1]
}

export function streamSteps(provider: Provider, event: WireEvent, cwd: string) {
  type Projected = { activity: string; activityKey?: string; step: StreamStep }
  const tool = (block: WireEvent): Projected | undefined => {
    if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') return {
      activity: 'Herramienta', activityKey: block.tool_use_id, step: { kind: 'tool', state: block.is_error ? 'failed' : 'done' }
    }
    if (block.type !== 'tool_use' || typeof block.id !== 'string') return
    const read = block.name === 'Read'
    const search = block.name === 'Glob' || block.name === 'Grep'
    return { activity: read ? 'Lee un archivo' : search ? 'Busca en el proyecto' : 'Usa una herramienta', activityKey: block.id,
      step: { kind: read ? 'file' : search ? 'search' : 'tool', state: 'running',
        detail: workspacePath(cwd, block.input?.file_path ?? block.input?.path) } }
  }
  if (provider === 'claude') {
    const blocks = event.type === 'stream_event' ? [event.event?.content_block] : event.message?.content
    if (Array.isArray(blocks)) {
      const steps = blocks.flatMap(block => {
        const projected = block && tool(block)
        return projected ? [projected] : []
      })
      if (steps.length) return steps
    }
  }
  if (provider === 'codex' && event.item?.type === 'command_execution' && typeof event.item.id === 'string' &&
    ['item.started', 'item.updated', 'item.completed'].includes(event.type)) {
    const exit = event.item.exit_code
    const state = event.type !== 'item.completed' ? 'running' : exit === 0 ? 'done' : typeof exit === 'number' ? 'failed' : undefined
    return [{ activity: 'Ejecuta un comando', activityKey: event.item.id, step: {
      kind: 'command', state,
      detail: [inspectionCommand(event.item.command), typeof exit === 'number' ? 'Código de salida ' + exit : undefined].filter(Boolean).join(' · ') || undefined
    } }] satisfies Projected[]
  }
  if (provider === 'agy' && event.event === 'step_update' && event.step_update?.tool_info) {
    const update = event.step_update
    const info = update.tool_info
    const name = String(info.name ?? '').toLowerCase()
    const kind = ['view_file', 'read_file'].includes(name) ? 'file' : ['grep_search', 'find_by_name', 'list_directory'].includes(name)
      ? 'search' : name === 'run_command' ? 'command' : 'tool'
    const activity = { file: 'Lee un archivo', search: 'Busca en el proyecto', command: 'Ejecuta un comando', tool: 'Usa una herramienta' }[kind]
    const params = typeof info.parameters === 'string' ? json(info.parameters) : info.parameters
    return [{ activity, activityKey: Number.isInteger(update.step_index) ? 'tool-' + update.step_index : undefined, step: {
      kind, state: info.error ? 'failed' : update.state === 'DONE' ? 'done' : 'running',
      detail: kind === 'command' ? inspectionCommand(params?.command ?? params?.CommandLine) :
        workspacePath(cwd, params?.path ?? params?.file_path ?? params?.AbsolutePath ?? params?.DirectoryPath)
    } }] satisfies Projected[]
  }
  const activity = describeActivity(provider, event)
  return activity ? [{ activity, step: { kind: activity === 'Sesión iniciada' ? 'session' : 'response' } }] satisfies Projected[] : []
}

async function turn(options: TurnOptions, args: string[]) {
  const { cwd, provider, signal, update } = options
  let response = ''
  let error = false
  let details = ''
  let logLines = 0
  const result = await capture(provider, args, cwd, {
    input: provider === 'agy' ? JSON.stringify({ event: 'user', message: { content: options.prompt } }) + '\n' : options.prompt,
    signal, timeout: 20 * 60_000,
    env: { ...options.env, ...(provider === 'agy' ? { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } : {}) },
    onLine(line, stream) {
      const event = stream === 'stdout' ? json(line) : undefined
      const steps = event ? streamSteps(provider, event, cwd) : []
      const safe = redact(line).slice(0, 2400)
      const secretBearing = event?.role === 'user' || event?.type === 'user' || event?.event === 'user' ||
        (provider === 'claude' && steps.some(value => ['file', 'search', 'tool'].includes(value.step.kind))) ||
        event?.step_update?.step_type === 'user_input' || event?.step_update?.tool_info ||
        ['command_execution', 'mcp_tool_call', 'file_change'].includes(event?.item?.type)
      const log = logLines++ < 400 && safe && !secretBearing ? (stream === 'stderr' ? '[stderr] ' : '') + safe : undefined
      if (log) update({ log })
      for (const step of steps) update(step)
      if (!event) { if (stream === 'stderr') details = (details + ' ' + safe).slice(-6000); return }
      const info = (session: unknown, model: unknown) => update({
        session: typeof session === 'string' && /^[\w-]{1,150}$/.test(session) ? session : undefined,
        model: typeof model === 'string' && /^[\w.-]{1,100}$/.test(model) ? model : undefined
      })
      if (provider === 'codex') {
        if (event.type === 'thread.started') info(event.thread_id, null)
        if (event.type === 'item.completed' && event.item?.type === 'agent_message') response = event.item.text ?? ''
        if (event.type === 'turn.failed' || event.type === 'error') details += ' ' + safe
        if (event.type === 'turn.failed') error = true
      }
      if (provider === 'claude') {
        if (event.type === 'system' && event.subtype === 'init') info(event.session_id, event.model)
        if (event.type === 'result') {
          if (typeof event.result === 'string') response = event.result
          error = Boolean(event.is_error) || event.subtype !== 'success'
          if (error) details += ' ' + safe
        }
        if (event.type === 'rate_limit_event' && event.rate_limit_info?.status === 'rejected') details += ' rate limit'
      }
      if (provider === 'agy') {
        if (event.event === 'init') info(event.conversation_id, event.init?.model)
        if (event.event === 'result') {
          info(event.result?.conversation_id, event.result?.model)
          response = event.result?.response ?? ''
          error = event.result?.status !== 'SUCCESS'
        }
        if (event.event === 'error' || error) details += ' ' + safe
      }
    }
  })
  return {
    response: typeof response === 'string' ? response.slice(0, 250_000) : '',
    ok: result.code === 0 && !error && Boolean(response),
    quota: /quota|rate.limit|too many requests|(?:^|\D)429(?:\D|$)|usage limit|hit your limit/i.test(details)
  }
}
