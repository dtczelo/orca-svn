// The SSH transport for remote working copies, and the only module that writes shell. Every
// remote operation is one POSIX sh script sent on the stdin of `ssh … <target> /bin/sh -s`: the
// remote command never changes, so the VM's login shell never re-parses our arguments, and every
// value goes through `shq`. Authentication is the user's own ssh setup (keys, agent, ~/.ssh/config):
// BatchMode means ssh never prompts, and nothing here stores a password or weakens host key checks.
import { spawn, type ChildProcess } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { SvnError, type RunResult } from './host'

/** How to reach a remote working copy: an ssh destination (`user@vm` or a ~/.ssh/config alias),
 *  an optional port and an optional path to svn on the VM. */
export type SshConfig = { target: string; port?: number; svn?: string }

/** Runs `script` with `/bin/sh -s` on the configured machine. Resolves with the script's exit code,
 *  255 when ssh itself failed; rejects only when ssh cannot start or the local timeout fires. */
/** Runs `script` on the VM. timeoutMs <= 0 means no limit (a watch session); aborting `signal`
 *  kills ssh and resolves with whatever ran. */
export type SshTransport = (
  config: SshConfig,
  script: string,
  timeoutMs: number,
  onOutput?: (text: string) => void,
  signal?: AbortSignal
) => Promise<RunResult>

/** Single-quotes a value for POSIX sh: the only way a value may enter a script. sh cannot carry
 *  a NUL at all, so a value with one is refused rather than silently cut. */
export const shq = (s: string): string => {
  if (s.includes('\0')) throw new SvnError('A value with a NUL character cannot be sent to the remote machine.', 'other')
  return `'${s.replace(/'/g, `'\\''`)}'`
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x1f\x7f]/

/** Why `config` cannot be used, or null. Refuses anything ssh could read as an option. */
export function checkConfig(config: unknown): string | null {
  if (!config || typeof config !== 'object') return 'Enter an SSH target.'
  const c = config as Partial<SshConfig>
  const t = typeof c.target === 'string' ? c.target.trim() : ''
  if (!t) return 'Enter an SSH target (user@host or a Host from ~/.ssh/config).'
  if (t.startsWith('-')) return 'The SSH target cannot start with "-".'
  if (/\s/.test(t) || CONTROL.test(t)) return 'The SSH target cannot contain spaces or control characters.'
  if (t.length > 255) return 'The SSH target is too long.'
  if (c.port !== undefined && c.port !== null && !(Number.isInteger(c.port) && c.port > 0 && c.port < 65536)) return 'The port must be a number from 1 to 65535.'
  if (c.svn !== undefined && c.svn !== null && c.svn !== '') {
    if (typeof c.svn !== 'string' || CONTROL.test(c.svn) || c.svn.startsWith('-')) return 'Bad path to svn.'
    if (!c.svn.startsWith('/')) return 'The path to svn must be absolute (e.g. /usr/bin/svn), or empty to use svn from PATH.'
    if (c.svn.endsWith('/'))
      return 'The path to svn is the svn program (e.g. /usr/bin/svn), not a folder: leave it empty to use svn from PATH. The working copy is the workspace folder.'
  }
  return null
}

/** A checked, trimmed copy of `config`; throws `SvnError('ssh-config')` when it is unusable. */
export function normalizeConfig(config: unknown): SshConfig {
  const why = checkConfig(config)
  if (why) throw new SvnError(why, 'ssh-config')
  const c = config as SshConfig
  return { target: c.target.trim(), ...(c.port ? { port: c.port } : {}), ...(c.svn ? { svn: c.svn } : {}) }
}

/** Shown in the panel: "user@vm" or "user@vm:2222". */
export const configLabel = (c: SshConfig) => (c.port && c.port !== 22 ? `${c.target}:${c.port}` : c.target)

export function sshArgs(config: SshConfig): string[] {
  return [
    '-T',
    // No escape character: the scripts on stdin carry user text, and a line "~." must stay text.
    '-e', 'none',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ForwardAgent=no',
    '-o', 'ClearAllForwardings=yes',
    ...(config.port ? ['-p', String(config.port)] : []),
    '--',
    config.target,
    '/bin/sh -s'
  ]
}

/** Win32-OpenSSH, not Git's ssh (which cannot read `IdentityFile D:…`). */
export function sshBinary(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  if (platform !== 'win32') return 'ssh'
  return `${env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows'}\\System32\\OpenSSH\\ssh.exe`
}

/** Orca starts the worker with a stripped environment; Win32-OpenSSH then exits 255 without a
 *  word. PROGRAMDATA (its global config folder) is what it needs back. */
export function sshEnv(env: NodeJS.ProcessEnv = process.env, platform = process.platform): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env }
  if (platform === 'win32') {
    const drive = env.SystemDrive ?? env.SYSTEMDRIVE ?? 'C:'
    if (!out.PROGRAMDATA && !out.ProgramData) out.PROGRAMDATA = `${drive}\\ProgramData`
  }
  if (!out.HOME && platform !== 'win32') out.HOME = homedir()
  return out
}

