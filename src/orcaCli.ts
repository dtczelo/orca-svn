// Best-effort guess of the SSH target of a remote workspace from Orca's own setup, through the
// `orca` CLI: no plugin API links a workspace of a paired Orca server (or an `ssh:` host id) to an
// ssh destination. Any failure means "no suggestion"; the user types the target instead.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { checkConfig } from './ssh'

/** The workspace to place: `repoId` for a paired server's workspace, else its `ssh:` host id. */
export type RemoteRef = { workspaceId: string; repoId: string | null; hostId: string | null }

export function orcaCliPath(): string | null {
  const win = process.platform === 'win32'
  const exe = win ? 'orca.exe' : 'orca'
  const candidates: string[] = []
  const resources = (process as { resourcesPath?: string }).resourcesPath
  if (resources) candidates.push(join(resources, 'bin', exe))
  if (win) candidates.push(join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Programs', 'orca', 'resources', 'bin', exe))
  if (process.platform === 'darwin') candidates.push('/Applications/Orca.app/Contents/Resources/bin/orca')
  return candidates.find((p) => existsSync(p)) ?? null
}

type Json = Record<string, unknown>
const cliJson = (cli: string, args: string[]): Promise<Json | null> =>
  new Promise((done) => {
    execFile(cli, [...args, '--json'], { windowsHide: true, timeout: 20_000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (err, stdout) => {
      if (err) return done(null)
      try {
        const out = JSON.parse(stdout) as { ok?: boolean; result?: Json }
        done(out.ok && out.result ? out.result : null)
      } catch {
        done(null)
      }
    })
  })

const arr = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : [])

/** The Orca SSH host name behind `ref` when it is a usable ssh target, else null. */
export async function suggestTarget(ref: RemoteRef, cli = orcaCliPath()): Promise<string | null> {
  if (!cli) return null
  const hosts = arr((await cliJson(cli, ['host', 'list']))?.hosts)
  const nameOf = (id: unknown) => {
    const name = hosts.find((h) => h.kind === 'ssh' && h.id === id)?.name
    return typeof name === 'string' && !checkConfig({ target: name }) ? name : null
  }
  if (!ref.repoId) return ref.hostId?.startsWith('ssh:') ? nameOf(ref.hostId.slice(4)) : null
  // A paired Orca server reached through an ssh tunnel: find the one that has this repository.
  const envs = arr((await cliJson(cli, ['environment', 'list']))?.environments).filter(
    (e) => typeof (e.orcadDeployment as Json | undefined)?.sshTargetId === 'string' && typeof e.id === 'string'
  )
  const hits = await Promise.all(
    envs.map(async (e) => {
      const rows = arr((await cliJson(cli, ['worktree', 'list', '--environment', e.id as string]))?.worktrees)
      return rows.some((w) => w.repoId === ref.repoId || w.id === ref.workspaceId) ? e : null
    })
  )
  const env = hits.find(Boolean)
  return env ? nameOf((env.orcadDeployment as Json).sshTargetId) : null
}
