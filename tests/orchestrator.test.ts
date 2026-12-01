import { strict as assert } from 'node:assert'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { adapters, describeActivity, streamSteps } from '../server/agent.ts'
import { Engine } from '../server/engine.ts'
import { applyEdits } from '../server/git.ts'
import { capture, redact } from '../server/process.ts'
import { admission, candidates, usageState } from '../server/scheduler.ts'
import { defaults, providers } from '../src/types.ts'
import type { Provider, Usage } from '../src/types.ts'
import { UsageMonitor, claudeWindows, codexWindows, agyWindows, creditUseObserved } from '../server/usage.ts'
import { profileEnvironment } from '../server/profiles.ts'
import { openStore } from '../server/store.ts'

const now = Date.now()
test('agent activity uses event types without exposing trace contents', () => {
  assert.equal(describeActivity('claude', { type: 'stream_event', event: { content_block: { type: 'tool_use', name: 'Read', input: 'private' } } }), 'Leyendo un archivo')
  assert.equal(describeActivity('codex', { type: 'item.started', item: { type: 'command_execution', command: 'private' } }), 'Ejecutando un comando de inspección')
  assert.equal(describeActivity('agy', { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'private' } }), 'Preparando la respuesta')
  assert.equal(describeActivity('agy', { event: 'step_update', step_update: { step_type: 'user_input' } }), undefined)
  const cwd = process.cwd()
  const [read] = streamSteps('claude', { type: 'assistant', message: { content: [
    { type: 'tool_use', id: 'read', name: 'Read', input: { file_path: join(cwd, 'src', 'App.vue') } },
    { type: 'tool_use', id: 'outside', name: 'Read', input: { file_path: join(cwd, '..', 'secret') } }
  ] } }, cwd)
  assert.deepEqual(read, { activity: 'Lee un archivo', activityKey: 'read', step: { kind: 'file', state: 'running', detail: 'src/App.vue' } })
  const [result] = streamSteps('claude', { type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: 'read', content: 'secret', is_error: true }
  ] } }, cwd)
  assert.deepEqual(result.step, { kind: 'tool', state: 'failed' })
  const [command] = streamSteps('codex', { type: 'item.completed', item: {
    id: 'item_0', type: 'command_execution', command: 'git status --token private', exit_code: 0, aggregated_output: 'private'
  } }, cwd)
  assert.equal(command.step.detail, 'git status · Código de salida 0')
  const [searched] = streamSteps('agy', { event: 'step_update', step_update: {
    step_index: 4, state: 'DONE', tool_info: { name: 'find_by_name', parameters: { path: join(cwd, 'server') } }
  } }, cwd)
  assert.deepEqual(searched.step, { kind: 'search', state: 'done', detail: 'server' })
})
function snapshot(provider: Provider, used = 20): Usage {
  return { provider, installed: true, auth: 'authenticated', paidFallback: 'disabled', key: provider,
    checkedAt: now, observedAt: now, windows: [{ id: '5h', kind: 'fiveHour', used, resetsAt: now + 600_000 }], source: 'test' }
}

test('parses provider values and never fabricates unavailable windows', () => {
  assert.deepEqual(claudeWindows({ five_hour: { utilization: null }, seven_day: { utilization: 50, resets_at: '2027-01-01T00:00:00Z' } })
    .map(w => [w.kind, w.used]), [['week', 50]])
  assert.equal(codexWindows({ rateLimits: { primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 42 } } })[0].resetsAt, 42_000)
  assert.equal(agyWindows({ groups: [{ name: 'Gemini Models', buckets: [{ name: 'Weekly Limit Remaining', remaining_fraction: .25 }] }] })[0].used, 75)
  assert.equal(agyWindows({ groups: [{ name: 'Gemini Models', buckets: [{ name: 'Weekly Limit Remaining' }] }] }).length, 0)
})