/** Starts a script runner on the VM: the system OpenSSH client, no local shell. */
export type Spawner = (config: SshConfig) => { child: ChildProcess; bin: string }
export const sshSpawn: Spawner = (config) => {
  const bin = sshBinary()
  return { child: spawn(bin, sshArgs(config), { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: sshEnv() }), bin }
}

/** Why the runner did not start. */
export function spawnError(e: NodeJS.ErrnoException, bin: string): SvnError {
  return e.code === 'ENOENT'
    ? new SvnError(`The OpenSSH client was not found (${bin}). On Windows, add the "OpenSSH Client" optional feature.`, 'ssh-config')
    : new SvnError(`Could not start ssh: ${e.message}`, 'ssh-config')
}

/** One ssh connection per script: for streamed output (commit), watch sessions, and as the
 *  model the session transport (src/sshSession.ts) keeps to. */
export const sshTransport: SshTransport = (config, script, timeoutMs, onOutput, signal) =>
  new Promise((done, fail) => {
    const { child, bin } = sshSpawn(config)
    collect(child, script, timeoutMs, onOutput, done, fail, bin, signal)
  })

/** Wires a spawned script runner (ssh, or `sh -s` in tests) to a RunResult. */
export function collect(
  child: ChildProcess,
  script: string,
  timeoutMs: number,
  onOutput: ((text: string) => void) | undefined,
  done: (r: RunResult) => void,
  fail: (e: Error) => void,
  bin: string,
  signal?: AbortSignal
): void {
  const out: Buffer[] = []
  const err: Buffer[] = []
  const liveOut = new StringDecoder('utf8')
  const liveErr = new StringDecoder('utf8')
  let timedOut = false
  let settled = false
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true
          child.kill()
        }, timeoutMs)
      : undefined
  const abort = () => child.kill()
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  child.stdout?.on('data', (d: Buffer) => {
    out.push(d)
    if (onOutput) onOutput(liveOut.write(d))
  })
  child.stderr?.on('data', (d: Buffer) => {
    err.push(d)
    if (onOutput) onOutput(liveErr.write(d))
  })
  child.on('error', (e: NodeJS.ErrnoException) => {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
    if (settled) return
    settled = true
    fail(spawnError(e, bin))
  })
  child.on('close', (code) => {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
    if (settled) return
    settled = true
    if (timedOut) return fail(new SvnError(`The remote command timed out after ${Math.round(timeoutMs / 1000)} s.`, 'timeout'))
    done({ stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), code: code ?? 255 })
  })
  child.stdin?.on('error', () => {})
  child.stdin?.end(script, 'utf8')
}

/** svn on a VM without the user's locale (e.g. fr_FR not generated) prints these on every call. */
const LOCALE_NOISE = [/^svn: warning: cannot set LC_CTYPE locale/, /^svn: warning: environment variable \w+ is/, /^svn: warning: please check that your locale name is correct/]
export function stripLocaleWarnings(stderr: string): string {
  if (!stderr.includes('warning')) return stderr
  return stderr
    .split('\n')
    .filter((l) => !LOCALE_NOISE.some((re) => re.test(l)))
    .join('\n')
}

