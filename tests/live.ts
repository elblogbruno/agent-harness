// Live subscription test. The production scheduler still enforces quota and billing restrictions.
import { strict as assert } from 'node:assert'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolve } from 'node:path'
import { Engine } from '../server/engine.ts'
import { capture } from '../server/process.ts'
import { openStore } from '../server/store.ts'
import { UsageMonitor } from '../server/usage.ts'
import { admission, limitsFor } from '../server/scheduler.ts'

const root = resolve('.harness', 'live')
await mkdir(root, { recursive: true })
const test = await mkdtemp(join(root, 'run-'))
const repo = join(test, 'repo')
await mkdir(repo)
const git = async (...args: string[]) => {
  const result = await capture('git', args, repo)
  assert.equal(result.code, 0, result.stderr)
  return result.stdout.trim()
}
await git('init', '-b', 'main')
await writeFile(join(repo, '.gitattributes'), '*.txt text eol=lf\n')
await writeFile(join(repo, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }))
await writeFile(join(repo, 'math.mjs'), 'export const double = n => n + n\n')
await writeFile(join(repo, 'math.test.mjs'), "import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs'; import { double } from './math.mjs'; assert.equal(double(2),4); for (const f of ['aaa.txt','bbb.txt']) assert.equal(readFileSync(f,'utf8'), 'ok\\n');\n")
await git('add', '--all')
await git('-c', 'user.name=Harness Test', '-c', 'user.email=test@localhost', 'commit', '-m', 'fixture')
const before = await git('rev-parse', 'HEAD')
await writeFile(join(repo, 'dirty.txt'), 'unchanged')
const directory = join(test, 'data')
const store = openStore(directory)
const monitor = new UsageMonitor(process.cwd(), store.data.history, store.save)
const snapshots = await monitor.refresh()
const budget = { turns: {}, iterations: 0, maxTurns: 16, maxParallel: 3 }
const eligible = snapshots.filter(s => admission(s.provider, s, limitsFor(store.data.settings, s, s.provider), budget,
  store.data.history, { active: 0, totalActive: 0 }).ok)
console.log('Quotas:', snapshots.map(s => s.provider + '=' + s.windows.length + '/' + s.paidFallback).join(' '))
console.log('Eligible:', eligible.map(s => s.provider).join(', ') || 'none')
if (eligible.length === 0) process.exit(2)
const engine = new Engine(store.data, directory, monitor, store.save)
const run = await engine.start({ repo, supervisor: eligible[0].provider, mode: 'Collaborative',
  objective: 'Smoke test in this tiny fixture. Create two independent work tasks: add aaa.txt and bbb.txt with exactly ok followed by a newline. ' +
    'Use two different eligible providers when possible. Each implementer should send the other a coordination message using send_message once. ' +
    'The system adds cross-reviews and runs npm test automatically. Create only the two work tasks and rely on this evidence. Close once both cross-reviews and npm test pass. Keep changes limited to these two files. Only assign agents marked eligible.',
  maxMinutes: 6, maxTurns: 14, maxParallel: 3, autoResume: false, allowScripts: true })
let cursor = 0
const timer = setInterval(() => void engine.tick(), 1500)
while (engine.running.size) {
  await new Promise(r => setTimeout(r, 750))
  for (const event of run.events.slice(cursor)) console.log(event.type, event.from + '→' + event.to, event.task ?? '-')
  cursor = run.events.length
}
clearInterval(timer)
assert.equal(await git('rev-parse', 'HEAD'), before)
assert.equal(await readFile(join(repo, 'dirty.txt'), 'utf8'), 'unchanged')
console.log(JSON.stringify({ status: run.status, participants: Object.keys(run.turns),
  delivered: run.events.filter(e => e.type === 'delivery').length,
  integrated: run.tasks.filter(t => t.integrated).length, reviews: run.tasks.filter(t => t.kind === 'review' && t.state === 'done').length,
  evidence: run.evidence.map(e => [e.name, e.ok]), id: run.id }))
console.log('Evidence file:', join(directory, 'state.json'))
if (run.status !== 'completed' || eligible.length < 3) process.exitCode = 2
