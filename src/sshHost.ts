// The Host for a working copy on another machine, reached with the system ssh client (src/ssh.ts).
// Every operation is a single script, so a multi-step one (write a temp file, run svn, remove the
// file) is one round trip; the worker's transport runs it on a persistent session (sshSession.ts).
import { posix } from 'node:path'
import { randomBytes } from 'node:crypto'
import { SvnError, type FolderWatch, type Host, type IgnoreCheck, type RunResult } from './host'
import {
  EXIT_NO_CWD,
  EXIT_TIMEOUT,
  WATCH_ALIVE,
  WATCH_INOTIFY,
  WATCH_POLL,
  cdLine,
  configLabel,
  mapSshError,
  script,
  shq,
  sshTransport,
  stripLocaleWarnings,
  svnLine,
  watchBody,
  withFile,
  type SshConfig,
  type SshTransport
} from './ssh'

/** Extra time the local ssh gets over the remote `timeout`: the handshake and the way back. */
const SSH_GRACE_MS = 20_000
const SHORT_MS = 30_000

/** Refresh period when inotify is not available on the VM (or the folder is a network mount). */
export const POLL_MS = 30_000
/** Backoff before reconnecting a dropped watch session: 5 s, 10 s, 20 s… up to a minute. */
export const watchRetryMs = (n: number) => Math.min(60_000, 5_000 * 2 ** Math.max(0, n - 1))

const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function sshHost(
  config: SshConfig,
  transport: SshTransport = sshTransport,
  opts: { pollMs?: number } = {}
): Host & { readonly config: SshConfig; readonly label: string } {
  const label = configLabel(config)
  const svnBin = config.svn || 'svn'

  /** Runs a script body; ssh failures (exit 255) throw, svn's locale noise is dropped. */
  const exec = async (body: string, timeoutMs = SHORT_MS, onOutput?: (text: string) => void): Promise<RunResult> => {
    const r = await transport(config, script(body), timeoutMs + SSH_GRACE_MS, onOutput)
    const sshErr = mapSshError(r.stderr, r.code, label)
    if (sshErr) throw sshErr
    return { ...r, stderr: stripLocaleWarnings(r.stderr) }
  }
  /** Turns the reserved exit codes of an svn script into errors. */
  const svnResult = (r: RunResult, args: string[], cwd: string, timeoutMs: number): RunResult => {
    if (r.code === EXIT_NO_CWD) throw new SvnError(`The folder ${cwd} does not exist on ${label}.`, 'not-wc')
    if (r.code === 127 || r.code === 126)
      throw new SvnError(`svn was not found on ${label} (${svnBin}). Install Subversion there, or set the path to svn in the SSH settings.`, 'missing')
    if (r.code === EXIT_TIMEOUT) throw new SvnError(`svn ${args.find((a) => !a.startsWith('-')) ?? ''} timed out after ${Math.round(timeoutMs / 1000)} s.`, 'timeout')
    return r
  }

  const gitIgnored: IgnoreCheck = async (cwd, paths) => {
    if (!paths.length) return new Set()
    const list = `printf '%s\\000' ${paths.map(shq).join(' ')}`
    const body = [
      'command -v git >/dev/null 2>&1 || exit 0',
      cdLine(cwd),
      `if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then ${list} | git check-ignore --no-index -z --stdin; exit $?; fi`,
      'd=$(mktemp -d "${TMPDIR:-/tmp}/orca-svn-git.XXXXXXXX") || exit 0',
      `trap 'rm -rf "$d"' EXIT`,
      'git init -q --bare "$d" >/dev/null 2>&1 || exit 0',
      `${list} | git --git-dir="$d" --work-tree=. check-ignore --no-index -z --stdin`
    ].join('\n')
    try {
      const r = await exec(body)
      if (r.code !== 0) return new Set()
      return new Set(r.stdout.split('\0').filter(Boolean))
    } catch {
      return new Set()
    }
  }

  const check = (r: RunResult, what: string) => {
    if (r.code !== 0) throw new SvnError(`${what} on ${label} failed: ${r.stderr.trim().split('\n').pop() || `exit ${r.code}`}`, 'other')
  }

  return {
    kind: 'ssh',
    key: `ssh ${config.target}:${config.port ?? 22}`,
    path: posix,
    config,
    label,
    async run(args, cwd, timeoutMs, onOutput) {
      const r = await exec(`${cdLine(cwd)}\n${svnLine(svnBin, args, timeoutMs)}`, timeoutMs, onOutput)
      return svnResult(r, args, cwd, timeoutMs)
    },
    async runWithText(text, args, cwd, timeoutMs, onOutput) {
      const mark = `@orca-svn-file-${randomBytes(8).toString('hex')}@`
      const argv = args(mark)
      const r = await exec(withFile(text, `${cdLine(cwd)}\n${svnLine(svnBin, argv, timeoutMs, mark)}`), timeoutMs, onOutput)
      if (r.code === 96) throw new SvnError(`Could not write a temporary file on ${label}: ${r.stderr.trim()}`, 'other')
      return svnResult(r, argv, cwd, timeoutMs)
    },
    gitIgnored,
    async readText(file) {
      const r = await exec(`[ -f ${shq(file)} ] || exit 3\ncat -- ${shq(file)}`)
      return r.code === 0 ? r.stdout : null
    },
    async writeText(file, text) {
      check(await exec(`mkdir -p -- ${shq(posix.dirname(file))} && printf '%s' ${shq(text)} > ${shq(file)}`), `Writing ${file}`)
    },
    async appendText(file, text) {
      check(await exec(`printf '%s' ${shq(text)} >> ${shq(file)}`), `Writing ${file}`)
    },
    async exists(file) {
      return (await exec(`[ -e ${shq(file)} ] || [ -L ${shq(file)} ]`)).code === 0
    },
    async isLink(path) {
      return (await exec(`[ -L ${shq(path)} ]`)).code === 0
    },
    async pruneNewest(dir, suffixes, keep) {
      const names = `^[A-Za-z0-9_.-]+(${suffixes.map(reEscape).join('|')})$`
      const body = [
        `cd -- ${shq(dir)} 2>/dev/null || exit 0`,
        `ls -t | grep -E ${shq(names)} | tail -n +${Math.max(0, Math.floor(keep)) + 1} | while IFS= read -r n; do rm -f -- "$n"; done`
      ].join('\n')
      await exec(body)
    },
    watch(dir, onChange, onError, delayMs) {
      return watchRemote(transport, config, dir, onChange, onError, delayMs, opts.pollMs ?? POLL_MS)
    }
  }
}


