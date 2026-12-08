// The plugin's worker: reads SVN state for the focused workspace and runs svn actions.
import type { OrcaWorkerApi } from 'orca/worker'
import type { ActionResult, HostProbeReport, HostTag, SvnInfo, SvnState } from './protocol'
import * as svn from './svn'
import { loadHistory, parseLayout, loadMore, type GraphInput, type LaneUrls } from './history'
import type { FolderWatch, Host } from './host'
import { localHost } from './localHost'
import { isNetworkFs, normalizeConfig, readSshConfigHosts, sshSpawn, sshTransport, type SshConfig, type SshTransport } from './ssh'
import { sessionTransport } from './sshSession'
import { POLL_MS, probe, sshHost, type SshProbe } from './sshHost'
import { suggestTarget, type RemoteRef } from './orcaCli'
import * as project from './project'
import * as merge from './merge'
import { taskBranchName } from './taskName'

/** Why "Open in a new workspace" stops at a checkout: the host API cannot add a folder workspace. */
export const WORKSPACE_NOTE =
  "Orca's plugin API can only create Git worktree workspaces (workspace.create), not open a new folder, so the plugin checks the branch out for you; then add that folder to Orca as a project to work on it in its own workspace."

/** Injection points and timings; tests change them. */
export const options: {
  runner: svn.SvnRunner
  sshTransport: SshTransport
  /** Guesses the ssh target of a remote workspace (the orca CLI); null when it cannot tell. */
  suggestTarget: (ref: RemoteRef) => Promise<string | null>
  sshAliases: () => Promise<string[]>
  watchDelayMs: number
  /** Refresh period of a remote workspace without inotify. */
  sshPollMs: number
  /** Delay between an editor save in a remote workspace and its refresh (the save lands first). */
  saveRefreshMs: number
  statusTimeoutMs: number
  commitWaitMs: number
} = {
  runner: svn.defaultRunner,
  // One persistent ssh session per target; commits (live output) and watches use their own.
  sshTransport: sessionTransport(sshSpawn, sshTransport),
  suggestTarget: (ref) => suggestTarget(ref),
  sshAliases: readSshConfigHosts,
  watchDelayMs: 750,
  sshPollMs: POLL_MS,
  saveRefreshMs: 1000,
  /** How long a commit may run before the panel shows it as waiting (on a hook, approval, network). */
  commitWaitMs: 4000,
  statusTimeoutMs: svn.DEFAULT_TIMEOUT_MS
}

/** The running watcher and the host key + path it watches. */
let current: { key: string; watch: FolderWatch } | null = null
/** False once deactivated: a refresh still running then must not start a new watcher. */
let active = false
function stopWatching(): void {
  current?.watch.close()
  current = null
}
export function deactivate(): void {
  active = false
  stopWatching()
  ;(options.sshTransport as { close?: () => void }).close?.()
}

/** The focused workspace. `repoId` is set for a workspace of a paired Orca server (id
 *  "<repoId>::/remote/path"), which workspace.list does not show. */
type Focus = { workspaceId: string; path: string; hostId: string | null; name: string; repoId: string | null }
/** A workspace svn can work on: where it is and the machine it is on. */
type Target = Focus & { host: Host }

async function focused(orca: OrcaWorkerApi): Promise<Focus | null> {
  const ctx = await orca.host.call('workspace.readContext')
  if (!ctx?.workspaceId) return null
  const { workspaces } = await orca.host.call('workspace.list')
  const row = workspaces.find((w) => w.id === ctx.workspaceId)
  if (row) return { workspaceId: row.id, path: row.path, hostId: row.hostId, name: ctx.displayName, repoId: null }
  const m = /^(.+?)::(\/.*)$/.exec(ctx.workspaceId)
  if (m) return { workspaceId: ctx.workspaceId, path: m[2], hostId: null, name: ctx.displayName, repoId: m[1] }
  return null
}

const isRemote = (ws: Focus) => ws.repoId != null || (!!ws.hostId && ws.hostId !== 'local')
/** Storage key of a remote workspace's SSH settings: per repository of a paired server (stable
 *  whatever the path), per Orca SSH host otherwise. */
const configKey = (ws: Focus) => (ws.repoId != null ? `targets.${ws.repoId}` : `hosts.${ws.hostId}`)

async function savedConfig(orca: OrcaWorkerApi, ws: Focus): Promise<SshConfig | null> {
  const value = await orca.storage.get(configKey(ws))
  if (!value) return null
  try {
    return normalizeConfig(value)
  } catch {
    return null
  }
}

