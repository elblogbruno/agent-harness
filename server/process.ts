import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type { Provider } from '../src/types.ts'

interface Command { file: string; args: string[] }
const packages: Record<string, string> = { codex: '@openai/codex', npm: 'npm', claude: '@anthropic-ai/claude-code', pnpm: 'pnpm' }

export const safeEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(ANTHROPIC_|CLAUDE_CODE_USE_|OPENAI_|CODEX_API_|GOOGLE_(API_KEY|GENAI_|CLOUD_PROJECT|CLOUD_LOCATION|APPLICATION_CREDENTIALS)|GCLOUD_PROJECT|GEMINI_(API_KEY|MODEL|CLI_SYSTEM_SETTINGS_PATH|CLI_SYSTEM_DEFAULTS_PATH)|GIT_)/i.test(key)
))

export function command(name: string): Command | undefined {
  const directories = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)
  for (const directory of directories) {
    const file = join(directory, process.platform === 'win32' ? name + '.exe' : name)
    if (existsSync(file)) return { file, args: [] }
    if (process.platform !== 'win32' || !packages[name] || !existsSync(join(directory, name + '.cmd'))) continue
    for (const modules of [join(directory, 'node_modules'), join(dirname(directory), 'node_modules')]) {
      try {
        const root = join(modules, packages[name])
        const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
        const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.[name]
        if (typeof bin === 'string' && existsSync(resolve(root, bin))) {
          return { file: process.execPath, args: [resolve(root, bin)] }
        }
      } catch { /* Try the next executable on PATH. */ }
    }
  }
}

export function cli(provider: Provider) { return command(provider) }

export function redact(value: string) {
  return value
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\b(?:sk-(?:ant-|proj-)?|gh[pousr]_|AIza|ya29\.|1\/\/)[\w./-]{12,}/g, '[redacted]')
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, '[redacted]')
    .replace(/\b(?:Bearer|Basic)\s+[^\s"',;]+/gi, '[redacted]')
    .replace(/((?:access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|cookie|password|secret|sessionKey)["']?\s*[:=]\s*["']?)[^\s"',;}\]]+/gi, '$1[redacted]')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '[redacted]')
}

export function start(executable: Command, args: string[], cwd: string, env: NodeJS.ProcessEnv = {}) {
  return spawn(executable.file, [...executable.args, ...args], {
    cwd, env: { ...safeEnv, ...env }, windowsHide: true, detached: process.platform !== 'win32', stdio: 'pipe'
  })
}

export type Child = ReturnType<typeof start>
export function terminate(child: Child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    const taskkill = join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'taskkill.exe')
    spawn(taskkill, ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      .on('error', () => child.kill())
      .on('exit', code => { if (code !== 0) child.kill() })
    return
  }
  const pid = child.pid
  try { process.kill(-pid, 'SIGTERM') } catch { return }
  setTimeout(() => { try { process.kill(-pid, 'SIGKILL') } catch { /* Process group exited. */ } }, 750).unref()
}

interface CaptureOptions {
  env?: NodeJS.ProcessEnv
  input?: string
  timeout?: number
  signal?: AbortSignal
  onLine?: (line: string, stream: 'stdout' | 'stderr') => void
}
export function capture(name: string, args: string[], cwd: string, options: CaptureOptions = {}) {
  const executable = isAbsolute(name) ? { file: name, args: [] } : command(name)
  if (!executable) return Promise.resolve({ code: -1, stdout: '', stderr: name + ' unavailable' })
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolveResult) => {
    const child = start(executable, args, cwd, options.env)
    const output = { stdout: '', stderr: '' }
    const abort = () => terminate(child)
    const timer = setTimeout(abort, options.timeout ?? 15_000)
    options.signal?.addEventListener('abort', abort, { once: true })
    if (options.signal?.aborted) abort()
    for (const stream of ['stdout', 'stderr'] as const) {
      child[stream].setEncoding('utf8')
      child[stream].on('data', (data: string) => {
        output[stream] = (output[stream] + data).slice(0, 2_000_000)
      })
      if (options.onLine) createInterface({ input: child[stream] }).on('line', line => options.onLine?.(line, stream))
    }
    child.stdin.on('error', () => {})
    child.stdin.end(options.input)
    child.on('error', () => { output.stderr ||= 'Could not launch ' + name })
    child.on('close', code => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', abort)
      resolveResult({ ...output, code: code ?? -1 })
    })
  })
}