test('scheduler enforces personal reserve, fresh quota, paid credit and actual parallelism', () => {
  const budget = { turns: {}, iterations: 0, maxParallel: 2, maxTurns: 12 }
  const options = { active: 0, totalActive: 0, now }
  const profileAtCap = { ...budget, iterations: 12, maxTurns: 24, profileTurns: { claude: 12 } }
  const sharedBudget = { ...defaults, useRunBudget: true }
  assert.equal(admission('claude', snapshot('claude'), defaults, profileAtCap, [], options).ok, false)
  assert.equal(admission('claude', snapshot('claude'), sharedBudget, profileAtCap, [], options).ok, true)
  assert.equal(admission('claude', snapshot('claude'), sharedBudget, { ...profileAtCap, iterations: 24 }, [], options).ok, false)
  assert.equal(admission('claude', snapshot('claude', 95), sharedBudget, profileAtCap, [], options).ok, false)
  assert.equal(admission('claude', snapshot('claude', 85), defaults, budget, [], options).ok, false)
  assert.equal(admission('claude', snapshot('claude', 25), { ...defaults, reserve: 75 }, budget, [], options).ok, false)
  const twoWindows = snapshot('claude', 22)
  twoWindows.windows.push({ ...twoWindows.windows[0], id: 'week', kind: 'week', used: 49 })
  const legacy = { ...defaults, reserve: 70 }
  assert.equal(admission('claude', twoWindows, legacy, budget, [], options).ok, false)
  const independent = { ...legacy, teamCaps: { fiveHour: 30, week: 70 } }
  assert.equal(admission('claude', twoWindows, independent, budget, [], options).ok, true)
  assert.equal(admission('claude', twoWindows, { ...independent, block: 45 }, budget, [], options).ok, false)
  twoWindows.windows[0].used = 31
  assert.equal(admission('claude', twoWindows, independent, budget, [], options).ok, false)
  assert.equal(admission('claude', { ...snapshot('claude'), paidFallback: 'enabled' }, { ...defaults, additionalSpend: 10 }, budget, [], options).ok, false)
  const paid = { ...snapshot('codex'), paidFallback: 'enabled' as const, includedAvailable: true }
  const consent = { ...defaults, allowCreditRisk: true }
  assert.equal(admission('codex', paid, consent, budget, [], options).ok, true)
  assert.equal(admission('codex', { ...paid, includedAvailable: false }, consent, budget, [], options).ok, false)
  assert.equal(admission('codex', { ...paid, creditHold: true }, consent, budget, [], options).ok, false)
  assert.equal(creditUseObserved({ ...paid, creditBalance: 30 }, { ...paid, creditBalance: 28 }), true)
  assert.equal(creditUseObserved({ ...paid, creditBalance: 30 }, { ...paid, key: 'other', creditBalance: 28 }), false)
  const secondary = { ...snapshot('codex'), profile: 'second', key: 'separate' }
  const profiles = candidates(budget, { preferred: 'codex' }, { codex: paid, second: secondary }, [], { accounts: {} }, [])
  assert.equal(profiles.find(choice => choice.decision.ok)?.profile, 'second')
  assert.equal(candidates(budget, { preferred: 'codex' }, { codex: snapshot('codex'), second: { ...secondary, key: 'codex' } },
    [], { accounts: {} }, ['codex']).some(choice => choice.decision.ok), false)
  assert.equal(profileEnvironment(process.cwd(), { provider: 'codex', id: 'second', name: 'Personal' }).CODEX_HOME, join(process.cwd(), 'profiles', 'second'))
  assert.equal(profileEnvironment(process.cwd(), { provider: 'agy', id: 'third', name: 'Personal' }).USERPROFILE, join(process.cwd(), 'profiles', 'third'))
  assert.equal(admission('claude', snapshot('claude'), defaults, budget, [], { ...options, active: 1 }).ok, false)
  assert.equal(usageState({ ...snapshot('claude'), observedAt: now - 300_000 }), 'Stale')
  const ranked = candidates(budget, { preferred: 'claude' }, { claude: snapshot('claude', 99), codex: snapshot('codex') }, [], { accounts: {} }, [])
  assert.equal(ranked.find(value => value.decision.ok)?.provider, 'codex')
  const grouped = snapshot('agy')
  grouped.windows = [
    { ...grouped.windows[0], id: 'gemini-pool', model: 'Gemini Models' },
    { ...grouped.windows[0], id: 'claude-pool', model: 'Claude and GPT models', used: 95 }
  ]
  assert.equal(admission('agy', grouped, defaults, budget, [], { ...options, model: 'gemini-3-pro' }).ok, true)
  assert.equal(admission('agy', grouped, defaults, budget, [], options).ok, false)
  assert.equal(admission('agy', grouped, { ...defaults, modelCaps: { 'Gemini Models': 15 } }, budget, [],
    { ...options, model: 'gemini-3-pro' }).ok, false)
})