/** The machine a workspace's working copy is on; null for a remote one without SSH settings. */
async function hostFor(orca: OrcaWorkerApi, ws: Focus): Promise<Host | null> {
  if (!isRemote(ws)) return localHost(options.runner)
  const config = await savedConfig(orca, ws)
  return config ? sshHost(config, options.sshTransport, { pollMs: options.sshPollMs }) : null
}
/** "Test connection" findings as the lines the panel shows; ok when svn and the folder are usable. */
export function probeReport(p: SshProbe, folder: string): HostProbeReport {
  const version = /^(\d+)\.(\d+)/.exec(p.svnVersion)
  const oldSvn = !!version && (Number(version[1]) < 1 || (Number(version[1]) === 1 && Number(version[2]) < 9))
  const problems: string[] = []
  const svnRuns = !!p.svn && !!p.svnVersion
  if (p.svnIsDir)
    problems.push('"Path to svn" is a folder: it must be the svn program (e.g. /usr/bin/svn), or empty to use svn from PATH. The working copy is the workspace folder.')
  else if (!p.svn) problems.push('svn was not found on the remote machine: install Subversion there, or set the path to svn.')
  else if (!p.svnVersion) problems.push(`${p.svn} does not answer svn --version: check the path to svn.`)
  else if (oldSvn) problems.push(`svn ${p.svnVersion} is too old: 1.9 or newer is needed.`)
  if (!p.folder) problems.push(`${folder} does not exist on the remote machine.`)
  // Without a working svn, the working-copy check means nothing.
  else if (svnRuns && !oldSvn && !p.wcRoot) problems.push(`${folder} is not an SVN working copy.`)
  const yesNo = (b: boolean) => (b ? 'yes' : 'no')
  const lines = [
    `Connected as ${p.user || '?'} (${p.os || 'unknown system'}).`,
    p.svn ? `svn ${p.svnVersion || '?'} at ${p.svn}` : 'svn: not found',
    p.folder ? (p.wcRoot ? `Working copy root: ${p.wcRoot}` : `Folder: ${folder}`) : `Folder: ${folder} (missing)`,
    ...(p.fs ? [`File system: ${p.fs}`] : []),
    `git: ${yesNo(p.git)} (only for .gitignore checks) · timeout: ${yesNo(p.timeout)} · inotifywait: ${yesNo(p.inotifywait)}`,
    p.fs && isNetworkFs(p.fs)
      ? `Auto-refresh: every ${Math.round(options.sshPollMs / 1000)} s (network file system: edits made from other machines raise no events)`
      : p.inotifywait
        ? 'Auto-refresh: on file changes (inotifywait)'
        : `Auto-refresh: every ${Math.round(options.sshPollMs / 1000)} s (install inotify-tools on the VM to refresh on file changes)`
  ]
  return { ok: problems.length === 0, message: problems.length ? problems.join(' ') : 'Connection works.', lines }
}

/** Remote hosts: diff tabs open by workspace-relative path; svn log in a terminal is not available,
 *  since Orca refuses terminals there. */
const tagOf = (host: Host): HostTag | undefined =>
  host.kind === 'ssh' ? { kind: 'ssh', label: (host as ReturnType<typeof sshHost>).label, diffs: true, log: false } : undefined
const invalid = (message: string) => Object.assign(new Error(message), { code: 'invalid_params' })
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err))

/** Server HEAD per URL, cached for a minute so file edits do not hit the server; null when offline. */
const heads = new Map<string, { at: number; head: number | null }>()
export const HEAD_TTL_MS = 60_000
async function headOf(host: Host, cwd: string, url: string): Promise<number | null> {
  const key = `${host.key} ${url}`
  const hit = heads.get(key)
  if (hit && Date.now() - hit.at < HEAD_TTL_MS) return hit.head
  let head: number | null = null
  try {
    head = await svn.headRevision(host, cwd, url)
  } catch {
    head = null
  }
  heads.set(key, { at: Date.now(), head })
  return head
}
/** Forget cached HEADs: after an update, switch or commit the answer changes. */
export function forgetHeads(): void {
  heads.clear()
}

/** Repository root URL from `svn info` (url minus the ^/ relative part). */
export function rootOf(info: { url: string; relativeUrl: string }): string {
  const rel = info.relativeUrl.replace(/^\^/, '')
  return rel && rel !== '/' && info.url.endsWith(rel) ? info.url.slice(0, info.url.length - rel.length) : info.url
}

/** ^/trunk children per repository root, cached so state reads stay cheap. */
const projectLists = new Map<string, { at: number; list: string[] }>()
export const PROJECTS_TTL_MS = 10 * 60_000
async function projectsOf(host: Host, cwd: string, root: string, prefix: string): Promise<string[]> {
  const key = `${host.key} ${root}${prefix}`
  const hit = projectLists.get(key)
  if (hit && Date.now() - hit.at < PROJECTS_TTL_MS) return hit.list
  const list = await project.knownProjects(host, cwd, root, prefix)
  projectLists.set(key, { at: Date.now(), list })
  return list
}
export function forgetProjects(): void {
  projectLists.clear()
}

async function whereOf(host: Host, cwd: string, info: SvnInfo): Promise<SvnState['where']> {
  const guess = project.detectProject(info.relativeUrl)
  if (!guess) return undefined
  const loc = project.detectProject(info.relativeUrl, await projectsOf(host, cwd, rootOf(info), guess.prefix)) ?? guess
  return { project: loc.project, line: loc.name }
}

