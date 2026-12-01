import { join } from 'node:path'
import type { Profile } from '../src/types.ts'

export function profileEnvironment(directory: string, profile: Profile): NodeJS.ProcessEnv {
  const home = join(directory, 'profiles', profile.id)
  if (profile.provider === 'codex') return { CODEX_HOME: home }
  if (profile.provider === 'claude') return { CLAUDE_CONFIG_DIR: home }
  return { HOME: home, USERPROFILE: home, SSH_TTY: 'harness-profile', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }
}

export function profileLogin(directory: string, profile: Profile) {
  const env = profileEnvironment(directory, profile)
  const powershell = process.platform === 'win32'
  const command = profile.provider === 'agy' ? 'agy' : profile.provider === 'claude'
    ? (powershell ? 'claude.exe auth login' : 'claude auth login')
    : (powershell ? 'codex.cmd' : 'codex') + " login -c 'cli_auth_credentials_store=file'"
  const assignments = Object.entries(env).map(([key, value]) => powershell
    ? '$env:' + key + " = '" + value!.replaceAll("'", "''") + "'"
    : key + "='" + value!.replaceAll("'", "'\\''") + "'")
  return [...assignments, command].join(powershell ? '; ' : ' ')
}