test('workflow exchanges messages, isolates workers, reviews commits and verifies actual npm scripts', { timeout: 90_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-test-'))
  const repo = join(root, 'repo')
  await mkdir(repo)
  const gitAt = async (cwd: string, ...args: string[]) => {
    const result = await capture('git', args, cwd)
    assert.equal(result.code, 0, result.stderr)
    return result.stdout.trim()
  }
  const git = (...args: string[]) => gitAt(repo, ...args)
  await git('init', '-b', 'main')
  await writeFile(join(repo, '.gitignore'), '/platform*/\n')
  await writeFile(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node --test unit.mjs' } }))
  const unit = "import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs'; assert.equal(readFileSync('one.txt','utf8').trim(), 'ok');"
  await writeFile(join(repo, 'unit.mjs'), unit)
  await git('add', '--all')
  await git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-m', 'fixture')
  const before = await git('rev-parse', 'HEAD')
  await writeFile(join(repo, 'local.txt'), 'local edit')
  const nested = join(repo, 'platform')
  await mkdir(nested)
  await gitAt(nested, 'init', '-b', 'platform-main')
  await writeFile(join(nested, 'package.json'), JSON.stringify({ scripts: { test: 'node --test unit.mjs' } }))
  await writeFile(join(nested, 'unit.mjs'), unit.replace('one.txt', 'two.txt'))
  await gitAt(nested, 'add', '--all')
  await gitAt(nested, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-m', 'nested fixture')
  const nestedBefore = await gitAt(nested, 'rev-parse', 'HEAD')
  await writeFile(join(nested, 'local.txt'), 'nested local edit')
  const store = openStore(join(root, 'data'))
  const monitor = new UsageMonitor(root, store.data.history, () => {})
  for (const provider of providers) {
    monitor.current[provider] = snapshot(provider)
    monitor.next[provider] = Date.now() + 60_000
  }
  const engine = new Engine(store.data, join(root, 'data'), monitor, store.save)
  engine.saveLimits('claude', { ...defaults, useRunBudget: true })
  assert.equal(openStore(join(root, 'data')).data.settings.accounts.claude.useRunBudget, true)
  engine.saveLimits('claude', { ...defaults, useRunBudget: false })
  const restore = { ...adapters }
  const proposedCommands = {
    main: [['node', '-e', "require('node:fs').accessSync('one.txt')"]],
    'repo-2': [['node', '-e', "require('node:fs').accessSync('two.txt')"], ['node', '-e', 'process.exit(1)']]
  }
  let planning = 0
  let simultaneous = 0
  let maximum = 0
  let sawMessage = false
  try {
    for (const provider of providers) adapters[provider] = { async run(options) {
      const context = JSON.parse(options.prompt.slice(options.prompt.indexOf('\n\n') + 2))
      const incoming = context.inbox as { text: string }[]
      if (incoming.some(event => event.text === 'Contract: ok plus newline')) sawMessage = true
      options.update({ session: options.session ?? provider + '-' + context.role })
      if (context.role === 'work') {
        options.update({ activity: 'Leyendo un archivo', activityKey: 'read-first', step: { kind: 'file', state: 'running' } })
        options.update({ activity: 'Herramienta', activityKey: 'read-first', step: { kind: 'tool', state: 'done' } })
        options.update({ activity: 'Leyendo un archivo', activityKey: 'read-second' })
        assert.ok(!incoming.some(event => event.text === 'Turno iniciado'))
      }
      let actions: object[] = []
      if (context.role === 'supervisor') {
        if (incoming.some(event => event.text === 'Propose verification commands')) {
          assert.deepEqual(context.verificationSetup.configuredRepositories, [])
          actions.push(
            { type: 'propose_verification', repository: 'repo-2', commands: [
              ['npm', 'run', 'test'],
              ['git', 'log', '-n', '5', '--oneline', '--', 'two.txt'],
              ['node', '-e', "require('node:fs').writeFileSync('unapproved.txt','unexpected')"]
            ] },
            { type: 'propose_verification', repository: 'unknown', commands: [['npm', 'run', 'test']] },
            { type: 'finish', summary: 'Automatically verified', criteriaMet: true }
          )
          return { ok: true, quota: false, response: JSON.stringify({ actions }) }
        }
        if (context.inbox.some((event: { text: string }) => event.text === 'Continue from the integrated files')) {
          return { ok: true, quota: false, response: JSON.stringify({ actions: [{ type: 'finish', summary: 'Continued', criteriaMet: true }] }) }
        }
        if (context.objective === 'Finish with blocked dependencies') {
          return { ok: true, quota: false, response: JSON.stringify({ actions: [{ type: 'finish', summary: 'Dependency blocked', criteriaMet: false }] }) }
        }
        planning++
        if (planning === 1) {
          assert.equal(context.repositories[1].name, 'platform')
          assert.equal(options.readDirectories?.length, 1)
          actions = [
          { type: 'update_plan', plan: 'Work on two files', criteria: ['Files match expected values'] },
          { type: 'create_task', title: 'First', description: 'one.txt', kind: 'work', provider: 'codex' },
          { type: 'create_task', title: 'Second', description: 'two.txt', kind: 'work', provider: 'agy', repository: 'repo-2' },
          { type: 'create_task', title: 'Inspect cross-repo contract', description: 'Check primary change from platform', kind: 'research',
            provider: 'agy', repository: 'repo-2', dependencies: ['t1'] }
          ]
        }
        else {
          assert.equal(options.session, 'claude-supervisor')
          actions = context.verification.length ? [{ type: 'finish', summary: 'Verified', criteriaMet: true }] : [{ type: 'read_inbox' }]
          if (planning === 2) actions.push({ type: 'create_task', title: 'Research after the first 30 tasks', description: 'Check capacity', kind: 'research' })
        }
      } else if (context.role === 'work') {
        simultaneous++
        maximum = Math.max(simultaneous, maximum)
        await new Promise(r => setTimeout(r, 150))
        simultaneous--
        if (provider === 'codex') actions.push({ type: 'send_message', to: 'agy', text: 'Contract: ok plus newline' })
        actions.push({ type: 'submit_result', summary: 'Created file', edits: [{ path: context.task.description, content: 'ok\n' }] })
      } else if (context.role === 'research') {
        if (context.task.repository === 'repo-2') {
          assert.equal(context.repository, 'repo-2')
          assert.equal(context.dependencyDiffs[0].repository, 'main')
          assert.ok(context.dependencyDiffs[0].diff.includes('+ok'))
          assert.equal((await readFile(join(options.readDirectories![0], 'one.txt'), 'utf8')).trim(), 'ok')
        }
        actions = [{ type: 'submit_result', summary: 'Acknowledged' }]
      } else {
        assert.ok(context.dependencyDiffs[0].diff.includes('+ok'))
        actions = [{ type: 'submit_result', summary: 'Inspected integration file', passed: true }]
      }
      return { ok: true, quota: false, response: JSON.stringify({ actions }) }
    } }
    const run = await engine.start({ repo, extraRepos: [nested], objective: 'Implement both files', mode: 'Automatic', supervisor: 'claude',
      maxTurns: 3, maxParallel: 3, maxMinutes: 1, autoResume: false, allowScripts: true })
    const deadline = Date.now() + 75_000
    while (engine.running.size && Date.now() < deadline) await new Promise(r => setTimeout(r, 150))
    assert.equal(run.status, 'partial')
    assert.equal(run.iterations, 3)
    assert.ok(run.evidence.some(e => e.name === 'npm run test' && e.ok))
    assert.throws(() => engine.control(run, 'resume'), /Presupuesto de turnos agotado/)
    assert.throws(() => engine.control(run, 'resume', undefined, undefined, 61), /turnos adicionales/)
    assert.equal(run.maxTurns, 3)
    const dependent = run.tasks.find(t => t.id === 't3')!
    dependent.dependencies = ['old-task']
    run.tasks.push({ ...dependent, id: 'old-task', state: 'blocked', supersededBy: 'first-replacement' },
      { ...dependent, id: 'first-replacement', state: 'blocked', supersededBy: 't1' })
    while (run.tasks.length < 30) run.tasks.push({ ...dependent, id: 'history-' + run.tasks.length, state: 'done' })
    engine.control(run, 'resume', undefined, undefined, 17)
    assert.equal(run.maxTurns, 20)
    while (engine.running.size && Date.now() < deadline) await new Promise(r => setTimeout(r, 150))
    assert.equal(run.status, 'completed', JSON.stringify(run.events.slice(-10)))
    assert.equal(run.tasks.find(t => t.id === 't31')?.state, 'done')
    assert.equal(maximum, 2)
    assert.equal(sawMessage, true)
    assert.ok(run.events.some(e => e.type === 'delivery'))
    for (const repository of ['main', 'repo-2']) assert.ok(run.evidence.some(e => e.repository === repository && e.name === 'npm run test' && e.ok))
    assert.match((await engine.changes(run, 'main')).diff, /one\.txt/)
    assert.doesNotMatch((await engine.changes(run, 'main')).diff, /two\.txt/)
    assert.match((await engine.changes(run, 'repo-2')).diff, /two\.txt/)
    assert.equal(run.tasks.find(t => t.kind === 'review' && t.dependencies.includes('t2'))?.repository, 'repo-2')
    assert.equal(run.tasks.filter(t => t.integrated).length, 2)
    assert.equal(await git('rev-parse', 'HEAD'), before)
    assert.equal(await readFile(join(repo, 'local.txt'), 'utf8'), 'local edit')
    assert.equal(await gitAt(nested, 'rev-parse', 'HEAD'), nestedBefore)
    assert.equal(await readFile(join(nested, 'local.txt'), 'utf8'), 'nested local edit')
    const persisted = openStore(join(root, 'data')).data.runs[0]
    assert.equal(persisted.status, 'completed')
    assert.equal(persisted.events.filter(e => e.task === 't1' && e.type === 'activity' && e.text === 'Leyendo un archivo').length, 2)
    assert.ok(persisted.events.some(e => e.task === 't1' && e.step?.kind === 'file' && e.step.state === 'done'))
    for (const provider of providers) monitor.current[provider] = snapshot(provider, 95)
    const paused = await engine.start({ repo, objective: 'Must wait for capacity', mode: 'Automatic', supervisor: 'claude',
      maxTurns: 10, maxParallel: 3, maxMinutes: 1, autoResume: true, allowScripts: false })
    while (engine.running.size && Date.now() < deadline) await new Promise(r => setTimeout(r, 100))
    assert.equal(paused.status, 'paused')
    assert.equal(paused.iterations, 0)
    assert.equal(paused.wakeAt, now + 600_000)
    // Simulate a saved run from before the timeout pause was introduced.
    paused.status = 'partial'
    engine.event(paused, 'system', 'team', 'limit', 'Tiempo máximo de ejecución alcanzado')
    assert.throws(() => engine.control(paused, 'resume', undefined, 181), /plazo/)
    engine.control(paused, 'resume', undefined, 60)
    assert.equal(paused.maxMinutes, 60)
    assert.ok(paused.deadline > Date.now() + 59 * 60_000)
    while (engine.running.size && Date.now() < deadline) await new Promise(r => setTimeout(r, 100))
    assert.equal(paused.status, 'paused')
    for (const provider of providers) monitor.current[provider] = snapshot(provider)
    paused.objective = 'Finish with blocked dependencies'
    paused.tasks.push({ ...dependent, id: 'blocked', state: 'blocked', supersededBy: 'replacement' },
      { ...dependent, id: 'replacement', state: 'blocked', supersededBy: 'blocked' },
      { ...dependent, id: 'pending', dependencies: ['blocked'], state: 'pending' })
    engine.control(paused, 'resume')
    while (engine.running.size && Date.now() < deadline) await new Promise(r => setTimeout(r, 100))
    assert.equal(paused.status, 'blocked')
    assert.equal(paused.summary, 'Dependency blocked')
    assert.equal(paused.tasks.find(t => t.id === 'pending')?.state, 'pending')

    const tasks = structuredClone(run.tasks)
    const previousTurns = run.iterations
    assert.throws(() => engine.control(run, 'resume'), /cierre/)
    run.status = 'partial'
    engine.event(run, 'claude', 'team', 'final', 'Needs another pass')
    engine.control(run, 'message', 'Continue from the integrated files')
    engine.control(run, 'resume')
    while (engine.running.size && Date.now() < deadline) await new Promise(r => setTimeout(r, 100))
    assert.equal(run.status, 'completed')
    assert.equal(run.summary, 'Continued')
    assert.equal(run.iterations, previousTurns + 1)
    assert.deepEqual(run.tasks, tasks)
    assert.ok(run.events.some(event => event.type === 'resume' && event.text === 'Continuación de la ejecución parcial'))
    run.status = 'partial'
    engine.control(run, 'message', 'Propose verification commands')
    engine.control(run, 'resume')
    while (engine.running.size && Date.now() < deadline) await new Promise(r => setTimeout(r, 100))
    assert.equal(run.status, 'completed')
    assert.deepEqual(run.verificationProposals, {})
    assert.deepEqual(run.verificationScripts, { 'repo-2': [['npm', 'run', 'test']] })
    assert.equal(run.verificationCommands, undefined)
    assert.ok(!run.evidence.some(e => e.name.startsWith('Verificación autorizada')))
    assert.ok(run.events.some(e => e.type === 'context' && e.text.includes('Diagnóstico platform · git log')))
    assert.ok(run.events.some(e => e.type === 'context' && e.text.includes('no pudo programar la verificación automática')))
    await assert.rejects(readFile(join(run.extraRepositories![0].integration, 'unapproved.txt')), { code: 'ENOENT' })
    assert.throws(() => engine.runVerification(run, { unknown: [['node', '-v']] }), /inválidos/)
    await writeFile(join(run.extraRepositories![0].integration, 'two.txt'), 'local change\n')
    const checking = engine.runVerification(run, proposedCommands)
    assert.throws(() => engine.runVerification(run, {}), /antes de verificar/)
    await checking
    assert.equal(run.iterations, previousTurns + 2)
    assert.deepEqual(run.verificationProposals, {})
    assert.deepEqual(run.evidence.filter(e => e.name.startsWith('Verificación autorizada')).map(e => [e.repository, e.ok]),
      [['main', true], ['repo-2', true], ['repo-2', false]])
    assert.ok(run.evidence.every(e => /^[a-f0-9]{40}$/.test(e.revision ?? '')))
    assert.ok(run.evidence.every(e => e.workingTreeModified === (e.repository === 'repo-2')))
    assert.equal(openStore(join(root, 'data')).data.runs.find(saved => saved.id === run.id)?.verificationCommands?.['repo-2']?.length, 2)
  } finally { Object.assign(adapters, restore) }
})

test('filesystem edits reject escaped paths and sanitize known credentials', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-path-'))
  await assert.rejects(() => applyEdits(root, [{ path: '../outside.txt', content: 'bad' }]))
  await assert.rejects(() => applyEdits(root, [{ path: '.GiT/config', content: 'bad' }]))
  assert.match(redact('Authorization: Bearer longOpaqueToken123'), /\[redacted\]/)
})

test('aborting a subprocess terminates its descendant', { timeout: 15_000 }, async () => {
  const controller = new AbortController()
  let pid = 0
  const running = capture('node', ['-e', "const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)']); console.log(c.pid); setInterval(()=>{},1000)"], process.cwd(), {
    timeout: 4000, signal: controller.signal, onLine(line) {
      pid = Number(line)
      controller.abort()
    }
  })
  assert.notEqual((await running).code, 0)
  assert.ok(pid > 0)
  await new Promise(r => setTimeout(r, 900))
  assert.throws(() => process.kill(pid, 0))
})
