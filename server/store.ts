import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Settings } from './scheduler.ts'
import type { Profile, Run, Usage } from '../src/types.ts'

export interface Data {
  settings: Settings
  history: Usage[]
  runs: Run[]
  repositories: string[]
  allowScripts: Record<string, boolean>
  profiles?: Profile[]
  creditHolds?: Record<string, boolean>
}

export function openStore(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, 'state.json')
  let data: Data
  try { data = JSON.parse(readFileSync(path, 'utf8')) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    data = { settings: { accounts: {} }, history: [], runs: [], repositories: [], allowScripts: {} }
  }
  return { data, save() {
    const temp = path + '.' + process.pid + '.tmp'
    writeFileSync(temp, JSON.stringify(data), { mode: 0o600 })
    for (let attempt = 0; ; attempt++) {
      try { renameSync(temp, path); break } catch (error) {
        if (attempt >= 7 || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
        // On Windows, readers and antivirus scanners can briefly hold the destination open.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
      }
    }
  } }
}