/** inotifywait over a long ssh session (each event line, debounced, calls onChange); polling every
 *  pollMs when inotify is not usable there or while the session is down, with reconnects backing
 *  off. onError only when the folder is gone. */
export function watchRemote(
  transport: SshTransport,
  config: SshConfig,
  dir: string,
  onChange: () => void,
  onError: (err: Error) => void,
  delayMs: number,
  pollMs: number
): FolderWatch {
  let closed = false
  let ctrl: AbortController | null = null
  let debounce: ReturnType<typeof setTimeout> | undefined
  let poll: ReturnType<typeof setInterval> | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  /** Dropped sessions in a row; a reconnect after one refreshes, since events were missed. */
  let drops = 0
  const fire = () => {
    if (debounce) clearTimeout(debounce)
    debounce = setTimeout(() => {
      debounce = undefined
      if (!closed) onChange()
    }, delayMs)
  }
  const startPoll = () => {
    if (poll || closed) return
    poll = setInterval(() => !closed && onChange(), pollMs)
    poll.unref?.()
  }
  const stopPoll = () => {
    if (poll) clearInterval(poll)
    poll = undefined
  }
  const connect = () => {
    if (closed) return
    retry = undefined
    const session = new AbortController()
    ctrl = session
    let mode: 'inotify' | 'poll' | null = null
    let buf = ''
    const onOutput = (text: string) => {
      if (closed || ctrl !== session) return
      const lines = (buf + text).split('\n')
      buf = lines.pop() ?? ''
      for (const raw of lines) {
        const line = raw.trim()
        if (!line || line === WATCH_ALIVE) continue
        if (line === WATCH_INOTIFY) {
          mode = 'inotify'
          stopPoll()
          if (drops > 0) fire()
          drops = 0
        } else if (line.startsWith(WATCH_POLL)) {
          mode = 'poll'
          startPoll()
        } else if (mode === 'inotify') fire()
      }
    }
    const ended = (code: number) => {
      if (closed || ctrl !== session) return
      ctrl = null
      if (code === EXIT_NO_CWD) {
        close()
        onError(new Error(`${dir} does not exist on ${configLabel(config)}.`))
        return
      }
      startPoll()
      // No inotify there: polling it is, no reconnect.
      if (mode === 'poll') return
      drops++
      retry = setTimeout(connect, watchRetryMs(drops))
      retry.unref?.()
    }
    transport(config, script(watchBody(dir)), 0, onOutput, session.signal).then(
      (r) => ended(r.code),
      () => ended(-1)
    )
  }
  const close = () => {
    if (closed) return
    closed = true
    if (debounce) clearTimeout(debounce)
    if (retry) clearTimeout(retry)
    stopPoll()
    ctrl?.abort()
    ctrl = null
  }
  connect()
  return { path: dir, close }
}

