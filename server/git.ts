import { mkdir, realpath, lstat, writeFile, unlink, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { capture, redact } from './process.ts'
import type { RepositoryCheckout, Run, Task, Verification } from '../src/types.ts'

const signed = ['-c', 'core.hooksPath=.git/disabled-hooks', '-c', 'user.name=Agent Harness',
  '-c', 'user.email=agent-harness@localhost', '-c', 'commit.gpgSign=false', '-c', 'rerere.enabled=false',
  '-c', 'core.fsmonitor=false']
const git = (cwd: string, args: string[], requireSuccess = true) =>
  capture('git', [...signed, ...args], cwd, { timeout: 40_000 }).then(result => {
    if (requireSuccess && result.code !== 0) throw new Error(redact(result.stderr.trim().slice(0, 1600)) || 'Git falló')
    return result
  })

export async function inspectRepo(candidate: string) {
  const cwd = await realpath(resolve(candidate))
  const repo = (await git(cwd, ['rev-parse', '--show-toplevel'])).stdout.trim()
  const [branch, base, status, common] = await Promise.all([
    git(repo, ['branch', '--show-current']), git(repo, ['rev-parse', 'HEAD']),
    git(repo, ['status', '--porcelain', '--untracked-files=normal']),
    git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  ])
  return { repo, branch: branch.stdout.trim() || '(detached)', base: base.stdout.trim(), dirty: Boolean(status.stdout.trim()),
    commonDir: await realpath(common.stdout.trim()) }
}

export async function createWorktree(run: Pick<Run, 'id' | 'repo'>, path: string, suffix: string, base: string) {
  const branch = 'harness/' + run.id + '/' + suffix
  if (await lstat(path).then(stat => stat.isDirectory() && !stat.isSymbolicLink(), () => false)) {
    const [present, owner] = await Promise.all([git(path, ['branch', '--show-current'], false),
      git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir'], false)])
    const source = await git(run.repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    if (present.code === 0 && owner.code === 0 && present.stdout.trim() === branch && owner.stdout === source.stdout) return
    throw new Error('La ruta de worktree ya está ocupada')
  }
  await mkdir(dirname(path), { recursive: true })
  await git(run.repo, ['worktree', 'add', '-b', branch, path, base])
}

export async function head(cwd: string) { return (await git(cwd, ['rev-parse', 'HEAD'])).stdout.trim() }
export async function trackedChanges(cwd: string) {
  return Boolean((await git(cwd, ['status', '--porcelain', '--untracked-files=no'])).stdout.trim())
}

const testScripts = ['test', 'typecheck', 'check', 'lint', 'build']
const projectPath = (path: string) => /^[\w.-]+(?:\/[\w.-]+)*$/.test(path) &&
  path.split('/').every(part => part !== '.' && part !== '..' && part.toLowerCase() !== '.git')

export function verificationScript(command: string[]) {
  const [manager, ...args] = command
  if (manager !== 'npm' && manager !== 'pnpm') return
  if (args.length === 2 && args[0] === 'run' && testScripts.includes(args[1])) return { manager, path: '', script: args[1] }
  if (manager === 'pnpm' && args.length === 4 && args[0] === '--dir' && projectPath(args[1]) &&
    args[2] === 'run' && testScripts.includes(args[3])) return { manager, path: args[1], script: args[3] }
}

export async function verificationDiagnostic(run: RepositoryCheckout, [command, action, ...args]: string[]) {
  if (command !== 'git') return
  const separator = args.indexOf('--')
  if (separator < 0 || args.length <= separator + 1 || !args.slice(separator + 1).every(projectPath)) return
  const options = args.slice(0, separator).join(' ')
  if (action === 'diff' && options === 'HEAD') {
    return git(run.integration, ['--no-pager', '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', ...args], false)
  }
  if (action === 'log' && /^-n [1-9] --oneline$/.test(options) && args[0] === '-n' &&
    /^[1-9]$/.test(args[1]) && args[2] === '--oneline' && separator === 3) {
    return git(run.integration, ['--no-pager', '--literal-pathspecs', 'log', '--no-show-signature', ...args], false)
  }
}

export interface Edit { path: string; content: string | null }
export async function applyEdits(root: string, edits: Edit[]) {
  const destinations = new Set<string>()
  for (const edit of edits) {
    const parts = edit.path.split('/')
    if (parts.some(part => !/^[\p{L}\p{N} _.-]+$/u.test(part) ||
      part === '.' || part === '..' || part.endsWith('.') || part.endsWith(' ') ||
      ['.git', '.gitmodules'].includes(part.toLowerCase()) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw new Error('Ruta de edición inválida')
    const key = edit.path.toLowerCase()
    if ([...destinations].some(other => other === key || other.startsWith(key + '/') || key.startsWith(other + '/'))) {
      throw new Error('Las rutas de edición se superponen')
    }
    destinations.add(key)
    let path = root
    for (const [index, part] of parts.entries()) {
      path = join(path, part)
      const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined
        throw error
      })
      const leaf = index === parts.length - 1
      if (entry && (entry.isSymbolicLink() || (leaf ? !entry.isFile() : !entry.isDirectory()))) {
        throw new Error('La edición atraviesa un enlace o un tipo de archivo no válido')
      }
      if (leaf && !entry && edit.content === null) throw new Error('El archivo que se intenta borrar no existe')
    }
  }
  for (const edit of edits) {
    const file = join(root, edit.path)
    if (edit.content === null) await unlink(file)
    else {
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, edit.content, 'utf8')
    }
  }
}

export async function checkpoint(task: Task) {
  if (!task.worktree || !(await git(task.worktree, ['status', '--porcelain=v1', '--untracked-files=all'])).stdout) return
  await git(task.worktree, ['add', '--all'])
  const staged = await git(task.worktree, ['diff', '--cached', '--quiet'], false)
  if (staged.code === 0) return
  await git(task.worktree, ['commit', '-m', 'Harness: ' + task.title])
  task.commit = await head(task.worktree)
  task.files = (await git(task.worktree, ['show', '--format=', '--name-only', task.commit])).stdout.trim().split('\n').filter(Boolean)
  task.diff = redact((await git(task.worktree, ['show', '--format=', '--no-ext-diff', task.commit])).stdout).slice(0, 40_000)
}

export async function integrate(run: RepositoryCheckout, task: Task) {
  if (!task.commit || task.integrated) return true
  const messages = await git(run.integration, ['log', '--format=%B', run.base + '..HEAD'])
  if (messages.stdout.includes('(cherry picked from commit ' + task.commit + ')')) {
    task.integrated = true
    return true
  }
  const result = await git(run.integration, ['cherry-pick', '-x', task.commit], false)
  if (result.code !== 0) {
    await git(run.integration, ['cherry-pick', '--abort'], false)
    return false
  }
  task.integrated = true
  return true
}

export async function diff(run: RepositoryCheckout) {
  const result = await git(run.integration, ['diff', '--no-ext-diff', run.base, 'HEAD'])
  const log = await git(run.integration, ['log', '--format=%h %s', run.base + '..HEAD'])
  return { diff: redact(result.stdout).slice(0, 120_000), commits: redact(log.stdout).slice(0, 20_000) }
}

export async function verify(run: RepositoryCheckout, commands: string[][], automatic: string[][], allowPackageScripts: boolean, signal: AbortSignal): Promise<Verification[]> {
  const check = await git(run.integration, ['diff', '--check', run.base, 'HEAD'], false)
  const evidence = [{ name: 'git diff --check', ok: check.code === 0, output: redact(check.stdout + check.stderr).slice(0, 6000) }]
  for (const [executable, ...args] of commands) {
    if (signal.aborted) break
    const result = await capture(executable, args, run.integration, { signal, timeout: 5 * 60_000 })
    evidence.push({ name: 'Verificación autorizada · ' + redact([executable, ...args].join(' ')).slice(0, 240),
      ok: result.code === 0, output: ('Código de salida ' + result.code + '\n' + redact(result.stdout + result.stderr).slice(-5900)) })
  }
  const baselineScripts = allowPackageScripts ? testScripts.map(script => ['npm', 'run', script]) : []
  const root = await realpath(run.integration)
  const manifests = new Map<string, { baseline?: Record<string, string>; current?: Record<string, string> }>()
  const scripts = (text: string) => {
    try { return JSON.parse(text)?.scripts as Record<string, string> | undefined } catch { return undefined }
  }
  for (const entry of [...baselineScripts, ...automatic.filter(command => !baselineScripts.some(entry => JSON.stringify(entry) === JSON.stringify(command)))]) {
    if (signal.aborted) break
    const target = verificationScript(entry)
    if (!target) continue
    const { manager, path, script } = target
    const name = entry.join(' ')
    const cwd = join(root, path)
    if (!manifests.has(path)) {
      const manifestPath = path ? path + '/package.json' : 'package.json'
      const baseline = await git(run.integration, ['show', run.base + ':' + manifestPath], false)
      const manifest = join(cwd, 'package.json')
      const current = await realpath(manifest).catch(() => undefined) === manifest ?
        await readFile(manifest, 'utf8').catch(() => '') : ''
      manifests.set(path, { baseline: scripts(baseline.stdout), current: scripts(current) })
    }
    const { baseline, current } = manifests.get(path)!
    if (typeof baseline?.[script] !== 'string') {
      if (automatic.some(command => JSON.stringify(command) === JSON.stringify(entry))) {
        evidence.push({ name, ok: false, output: 'El script no existe en el commit de partida.' })
      }
      continue
    }
    if (current?.[script] !== baseline[script]) {
      evidence.push({ name, ok: false, output: 'El script o su directorio cambió respecto al commit de partida.' })
      continue
    }
    const result = await capture(manager, ['--ignore-scripts', 'run', script], cwd, { signal, timeout: 5 * 60_000 })
    evidence.push({ name, ok: result.code === 0, output: redact(result.stdout + result.stderr).slice(-6000) })
  }
  return evidence
}