/** The ssh failure behind exit code 255, as an actionable SvnError; null for other codes. */
export function mapSshError(stderr: string, code: number, target: string): SvnError | null {
  if (code !== 255) return null
  const text = stderr.trim()
  const last = text.split(/\r?\n/).filter(Boolean).pop() ?? ''
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed|No .*host key is known/i.test(text))
    return new SvnError(`The host key of ${target} is unknown or has changed. Connect once from a terminal (ssh ${target}) and check the key; this plugin never accepts host keys by itself.`, 'ssh-hostkey', last)
  if (/Permission denied|Too many authentication failures|no such identity|Load key .*: /i.test(text))
    return new SvnError(`SSH refused the login to ${target}. Use key authentication: load the key in ssh-agent or set IdentityFile in ~/.ssh/config (passwords cannot be typed here).`, 'ssh-auth', last)
  if (/Could not resolve hostname|Connection timed out|timed out|Connection refused|No route to host|Network is unreachable|Connection reset|Connection closed/i.test(text))
    return new SvnError(`Cannot reach ${target}: ${last.replace(/^ssh: /, '')}`, 'ssh-unreachable', last)
  if (!text) return new SvnError(`ssh to ${target} failed without a message (exit 255). Check that \`ssh ${target}\` works in a terminal.`, 'ssh-config')
  return new SvnError(`ssh to ${target} failed: ${last}`, 'ssh-config', last)
}

/** Concrete `Host` aliases of an ssh_config text (patterns with * ? ! are left out). */
export function sshConfigHosts(text: string): string[] {
  const hosts = new Set<string>()
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*Host\s+(.+?)\s*$/i.exec(line)
    if (!m) continue
    for (const h of m[1].split(/\s+/)) if (h && !/[*?!]/.test(h) && !checkConfig({ target: h })) hosts.add(h)
  }
  return [...hosts]
}

/** Aliases from the user's ~/.ssh/config, for the target picker; empty when there is none. */
export async function readSshConfigHosts(): Promise<string[]> {
  try {
    return sshConfigHosts(await readFile(join(homedir(), '.ssh', 'config'), 'utf8'))
  } catch {
    return []
  }
}

// ---------- Scripts ----------

/** Wraps a script body: `{ … }` makes sh read all of it before running anything, `exec </dev/null`
 *  keeps commands from eating the rest of stdin, and svn speaks English (LC_MESSAGES=C) while file
 *  names keep the VM's encoding (LC_ALL moves to LC_CTYPE; never LC_ALL=C). */
export function script(body: string): string {
  return [
    '{ exec </dev/null',
    'if [ -n "${LC_ALL:-}" ]; then LC_CTYPE=${LC_CTYPE:-$LC_ALL}; export LC_CTYPE; unset LC_ALL; fi',
    'LC_MESSAGES=C; export LC_MESSAGES',
    body,
    '}',
    ''
  ].join('\n')
}

/** Exit codes the scripts reserve. */
export const EXIT_NO_CWD = 97
export const EXIT_TIMEOUT = 124

/** `cd` into the working copy, or exit 97. */
export const cdLine = (cwd: string) => `cd -- ${shq(cwd)} 2>/dev/null || { echo "No such folder: "${shq(cwd)} >&2; exit ${EXIT_NO_CWD}; }`

/** One svn command line; `fileVar` arguments (see `withFile`) are spliced as "$f". With coreutils'
 *  `timeout` on the VM, svn is stopped there too when it runs too long. */
export function svnLine(svn: string, args: string[], timeoutMs: number, fileMark?: string): string {
  const quoted = args.map((a) => (fileMark && a.includes(fileMark) ? a.split(fileMark).map(shq).join('"$f"') : shq(a))).join(' ')
  const secs = Math.max(1, Math.ceil(timeoutMs / 1000))
  return `if command -v timeout >/dev/null 2>&1; then timeout -s TERM ${secs} ${shq(svn)} ${quoted}; else ${shq(svn)} ${quoted}; fi`
}