export async function readState(orca: OrcaWorkerApi): Promise<SvnState> {
  let workspace: string | undefined
  let tag: { host?: HostTag } = {}
  try {
    const ws = await focused(orca)
    if (!ws) return { status: 'no-workspace', files: [] }
    workspace = ws.name
    const host = await hostFor(orca, ws)
    if (!host) return { status: 'needs-ssh-config', workspace, files: [] }
    const t = tagOf(host)
    if (t) tag = { host: t }
    const info = await svn.info(host, ws.path)
    const files = await svn.status(host, ws.path, options.statusTimeoutMs)
    const [head, where] = await Promise.all([headOf(host, ws.path, info.url), whereOf(host, ws.path, info)])
    const rev = info.revision ?? 0
    return { status: 'ok', workspace, ...tag, info, files, ...(where ? { where } : {}), ...(head != null && rev < head ? { behind: { head } } : {}) }
  } catch (err) {
    if (err instanceof svn.SvnError && err.kind.startsWith('ssh-'))
      return { status: 'ssh-error', workspace, ...tag, files: [], error: err.message, errorKind: err.kind }
    if (err instanceof svn.SvnError && err.kind === 'not-wc') return { status: 'not-wc', workspace, ...tag, files: [] }
    if (err instanceof svn.SvnError && err.kind === 'missing') return { status: 'svn-missing', workspace, ...tag, files: [], error: err.message }
    return { status: 'error', workspace, ...tag, files: [], error: errText(err) }
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  active = true
  /** Single-flight state reads: a request during a run schedules exactly one rerun. */
  let running: Promise<SvnState> | null = null
  let again = false
  const post = (): Promise<SvnState> => {
    if (running) {
      again = true
      return running
    }
    running = (async () => {
      let state: SvnState
      do {
        again = false
        state = await readState(orca)
      } while (again)
      orca.panels.post('svn.changed', state)
      return state
    })().finally(() => {
      running = null
    })
    return running
  }

  /** Watch the focused workspace when it is a working copy (fs.watch here, inotifywait or polling
   *  over ssh); no-op when already watched. */
  const retarget = async (state?: SvnState): Promise<void> => {
    let target: { host: Host; path: string } | null = null
    try {
      const ws = await focused(orca)
      const host = ws && (await hostFor(orca, ws))
      const ok = state ? state.status === 'ok' : true
      if (ws && host && ok) target = { host, path: ws.path }
    } catch {
      target = null
    }
    const key = target && `${target.host.key} ${target.path}`
    if (!active) return
    if ((current?.key ?? null) === key) return
    stopWatching()
    if (!target || !key) return
    try {
      const watch = target.host.watch(
        target.path,
        () => void post(),
        (err) => {
          if (current?.watch === watch) current = null
          orca.log(`svn watch stopped: ${err.message}`)
        },
        options.watchDelayMs
      )
      current = { key, watch }
    } catch (err) {
      orca.log(`svn watch failed: ${errText(err)}`)
    }
  }

  const refresh = async (): Promise<SvnState> => {
    const state = await post()
    await retarget(state)
    return state
  }

  /** The focused workspace and its host, or an error the panel shows. */
  const target = async (): Promise<Target> => {
    const ws = await focused(orca)
    if (!ws) throw invalid('No workspace is focused.')
    const host = await hostFor(orca, ws)
    if (!host) throw invalid('Set up SSH access for this remote workspace first.')
    return { ...ws, host }
  }
  /** The focused workspace for an action remote workspaces cannot have (Orca refuses terminals
   *  there); `instead` says what to use. */
  const localTarget = async (what: string, instead: string): Promise<Target> => {
    const ws = await target()
    if (ws.host.kind !== 'local') throw invalid(`${what} is not available for remote workspaces: Orca does not open terminals there. ${instead}`)
    return ws
  }

  /** Runs an action, then answers with its message and fresh state. svn errors become messages. */
  const act = async <T>(fn: (ws: Target) => Promise<T>, message: (r: T) => string): Promise<ActionResult & { value?: T }> => {
    const ws = await target()
    try {
      const value = await fn(ws)
      forgetHeads()
      return { message: message(value), state: await refresh(), value }
    } catch (err) {
      if (err instanceof svn.SvnError) throw invalid(err.message)
      throw err
    }
  }

  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`

  const doUpdate = () =>
    act(
      (ws) => svn.update(ws.host, ws.path),
      (r) =>
        (r.revision != null ? `Updated to revision ${r.revision}.` : 'Updated.') +
        (r.conflicts.length ? ` Conflicts: ${r.conflicts.join(', ')}` : '')
    )

  orca.panels.handle('svn.state', () => refresh())

  // ---------- SSH settings of a remote workspace ----------
  const remoteFocus = async () => {
    const ws = await focused(orca)
    if (!ws) throw invalid('No workspace is focused.')
    if (!isRemote(ws)) throw invalid('This workspace is on this computer: it needs no SSH settings.')
    return ws
  }
  const sshConfigOf = (input: unknown): SshConfig => {
    try {
      return normalizeConfig(input)
    } catch (err) {
      throw invalid(errText(err))
    }
  }
  /** Settings changed: drop what was cached for the old host and read the state again. */
  const reconnect = async () => {
    forgetHeads()
    forgetProjects()
    historyInput = null
    return refresh()
  }
  orca.panels.handle('svn.hostConfig.get', async () => {
    const ws = await remoteFocus()
    const [config, aliases] = await Promise.all([savedConfig(orca, ws), options.sshAliases().catch(() => [])])
    return { workspace: ws.name, folder: ws.path, scope: ws.repoId != null ? ('repo' as const) : ('host' as const), config, aliases }
  })
  orca.panels.handle('svn.hostConfig.suggest', async () => {
    const ws = await remoteFocus()
    const suggestion = await options.suggestTarget({ workspaceId: ws.workspaceId, repoId: ws.repoId, hostId: ws.hostId }).catch(() => null)
    return { suggestion }
  })
  orca.panels.handle('svn.hostConfig.test', async (input) => {
    const ws = await remoteFocus()
    const config = sshConfigOf(input)
    try {
      return probeReport(await probe(config, ws.path, options.sshTransport), ws.path)
    } catch (err) {
      return { ok: false, message: errText(err), lines: [] }
    }
  })
  orca.panels.handle('svn.hostConfig.set', async (input) => {
    const ws = await remoteFocus()
    const config = sshConfigOf(input)
    await orca.storage.set(configKey(ws), config)
    return reconnect()
  })
  orca.panels.handle('svn.hostConfig.clear', async () => {
    const ws = await remoteFocus()
    await orca.storage.delete(configKey(ws))
    return reconnect()
  })
  orca.panels.handle('svn.update', async () => {
    const { message, state } = await doUpdate()
    return { message, state }
  })
  orca.panels.handle('svn.commit', async ({ files, message }) => {
    const r = await act(
      async (ws) => {
        const now = (await readState(orca)).files
        const of = (st: string) => new Set(now.filter((f) => f.status === st).map((f) => f.path))
        const unversioned = of('unversioned')
        const missing = of('missing')
        const toAdd = files.filter((f) => unversioned.has(f))
        const toDelete = files.filter((f) => missing.has(f))
        // A commit held by a hook (or an approval step) can run for a long time: after a short
        // while tell the panel it is waiting, and pass on whatever svn or the hook prints.
        let last = ''
        let waiting = false
        const tell = () => void orca.panels.post('svn.commitProgress', { waiting, text: last })
        const timer = setTimeout(() => ((waiting = true), tell()), options.commitWaitMs)
        const onOutput = (text: string) => {
          const line = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop()
          if (!line) return
          last = line
          if (waiting) tell()
        }
        try {
          return await svn.commit(ws.host, ws.path, files, message, toAdd, undefined, toDelete, onOutput)
        } finally {
          clearTimeout(timer)
        }
      },
      (rev) => (rev != null ? `Committed revision ${rev}.` : 'Nothing was committed.')
    )
    return { message: r.message, state: r.state, revision: r.value ?? null }
  })
  orca.panels.handle('svn.revert', async ({ files }) => {
    const { message, state } = await act((ws) => svn.revert(ws.host, ws.path, files), () => `Reverted ${plural(files.length, 'file')}.`)
    return { message, state }
  })
  orca.panels.handle('svn.markDeleted', async ({ files }) => {
    const { message, state } = await act(
      (ws) => svn.markDeleted(ws.host, ws.path, files),
      () => `Marked ${plural(files.length, 'file')} as deleted.`
    )
    return { message, state }
  })
  orca.panels.handle('svn.add', async ({ files }) => {
    const { message, state } = await act((ws) => svn.add(ws.host, ws.path, files), () => `Added ${plural(files.length, 'file')}.`)
    return { message, state }
  })
  orca.panels.handle('svn.resolve', async ({ files }) => {
    const { message, state } = await act(
      (ws) => svn.resolveConflict(ws.host, ws.path, files),
      () => `Marked ${plural(files.length, 'file')} resolved.`
    )
    return { message, state }
  })

  const openTerminal = async (title: string, command: string) => {
    const ws = await localTarget('svn log in a terminal', 'The SVN History panel shows the log.')
    return orca.host.call('terminal.create', { workspaceId: ws.workspaceId, title, command })
  }
  /** Saves `content` as a .svndiff file and opens it in an SVN Diff editor tab. */
  const openDiffTab = async (ws: Target, wcRoot: string | undefined, name: string, content: string) => {
    const p = ws.host.path
    const file = await svn.saveDiff(ws.host, svn.diffDir(ws.path, wcRoot ?? '', p), name, content)
    const rel = p.relative(ws.path, file).replace(/\\/g, '/')
    const inside = !(rel.startsWith('..') || p.isAbsolute(rel))
    orca.log(`openDiff: wrote ${file} (${content.length} bytes); opening in workspace ${ws.workspaceId}`)
    // Try the workspace-relative path first, then the absolute one (refused for remote workspaces).
    const tries = ws.host.kind === 'local' ? (inside ? [rel, file] : [file]) : inside ? [rel] : []
    let last: unknown
    for (const path of tries) {
      try {
        await orca.host.call('editor.open', { workspaceId: ws.workspaceId, path })
        orca.log(`openDiff: opened ${path}`)
        return { path }
      } catch (err) {
        last = err
        orca.log(`openDiff: editor.open(${path}) failed: ${errText(err)}`)
      }
    }
    throw invalid(`Orca could not open ${rel}: ${errText(last)}`)
  }
  orca.panels.handle('svn.diff', async ({ file }) => {
    const ws = await target()
    return svnInvalid(async () => {
      const [{ text, truncated }, info] = await Promise.all([svn.diffWorking(ws.host, ws.path, file, 20_000_000), svn.info(ws.host, ws.path)])
      const header = `# ${file}: working copy vs BASE\n` + (truncated ? '# Cut off at 20 MB.\n' : '') + '\n'
      const name = `wc-${file.replace(/[^\w.-]+/g, '_')}.svndiff`
      return openDiffTab(ws, info.root, name, header + (text || '# No content changes.\n'))
    })
  })
  orca.panels.handle('svn.log', () => openTerminal('svn log', 'svn log -l 20'))

  // ---------- History ----------
  /** Lane id → URL from the last history load; requests name lanes, never raw URLs. */
  let laneUrls: LaneUrls = new Map()
  /** Lane id → URL from the last `svn.branches` (the panel's switcher). */
  let branchUrls = new Map<string, string>()
  /** The last history load and the host key + path it was for. */
  let historyInput: { key: string; input: GraphInput } | null = null
  const wsKey = (ws: Target) => `${ws.host.key} ${ws.path}`

  const laneUrl = (lane: string) => {
    const url = laneUrls.get(lane) ?? branchUrls.get(lane)
    if (!url) throw invalid('Unknown branch; refresh the history.')
    return url
  }
  const checkRev = (r: unknown) => {
    if (typeof r !== 'number' || !Number.isInteger(r) || r < 0) throw invalid('Bad revision.')
    return r
  }
  const svnInvalid = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn()
    } catch (err) {
      if (err instanceof svn.SvnError) throw invalid(err.message)
      throw err
    }
  }
  orca.panels.handle('svn.history', async () => {
    const ws = await target()
    return svnInvalid(async () => {
      const { graph, urls, input } = await loadHistory(
        ws.host,
        ws.path,
        (p) => orca.panels.post('svn.historyProgress', p),
        (g) => orca.panels.post('svn.historyPartial', g),
        await configOf(ws)
      )
      laneUrls = urls
      historyInput = { key: wsKey(ws), input }
      return graph
    })
  })
  orca.panels.handle('svn.historyMore', async () => {
    const ws = await target()
    const last = historyInput
    if (!last || last.key !== wsKey(ws)) throw invalid('Load the history first.')
    return svnInvalid(() => loadMore(ws.host, ws.path, last.input, laneUrls))
  })
  orca.panels.handle('svn.revision', async ({ lane, revision }) => {
    const ws = await target()
    const rev = checkRev(revision)
    return svnInvalid(async () => {
      const [e] = await svn.log(ws.host, ws.path, laneUrl(lane), { limit: 1, verbose: true, revision: rev })
      if (!e) throw invalid(`Revision ${rev} not found.`)
      return {
        revision: e.revision,
        author: e.author,
        date: e.date,
        message: e.message,
        paths: e.paths.map((p) => ({ action: p.action, path: p.path, ...(p.copyFromPath ? { copyFrom: `${p.copyFromPath}@${p.copyFromRev}` } : {}) }))
      }
    })
  })
  orca.panels.handle('svn.openDiff', async ({ lane, revision }) => {
    const ws = await target()
    const rev = checkRev(revision)
    const url = laneUrl(lane)
    return svnInvalid(async () => {
      const [{ text, truncated }, info] = await Promise.all([
        svn.diffRevision(ws.host, ws.path, url, rev, 20_000_000),
        svn.info(ws.host, ws.path)
      ])
      const header = `# r${rev} on ${lane.replace(/^b:/, '')}  (${url})\n` + (truncated ? '# Cut off at 20 MB.\n' : '') + '\n'
      const name = `r${rev}-${lane.replace(/^b:/, '').replace(/[^\w.-]+/g, '_')}.svndiff`
      return openDiffTab(ws, info.root, name, header + (text || '# No content changes (properties or copies only).\n'))
    })
  })
  /** Per-working-copy config (.orca-svn.json in the workspace or .svn/orca-svn.json in the WC root). */
  async function configOf(ws: Target): Promise<project.ProjectConfig> {
    let wcRoot: string | undefined
    try {
      wcRoot = (await svn.info(ws.host, ws.path)).root
    } catch {
      wcRoot = undefined
    }
    return project.readConfig(ws.host, [ws.path, wcRoot])
  }

  /** The switch guard: same project only, no secret-file edits, warn on other local changes. */
  const guardSwitch = async (ws: Target, url: string): Promise<project.SwitchCheck> => {
    const { host, path } = ws
    const info = await svn.info(host, path)
    const root = rootOf(info)
    if (!url.startsWith(root)) return { block: 'Switch blocked: the target is in another repository.' }
    const target = url.slice(root.length) || '/'
    const here = project.detectProject(info.relativeUrl)
    if (here) {
      const known = await projectsOf(host, path, root, here.prefix)
      const loc = project.detectProject(info.relativeUrl, known)
      if (loc?.project) {
        const block = project.checkProject(loc.project, target, await project.copySource(host, path, root, target), known)
        if (block) return { block }
      }
    }
    return project.checkLocalChanges(await svn.status(host, path, options.statusTimeoutMs))
  }
  orca.panels.handle('svn.switchCheck', async ({ lane }) => {
    const ws = await target()
    const url = laneUrl(lane)
    return svnInvalid(() => guardSwitch(ws, url))
  })
  orca.panels.handle('svn.branchCreate', async ({ name, message }) => {
    const ws = await target()
    return svnInvalid(async () => {
      const info = await svn.info(ws.host, ws.path)
      const root = rootOf(info)
      const scope = await project.projectScope(ws.host, ws.path, root, info.relativeUrl, await configOf(ws))
      if (!scope) throw invalid('New branch needs a project working copy (^/trunk/<project> or one of its branches).')
      const r = await project.createBranch(ws.host, ws.path, root, scope, name, message)
      forgetHeads()
      return { message: `Created ^${r.path}${r.revision != null ? ` at r${r.revision}` : ''} from ^${scope.trunkPath}.`, path: r.path, revision: r.revision }
    })
  })

  // ---------- Task branches ----------
  /** This working copy's project scope and where its task branches go ("^/…" paths without "^"). */
  const taskScope = async (ws: Target) => {
    const info = await svn.info(ws.host, ws.path)
    const root = rootOf(info)
    const config = await configOf(ws)
    const scope = await project.projectScope(ws.host, ws.path, root, info.relativeUrl, config)
    if (!scope || (scope.loc.line !== 'trunk' && scope.loc.line !== 'branch'))
      throw invalid('New task branch needs a project working copy: ^/trunk/<project> or one of its branches.')
    return { root, scope, base: config.branchesPath ?? project.branchesBase(scope.loc) }
  }
  orca.panels.handle('svn.taskBranchInfo', async () => {
    const ws = await target()
    return svnInvalid(async () => {
      const t = await taskScope(ws)
      return { project: t.scope.loc.project, base: `^${t.base}`, trunk: `^${t.scope.trunkPath}` }
    })
  })
  orca.panels.handle('svn.taskBranchCreate', async ({ type, name, message }) => {
    const n = taskBranchName(type, typeof name === 'string' ? name : '')
    if ('error' in n) throw invalid(n.error)
    const ws = await target()
    return svnInvalid(async () => {
      const t = await taskScope(ws)
      if (t.scope.branches.some((b) => b.name === n.name)) throw invalid(`Branch ${n.name} already exists in ^${t.base}.`)
      const msg = message?.trim() || `Create ${type} branch ${n.name} for ${t.scope.loc.project} from ^${t.scope.trunkPath}`
      const r = await project.createBranch(ws.host, ws.path, t.root, t.scope, n.name, msg, t.base)
      forgetHeads()
      await listBranches(ws)
      const lane = `b:${n.name}`
      const url = branchUrls.get(lane) ?? t.root.replace(/\/+$/, '') + r.path
      branchUrls.set(lane, url)
      const folder = await project.checkoutFolder(ws.path, n.name, (f) => ws.host.exists(f), ws.host.path)
      // The branch exists now: an unsafe folder name only drops the paste-ready command.
      let command: string
      try {
        command = project.checkoutCommand(url, folder)
      } catch (err) {
        command = `# ${errText(err)}`
      }
      return {
        message: `Created ^${r.path}${r.revision != null ? ` at r${r.revision}` : ''} from ^${t.scope.trunkPath}.`,
        name: n.name,
        path: `^${r.path}`,
        lane,
        revision: r.revision,
        checkout: { folder, command },
        workspaceNote: WORKSPACE_NOTE
      }
    })
  })
  orca.panels.handle('svn.taskBranchSwitch', async ({ lane }) => {
    const pre = await target()
    if (typeof lane !== 'string' || !lane.startsWith('b:')) throw invalid('Pick a task branch.')
    if (!branchUrls.has(lane)) await svnInvalid(() => listBranches(pre))
    const url = laneUrl(lane)
    const blockers = project.switchBlockers(await svnInvalid(() => svn.status(pre.host, pre.path, options.statusTimeoutMs)))
    if (blockers.length)
      return { blockers, block: `Commit or revert local changes first (${blockers.length} changed). Unversioned files stay and do not block.` }
    const check = await svnInvalid(() => guardSwitch(pre, url))
    if (check.block) return { blockers: [], block: check.block }
    const r = await act((ws) => svn.switchTo(ws.host, ws.path, url), (rev) => `Switched to ${lane.slice(2)}${rev != null ? ` at r${rev}` : ''}.`)
    return { blockers: [], result: { message: r.message, state: r.state } }
  })
  orca.panels.handle('svn.taskBranchCheckout', async ({ lane }) => {
    const ws = await target()
    if (typeof lane !== 'string' || !lane.startsWith('b:')) throw invalid('Pick a task branch.')
    if (!branchUrls.has(lane)) await svnInvalid(() => listBranches(ws))
    const url = laneUrl(lane)
    const folder = await svnInvalid(async () => project.checkoutFolder(ws.path, lane.slice(2), (f) => ws.host.exists(f), ws.host.path))
    const command = await svnInvalid(async () => project.checkoutCommand(url, folder))
    const tag = tagOf(ws.host)
    if (tag) {
      // Orca refuses terminals in a remote workspace: the worker checks out on the VM itself.
      const revision = await svnInvalid(() => svn.checkout(ws.host, ws.host.path.dirname(folder), url, folder))
      return { folder, command, ran: { host: tag.label, revision } }
    }
    const { terminalId } = await orca.host.call('terminal.create', { workspaceId: ws.workspaceId, title: `svn checkout ${lane.slice(2)}`, command })
    return { terminalId, folder, command }
  })

  orca.panels.handle('svn.branches', async () => {
    const ws = await target()
    return svnInvalid(() => listBranches(ws))
  })
  /** Fills branchUrls with this project's trunk and branches and returns the switcher targets. */
  async function listBranches(ws: Target) {
    const { host, path } = ws
    const info = await svn.info(host, path)
    const root = rootOf(info)
    const current = '/' + info.relativeUrl.replace(/^\^/, '').split('/').filter(Boolean).join('/')
    const urlOf = (p: string) => root.replace(/\/+$/, '') + p
    const lines: { id: string; name: string; path: string }[] = []
    const scope = await project.projectScope(host, path, root, info.relativeUrl, await configOf(ws))
    if (scope) {
      lines.push({ id: 'trunk', name: 'trunk', path: scope.trunkPath })
      for (const b of [...scope.branches].sort((x, y) => x.name.localeCompare(y.name))) lines.push({ id: `b:${b.name}`, name: b.name, path: b.path })
    } else {
      const layout = parseLayout(info.relativeUrl)
      if (layout) {
        lines.push({ id: 'trunk', name: 'trunk', path: `${layout.prefix}/trunk${layout.suffix}` })
        const ls = await svn.list(host, path, urlOf(`${layout.prefix}/branches`)).catch(() => [])
        for (const e of ls.filter((e) => e.kind === 'dir').sort((x, y) => x.name.localeCompare(y.name)))
          lines.push({ id: `b:${e.name}`, name: e.name, path: `${layout.prefix}/branches/${e.name}${layout.suffix}` })
      }
    }
    branchUrls = new Map(lines.map((l) => [l.id, urlOf(l.path)]))
    return { targets: lines.map((l) => ({ id: l.id, name: l.name, current: l.path === current })) }
  }

  // ---------- Merge requests ----------
  /** Branch lane and its trunk as URLs and ^/ paths; loads the branch list when needed. */
  const mergePair = async (ws: Target, lane: string) => {
    if (typeof lane !== 'string' || !lane.startsWith('b:')) throw invalid('Pick a branch to review.')
    if (!branchUrls.has(lane) || !branchUrls.has('trunk')) await listBranches(ws)
    const source = branchUrls.get(lane)
    const target = branchUrls.get('trunk')
    if (!source || !target) throw invalid('Unknown branch; reload the branches.')
    const info = await svn.info(ws.host, ws.path)
    const root = rootOf(info).replace(/\/+$/, '')
    const rel = (u: string) => (u.startsWith(root) ? u.slice(root.length) || '/' : u)
    return { source, target, info, sourcePath: rel(source), targetPath: rel(target) }
  }
  orca.panels.handle('svn.mergeRequest', async ({ lane }) => {
    const ws = await target()
    return svnInvalid(async () => {
      const p = await mergePair(ws, lane)
      const { commits, files } = await merge.pending(ws.host, ws.path, p.source, p.sourcePath, p.target)
      const check = merge.checkTarget(p.info.url, p.target, await svn.status(ws.host, ws.path, options.statusTimeoutMs))
      const extra = check ? { block: check.block, ...(check.blockers.length ? { blockers: check.blockers } : {}) } : {}
      return { lane, source: `^${p.sourcePath}`, target: `^${p.targetPath}`, commits, files, ...extra }
    })
  })
  orca.panels.handle('svn.mergeDiff', async ({ lane }) => {
    const ws = await target()
    return svnInvalid(async () => {
      const p = await mergePair(ws, lane)
      const out = await svn.svn(ws.host, ['diff', `--old=${p.target}`, `--new=${p.source}`], ws.path, svn.LONG_TIMEOUT_MS)
      const max = 20_000_000
      const header = `# ^${p.targetPath} -> ^${p.sourcePath}\n` + (out.length > max ? '# Cut off at 20 MB.\n' : '') + '\n'
      const name = `merge-${lane.replace(/^b:/, '').replace(/[^\w.-]+/g, '_')}.svndiff`
      return openDiffTab(ws, p.info.root, name, header + (out.slice(0, max) || '# No differences.\n'))
    })
  })
  orca.panels.handle('svn.mergeAccept', async ({ lane }) => {
    const pre = await target()
    const p = await svnInvalid(() => mergePair(pre, lane))
    const check = merge.checkTarget(p.info.url, p.target, await svnInvalid(() => svn.status(pre.host, pre.path, options.statusTimeoutMs)))
    if (check) throw invalid(check.block)
    const revs = await svnInvalid(() => merge.eligibleRevisions(pre.host, pre.path, p.source, p.target))
    if (!revs.length) throw invalid('Nothing to merge: trunk already has every commit of this branch.')
    const commitMessage = merge.mergeMessage(`^${p.sourcePath}`, `^${p.targetPath}`, revs)
    const r = await act(
      async (ws) => {
        await svn.update(ws.host, ws.path)
        return merge.mergeInto(ws.host, ws.path, p.source)
      },
      (m) =>
        m.conflicts.length
          ? `Merged with conflicts in ${m.conflicts.join(', ')}. Resolve them, then commit.`
          : 'Merged into the working copy. Review the changes, then commit.'
    )
    return { message: r.message, state: r.state, conflicts: r.value?.conflicts ?? [], commitMessage }
  })

  orca.panels.handle('svn.switch', async ({ lane }) => {
    const url = laneUrl(lane)
    const pre = await target()
    const check = await svnInvalid(() => guardSwitch(pre, url))
    if (check.block) throw invalid(check.block)
    const { message, state } = await act((ws) => svn.switchTo(ws.host, ws.path, url), (r) => `Switched to ${lane.replace(/^b:/, '')}${r != null ? ` at r${r}` : ''}.`)
    return { message, state }
  })

  orca.panels.handle('svn.ignore', async ({ files, target }) => {
    if (target !== 'git' && target !== 'svn' && target !== 'both') throw invalid('Bad ignore target.')
    const { message, state } = await act(
      async (ws) => {
        const parts: string[] = []
        if (target !== 'svn') {
          const added = await svn.ignoreGit(ws.host, ws.path, files)
          parts.push(added.length ? `Added ${added.join(', ')} to .gitignore.` : 'Already in .gitignore.')
        }
        if (target !== 'git') {
          const added = await svn.ignoreSvn(ws.host, ws.path, files)
          parts.push(added.length ? `Added ${added.join(', ')} to svn:ignore.` : 'Already in svn:ignore.')
        }
        return parts
      },
      (parts) => parts.join(' ')
    )
    return { message, state }
  })

  orca.events.on('workspace.changed', () => void refresh())
  // A save in a remote workspace refreshes it once written, without waiting for the next poll
  // (network mounts, no inotifywait). The hook never holds the save back.
  let afterSave: ReturnType<typeof setTimeout> | undefined
  orca.hooks.on('editor.save.before', (event, next) => {
    if (event.workspaceId) {
      if (afterSave) clearTimeout(afterSave)
      const id = event.workspaceId
      afterSave = setTimeout(() => {
        afterSave = undefined
        void (async () => {
          const ws = await focused(orca).catch(() => null)
          if (active && ws && isRemote(ws) && ws.workspaceId === id) await post()
        })()
      }, options.saveRefreshMs)
    }
    return next()
  })

  const notify = async (body: string) => {
    await orca.host.call('notifications.show', { title: 'SVN', body })
    return body
  }
  orca.commands.register('svn.update', async () => {
    try {
      return await notify((await doUpdate()).message)
    } catch (err) {
      return notify(errText(err))
    }
  })
  orca.commands.register('svn.commit', async () => {
    orca.panels.post('svn.showCommit', {})
    return notify('Tick files and write a message in the SVN panel, then press Commit.')
  })
  orca.commands.register('svn.newTaskBranch', async () => {
    orca.panels.post('svn.showTaskBranch', {})
    return notify('Pick feature or fix and a short name in the SVN panel, then press Create.')
  })
  orca.commands.register('svn.refresh', async () => {
    await refresh()
    return 'Refreshed'
  })
  orca.commands.register('svn.log', async () => {
    try {
      await openTerminal('svn log', 'svn log -l 20')
      return 'Opened svn log'
    } catch (err) {
      return notify(errText(err))
    }
  })
}