/** What "Test connection" found on the machine. */
export type SshProbe = {
  os: string
  user: string
  /** Path of svn on the VM, empty when missing or not a runnable file. */
  svn: string
  /** The configured path to svn is a folder (often the working copy typed in the wrong field). */
  svnIsDir: boolean
  svnVersion: string
  git: boolean
  inotifywait: boolean
  timeout: boolean
  /** The workspace folder exists, its working-copy root (empty when not a working copy) and file system type. */
  folder: boolean
  wcRoot: string
  fs: string
}

/** Connects and reports the tools the plugin uses on the VM (and the workspace folder, if given). */
export async function probe(config: SshConfig, folder: string | null, transport: SshTransport = sshTransport): Promise<SshProbe> {
  const svnBin = config.svn || 'svn'
  const body = [
    'has() { command -v "$1" >/dev/null 2>&1 && echo yes || echo no; }',
    'echo "os=$(uname -sr 2>/dev/null)"',
    'echo "user=$(id -un 2>/dev/null)"',
    // command -v prints an absolute path even when it is a folder: keep only a runnable file.
    `p=$(command -v ${shq(svnBin)} 2>/dev/null); if [ -f "$p" ] && [ -x "$p" ]; then echo "svn=$p"; else echo svn=; fi`,
    ...(svnBin.includes('/') ? [`if [ -d ${shq(svnBin)} ]; then echo svnIsDir=yes; fi`] : []),
    `echo "svnVersion=$(${shq(svnBin)} --version --quiet 2>/dev/null)"`,
    'echo "git=$(has git)"; echo "inotifywait=$(has inotifywait)"; echo "timeout=$(has timeout)"',
    ...(folder
      ? [
          `if [ -d ${shq(folder)} ]; then echo folder=yes; else echo folder=no; fi`,
          `echo "fs=$(stat -f -c %T ${shq(folder)} 2>/dev/null)"`,
          `echo "wcRoot=$(cd -- ${shq(folder)} 2>/dev/null && ${shq(svnBin)} info --non-interactive --show-item wc-root 2>/dev/null)"`
        ]
      : [])
  ].join('\n')
  const r = await transport(config, script(body), SHORT_MS + SSH_GRACE_MS)
  const sshErr = mapSshError(r.stderr, r.code, configLabel(config))
  if (sshErr) throw sshErr
  const kv = new Map<string, string>()
  for (const line of r.stdout.split(/\r?\n/)) {
    const i = line.indexOf('=')
    if (i > 0) kv.set(line.slice(0, i), line.slice(i + 1).trim())
  }
  const yes = (k: string) => kv.get(k) === 'yes'
  return {
    os: kv.get('os') ?? '',
    user: kv.get('user') ?? '',
    svn: kv.get('svn') ?? '',
    svnVersion: kv.get('svnVersion') ?? '',
    svnIsDir: yes('svnIsDir'),
    git: yes('git'),
    inotifywait: yes('inotifywait'),
    timeout: yes('timeout'),
    folder: yes('folder'),
    wcRoot: kv.get('wcRoot') ?? '',
    fs: kv.get('fs') ?? ''
  }
}