/** Writes `text` to a private temp file "$f" (removed on exit), then runs `body`. */
export function withFile(text: string, body: string): string {
  return [
    'f=$(umask 077; mktemp "${TMPDIR:-/tmp}/orca-svn.XXXXXXXX") || { echo "mktemp failed" >&2; exit 96; }',
    `trap 'rm -f "$f"' EXIT`,
    `printf '%s' ${shq(text)} > "$f" || exit 96`,
    body
  ].join('\n')
}

/** Marks the start of a request's answer in a session's stdout. */
export const FRAME = '@@orca-svn-frame'

/** First lines of a session shell (`sh -s` that stays open): svn in English, and a private folder
 *  for each request's output, removed when the session's stdin closes. */
export function sessionPreamble(): string {
  return [
    'if [ -n "${LC_ALL:-}" ]; then LC_CTYPE=${LC_CTYPE:-$LC_ALL}; export LC_CTYPE; unset LC_ALL; fi',
    'LC_MESSAGES=C; export LC_MESSAGES',
    'd=$(umask 077; mktemp -d "${TMPDIR:-/tmp}/orca-svn-s.XXXXXXXX") || exit 96',
    `trap 'rm -rf "$d"' EXIT`,
    ''
  ].join('\n')
}

/** One request in a session: `wrapped` (from `script()`) runs in a subshell, so its `exit`,
 *  `trap` and `exec </dev/null` stay there; its output goes to files, then one frame line
 *  "FRAME <id> <exit code> <stdout bytes> <stderr bytes>" and both outputs follow on stdout. */
export function sessionRequest(id: number, wrapped: string): string {
  return [
    '(',
    wrapped,
    ') >"$d/o" 2>"$d/e" </dev/null',
    `c=$?; printf '%s %s %s %s %s\\n' '${FRAME}' ${Math.floor(id)} "$c" "$(wc -c <"$d/o" | tr -d ' ')" "$(wc -c <"$d/e" | tr -d ' ')"; cat "$d/o" "$d/e"`,
    ''
  ].join('\n')
}

/** First line of a watch session: inotify events follow, one line each. */
export const WATCH_INOTIFY = 'orca-svn-watch: inotify'
/** First line when inotify cannot be used ("orca-svn-watch: poll <why>"): the session ends and the caller polls. */
export const WATCH_POLL = 'orca-svn-watch: poll'
/** Heartbeat: writing it fails once ssh is gone, which ends the session and inotifywait with it. */
export const WATCH_ALIVE = 'orca-svn-watch: alive'
/** File systems where inotify misses edits made from another machine (a mount of another VM's
 *  working copy, for instance); `stat -f -c %T` names. */
const NETWORK_FS = ['nfs*', 'cifs', 'smb*', 'fuse*', '9p', 'v9fs', 'ceph', 'gluster*', 'afs', 'coda', 'ncpfs', 'davfs*', 'lustre', 'gpfs']

/** The watch script's network check, for reports: `fs` as `stat -f -c %T` prints it. */
export const isNetworkFs = (fs: string) => NETWORK_FS.some((p) => (p.endsWith('*') ? fs.startsWith(p.slice(0, -1)) : fs === p))

/** A long-running watch of `dir`: prints WATCH_INOTIFY then a line per file event outside
 *  .svn/ and .orca-svn-diffs/, or WATCH_POLL and exits when inotifywait is missing or the folder
 *  is on a network file system. */
export function watchBody(dir: string, heartbeatS = 30): string {
  return [
    cdLine(dir),
    `case "$(stat -f -c %T . 2>/dev/null)" in ${NETWORK_FS.join('|')}) echo '${WATCH_POLL} network-fs'; exit 0 ;; esac`,
    `command -v inotifywait >/dev/null 2>&1 || { echo '${WATCH_POLL} no-inotifywait'; exit 0; }`,
    `inotifywait -m -r -q -e modify,create,delete,move --exclude '(^|/)\\.(svn|orca-svn-diffs)(/|$)' --format x . &`,
    'w=$!',
    `trap 'kill "$w" 2>/dev/null' EXIT HUP INT TERM PIPE`,
    `echo '${WATCH_INOTIFY}'`,
    `while kill -0 "$w" 2>/dev/null; do sleep ${Math.max(1, Math.floor(heartbeatS))}; echo '${WATCH_ALIVE}' || break; done`
  ].join('\n')
}
