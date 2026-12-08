// Runs the svn CLI through a Host (no shell, always --non-interactive) and parses its XML output.
import * as nodePath from 'node:path'
import type { PlatformPath } from 'node:path'
import { SvnError, type Host, type IgnoreCheck } from './host'
import type { FileStatus, SvnInfo, SvnFile } from './protocol'

export { SvnError, type Host, type IgnoreCheck, type RunResult, type SvnRunner } from './host'
export { defaultRunner, gitIgnored, localHost, svnEnv } from './localHost'

/** Maps svn's stderr to a friendly error. */
export function mapError(stderr: string): SvnError {
  const first = stderr.split(/\r?\n/).find((l) => l.trim()) ?? 'svn failed'
  const has = (...codes: string[]) => codes.some((c) => stderr.includes(c))
  if (has('E155007', 'E155010')) return new SvnError('This folder is not an SVN working copy.', 'not-wc', first)
  if (has('E215004', 'E170001', 'E170013', 'E230001'))
    return new SvnError('SVN needs your login. Run `svn update` once in a terminal and let it save your credentials, then try again.', 'auth', first)
  if (has('E155011', 'E160028', 'E160024', 'E170004', 'out of date', 'out-of-date'))
    return new SvnError('Out of date — run Update first, then commit again.', 'out-of-date', first)
  if (has('E165001', 'E165000') || /\bhook\b/i.test(stderr)) {
    // Hook refusals: the hook's own output is the useful part, so show all of it.
    const text = stderr
      .split(/\r?\n/)
      .map((l) => l.replace(/^svn: E\d+: /, '').trim())
      .filter(Boolean)
      .join('\n')
    return new SvnError(text || first, 'hook', first)
  }
  if (has('E155015', 'remains in conflict', 'E155004'))
    return new SvnError('There are conflicts (or a locked working copy). Resolve them (or run cleanup) first.', 'conflict', first)
  return new SvnError(first.replace(/^svn: /, ''), 'other', first)
}

export const DEFAULT_TIMEOUT_MS = 30_000
export const LONG_TIMEOUT_MS = 10 * 60_000

export async function svn(host: Host, args: string[], cwd: string, timeoutMs = DEFAULT_TIMEOUT_MS, onOutput?: (text: string) => void): Promise<string> {
  const r = await host.run(['--non-interactive', ...args], cwd, timeoutMs, onOutput)
  if (r.code !== 0) throw mapError(r.stderr || r.stdout)
  return r.stdout
}

/** Like `svn`, with `text` in a temporary file whose path `args` receives (svn's `-F`). */
export async function svnWithText(
  host: Host,
  text: string,
  args: (file: string) => string[],
  cwd: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  onOutput?: (text: string) => void
): Promise<string> {
  const r = await host.runWithText(text, (file) => ['--non-interactive', ...args(file)], cwd, timeoutMs, onOutput)
  if (r.code !== 0) throw mapError(r.stderr || r.stdout)
  return r.stdout
}

// ---------- XML ----------

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
export function unescapeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
    return ENTITIES[e] ?? m
  })
}

function attr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}\\s*=\\s*"([^"]*)"`).exec(tag)
  return m ? unescapeXml(m[1]) : undefined
}

function inner(xml: string, name: string): string | undefined {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(xml)
  return m ? unescapeXml(m[1].trim()) : undefined
}

export function parseInfo(xml: string): SvnInfo {
  const entry = /<entry\b[^>]*>/.exec(xml)?.[0] ?? ''
  const commit = /<commit\b[^>]*>/.exec(xml)?.[0] ?? ''
  const rev = Number(attr(entry, 'revision'))
  return {
    url: inner(xml, 'url') ?? '',
    relativeUrl: inner(xml, 'relative-url') ?? '',
    root: inner(xml, 'wcroot-abspath') ?? '',
    revision: Number.isFinite(rev) ? rev : null,
    lastChangedRevision: Number(attr(commit, 'revision')) || null,
    lastAuthor: inner(xml, 'author') ?? null
  }
}

const STATUS_MAP: Record<string, FileStatus | undefined> = {
  modified: 'modified',
  replaced: 'modified',
  added: 'added',
  deleted: 'deleted',
  conflicted: 'conflicted',
  unversioned: 'unversioned',
  missing: 'missing',
  obstructed: 'missing'
}

/** `svn status --xml` → changed files with paths relative to `base` (forward slashes). `p` is the
 *  working copy machine's path rules. */
export function parseStatus(xml: string, base: string, p: PlatformPath = nodePath): SvnFile[] {
  const files: SvnFile[] = []
  const re = /<entry\b([^>]*)>([\s\S]*?)<\/entry>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(xml))) {
    const path = attr(m[1], 'path')
    const wc = /<wc-status\b[^>]*>/.exec(m[2])?.[0]
    if (!path || !wc) continue
    const item = attr(wc, 'item') ?? 'normal'
    const props = attr(wc, 'props') ?? 'none'
    const tree = attr(wc, 'tree-conflicted') === 'true'
    let status: FileStatus | undefined = tree || props === 'conflicted' ? 'conflicted' : STATUS_MAP[item]
    if (!status && props === 'modified') status = 'modified'
    if (!status) continue
    const rel = (p.isAbsolute(path) ? p.relative(base, path) : path).replace(/\\/g, '/')
    if (rel === LOCAL_DIFF_DIR || rel.startsWith(LOCAL_DIFF_DIR + '/')) continue // the plugin's own diff files
    files.push({ path: rel, status })
  }
  return files
}

/** "Committed revision 42." / "Updated to revision 42." / "At revision 42." */
export function parseRevision(out: string): number | null {
  const m = /(?:Committed|Updated to|At|Checked out) revision (\d+)/.exec(out)
  return m ? Number(m[1]) : null
}

/** Paths reported as conflicted by `svn update` ("C  path"). */
export function parseUpdateConflicts(out: string): string[] {
  return out
    .split(/\r?\n/)
    .filter((l) => /^(C|.C|..C| {3}C)\s/.test(l) && !l.startsWith('Conflict'))
    .map((l) => l.slice(5).trim())
    .filter(Boolean)
}

// ---------- Safety ----------

/** Resolves `rel` under `root` with the path rules `p`; throws when it escapes the working copy. */
export function resolveInside(root: string, rel: string, p: PlatformPath = nodePath): string {
  if (typeof rel !== 'string' || !rel.trim()) throw new SvnError('Empty path.', 'other')
  const abs = p.resolve(root, rel)
  const r = p.relative(p.resolve(root), abs)
  if (r.startsWith('..') || p.isAbsolute(r)) throw new SvnError(`Refusing a path outside the working copy: ${rel}`, 'other')
  return abs
}

function safeFiles(host: Host, root: string, files: readonly string[]): string[] {
  if (!files.length) throw new SvnError('No files selected.', 'other')
  return files.map((f) => resolveInside(root, f, host.path))
}

// ---------- Operations (cwd = working copy path) ----------

export async function info(host: Host, cwd: string): Promise<SvnInfo> {
  return parseInfo(await svn(host, ['info', '--xml', '.'], cwd))
}

/** Changed files; those .gitignore matches are flagged `ignored`. The working-copy root (".", where
 *  svn:mergeinfo lands) is never asked: some git versions match it against a blank CRLF line. */
export async function status(
  host: Host,
  cwd: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  ignored: IgnoreCheck = host.gitIgnored
): Promise<SvnFile[]> {
  const files = parseStatus(await svn(host, ['status', '--xml', '.'], cwd, timeoutMs), cwd, host.path)
  const hit = await ignored(cwd, files.map((f) => f.path).filter((p) => p !== '.'))
  return hit.size ? files.map((f) => (hit.has(f.path) ? { ...f, ignored: true } : f)) : files
}

/** Refuses to add files that .gitignore matches. */
async function refuseIgnored(cwd: string, files: readonly string[], ignored: IgnoreCheck): Promise<void> {
  const hit = await ignored(cwd, files.map((f) => f.replace(/\\/g, '/')))
  if (hit.size) throw new SvnError(`Refusing to add files ignored by .gitignore: ${[...hit].join(', ')}`, 'other')
}

export async function update(host: Host, cwd: string): Promise<{ revision: number | null; conflicts: string[] }> {
  const out = await svn(host, ['update', '.'], cwd, LONG_TIMEOUT_MS)
  return { revision: parseRevision(out), conflicts: parseUpdateConflicts(out) }
}

export async function add(host: Host, cwd: string, files: readonly string[], ignored: IgnoreCheck = host.gitIgnored): Promise<void> {
  const abs = safeFiles(host, cwd, files)
  await refuseIgnored(cwd, files, ignored)
  await svn(host, ['add', '--parents', '--', ...abs], cwd)
}

export async function revert(host: Host, cwd: string, files: readonly string[]): Promise<void> {
  await svn(host, ['revert', '--', ...safeFiles(host, cwd, files)], cwd)
}

/** Schedules missing (`!`) files for deletion; the files stay gone locally. */
export async function markDeleted(host: Host, cwd: string, files: readonly string[]): Promise<void> {
  await svn(host, ['delete', '--keep-local', '--', ...safeFiles(host, cwd, files)], cwd)
}

export async function resolveConflict(host: Host, cwd: string, files: readonly string[]): Promise<void> {
  await svn(host, ['resolve', '--accept', 'working', '--', ...safeFiles(host, cwd, files)], cwd)
}

/** Commits exactly `files`; unversioned ones in `toAdd` are added and missing ones in `toDelete`
 *  scheduled for deletion first, so all go in one commit. `onOutput` streams what svn (or a hook)
 *  prints while the commit runs. Returns the new revision. */
export async function commit(
  host: Host,
  cwd: string,
  files: readonly string[],
  message: string,
  toAdd: readonly string[] = [],
  ignored: IgnoreCheck = host.gitIgnored,
  toDelete: readonly string[] = [],
  onOutput?: (text: string) => void
): Promise<number | null> {
  if (!message.trim()) throw new SvnError('Enter a commit message.', 'other')
  const paths = safeFiles(host, cwd, files)
  if (toAdd.length) await add(host, cwd, toAdd, ignored)
  if (toDelete.length) await markDeleted(host, cwd, toDelete)
  const args = (msgFile: string) => ['commit', '-F', msgFile, '--encoding', 'utf-8', '--', ...paths]
  try {
    return parseRevision(await svnWithText(host, message, args, cwd, LONG_TIMEOUT_MS, onOutput))
  } catch (err) {
    // A missing folder whose child was committed earlier keeps its older base revision, so
    // deleting it is "out of date". Bring just those entries (now scheduled for deletion, so
    // nothing comes back on disk) up to date and try once more.
    if (!(err instanceof SvnError) || err.kind !== 'out-of-date' || !toDelete.length) throw err
    await svn(host, ['update', '--depth', 'empty', '--', ...safeFiles(host, cwd, toDelete)], cwd, LONG_TIMEOUT_MS)
    return parseRevision(await svnWithText(host, message, args, cwd, LONG_TIMEOUT_MS, onOutput))
  }
}

/** Double-quotes a relative path for a terminal command line (bash, PowerShell, cmd). Paths with
 *  characters a shell would expand inside double quotes are refused. */
export function quoteArg(s: string): string {
  if (/["`$%!\r\n]/.test(s)) throw new SvnError(`Cannot open this path in a terminal safely: ${s}`, 'other')
  return `"${s}"`
}

// ---------- History ----------

export type LogPath = { action: string; kind: string; path: string; copyFromPath?: string; copyFromRev?: number }
export type LogEntry = { revision: number; author: string; date: string; message: string; paths: LogPath[] }

/** `svn log --xml [-v]` → entries, newest first as svn prints them. */
export function parseLog(xml: string): LogEntry[] {
  const out: LogEntry[] = []
  const re = /<logentry\b([^>]*)>([\s\S]*?)<\/logentry>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(xml))) {
    const revision = Number(attr(m[1], 'revision'))
    if (!Number.isFinite(revision)) continue
    const paths: LogPath[] = []
    const pre = /<path\b([^>]*)>([\s\S]*?)<\/path>/g
    let p: RegExpExecArray | null
    while ((p = pre.exec(m[2]))) {
      const from = attr(p[1], 'copyfrom-path')
      const fromRev = Number(attr(p[1], 'copyfrom-rev'))
      paths.push({
        action: attr(p[1], 'action') ?? 'M',
        kind: attr(p[1], 'kind') ?? '',
        path: unescapeXml(p[2].trim()),
        ...(from ? { copyFromPath: from, copyFromRev: Number.isFinite(fromRev) ? fromRev : undefined } : {})
      })
    }
    out.push({ revision, author: inner(m[2], 'author') ?? '', date: inner(m[2], 'date') ?? '', message: inner(m[2], 'msg') ?? '', paths })
  }
  return out
}

export type ListEntry = { name: string; kind: string; revision: number | null; date: string }

/** `svn ls --xml URL` → children with their last-changed revision. */
export function parseList(xml: string): ListEntry[] {
  const out: ListEntry[] = []
  const re = /<entry\b([^>]*)>([\s\S]*?)<\/entry>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(xml))) {
    const name = inner(m[2], 'name')
    if (!name) continue
    const commit = /<commit\b[^>]*>/.exec(m[2])?.[0] ?? ''
    const rev = Number(attr(commit, 'revision'))
    out.push({ name, kind: attr(m[1], 'kind') ?? '', revision: Number.isFinite(rev) ? rev : null, date: inner(m[2], 'date') ?? '' })
  }
  return out
}

export async function reposRoot(host: Host, cwd: string): Promise<string> {
  return (await svn(host, ['info', '--show-item', 'repos-root-url', '.'], cwd)).trim()
}

export async function log(host: Host, cwd: string, url: string, opts: { limit: number; verbose?: boolean; stopOnCopy?: boolean; revision?: number; olderThan?: number; oldestFirst?: boolean }): Promise<LogEntry[]> {
  const args = ['log', '--xml', '-l', String(opts.limit)]
  if (opts.verbose) args.push('-v')
  if (opts.stopOnCopy) args.push('--stop-on-copy')
  if (opts.revision != null) args.push('-r', String(opts.revision))
  else if (opts.olderThan != null) args.push('-r', `${opts.olderThan - 1}:1`)
  else if (opts.oldestFirst) args.push('-r', '1:HEAD')
  return parseLog(await svn(host, [...args, url], cwd, LONG_TIMEOUT_MS))
}

export async function list(host: Host, cwd: string, url: string): Promise<ListEntry[]> {
  return parseList(await svn(host, ['ls', '--xml', url], cwd))
}

export async function propget(host: Host, cwd: string, name: string, url: string): Promise<string> {
  const r = await host.run(['--non-interactive', 'propget', name, url], cwd, DEFAULT_TIMEOUT_MS)
  return r.code === 0 ? r.stdout : ''
}

/** Last revision that changed `url` on the server (HEAD); contacts the server. */
export async function headRevision(host: Host, cwd: string, url: string): Promise<number | null> {
  const n = Number((await svn(host, ['info', '--show-item', 'last-changed-revision', '-r', 'HEAD', url], cwd)).trim())
  return Number.isFinite(n) && n > 0 ? n : null
}

export const MAX_DIFF_BYTES = 400_000

/** `svn diff -c REV url`, cut at MAX_DIFF_BYTES. Runs without a shell, so any URL is safe. */
export async function diffRevision(host: Host, cwd: string, url: string, revision: number, maxBytes = MAX_DIFF_BYTES): Promise<{ text: string; truncated: boolean }> {
  const out = await svn(host, ['diff', '-c', String(revision), url], cwd, LONG_TIMEOUT_MS)
  return out.length > maxBytes ? { text: out.slice(0, maxBytes), truncated: true } : { text: out, truncated: false }
}

/** `svn diff` of one working-copy file, cut at `maxBytes`. */
export async function diffWorking(host: Host, cwd: string, file: string, maxBytes = MAX_DIFF_BYTES): Promise<{ text: string; truncated: boolean }> {
  const out = await svn(host, ['diff', '--', resolveInside(cwd, file, host.path)], cwd, LONG_TIMEOUT_MS)
  return out.length > maxBytes ? { text: out.slice(0, maxBytes), truncated: true } : { text: out, truncated: false }
}

export async function switchTo(host: Host, cwd: string, url: string): Promise<number | null> {
  return parseRevision(await svn(host, ['switch', url, '.'], cwd, LONG_TIMEOUT_MS))
}

/** `svn checkout URL FOLDER` run from `cwd`; returns the checked-out revision. */
export async function checkout(host: Host, cwd: string, url: string, folder: string): Promise<number | null> {
  return parseRevision(await svn(host, ['checkout', '--', url, folder], cwd, LONG_TIMEOUT_MS))
}

/** Server-side `svn copy --parents FROM TO` with `message` as the log message; returns the new revision. */
export async function copyUrl(host: Host, cwd: string, from: string, to: string, message: string): Promise<number | null> {
  return parseRevision(await svnWithText(host, message, (f) => ['copy', '--parents', '-F', f, '--encoding', 'utf-8', from, to], cwd, LONG_TIMEOUT_MS))
}

/** Folder for diffs opened in editor tabs, relative to the working-copy root: inside .svn, so svn
 *  and the watcher ignore it. */
export const DIFF_DIR = '.svn/orca-diffs'
/** Used when the workspace is a subfolder of the working copy (its .svn is outside the workspace). */
export const LOCAL_DIFF_DIR = '.orca-svn-diffs'
export const KEEP_DIFFS = 20

/** Where diffs go: <workspace>/.svn/orca-diffs when the workspace is the working-copy root,
 *  otherwise <workspace>/.orca-svn-diffs (Orca only opens files inside the workspace). */
export function diffDir(workspace: string, wcRoot: string, p: PlatformPath = nodePath): string {
  return p.resolve(workspace) === p.resolve(wcRoot || workspace) ? p.join(workspace, '.svn', 'orca-diffs') : p.join(workspace, LOCAL_DIFF_DIR)
}

/** Writes `text` to <dir>/<name>, keeps the newest KEEP_DIFFS, returns the path. */
export async function saveDiff(host: Host, dir: string, name: string, text: string): Promise<string> {
  if (!/^[\w.-]+\.svndiff$/.test(name) || name.startsWith('.')) throw new SvnError(`Bad diff file name: ${name}`, 'other')
  const file = host.path.join(dir, name)
  // A symbolic link committed in the repository (.orca-svn-diffs, or a .svndiff in it) would make
  // this write, and the pruning, land on any file the user can write.
  for (const p of [dir, file])
    if (await host.isLink(p)) throw new SvnError(`${p} is a symbolic link: diffs are never written through links. Remove it to open diffs.`, 'other')
  await host.writeText(file, text)
  await host.pruneNewest(dir, ['.diff', '.svndiff'], KEEP_DIFFS)
  return file
}

// ---------- Ignore ----------

/** Adds each file's name to its folder's svn:ignore (the folder must be versioned). Returns the patterns added. */
export async function ignoreSvn(host: Host, cwd: string, files: readonly string[]): Promise<string[]> {
  const p = host.path
  const byDir = new Map<string, Set<string>>()
  for (const abs of safeFiles(host, cwd, files)) {
    const dir = p.dirname(abs)
    const name = abs.slice(dir.length + 1)
    byDir.set(dir, (byDir.get(dir) ?? new Set()).add(name))
  }
  const added: string[] = []
  for (const [dir, names] of byDir) {
    const r = await host.run(['--non-interactive', 'propget', 'svn:ignore', dir], cwd, DEFAULT_TIMEOUT_MS)
    const have = (r.code === 0 ? r.stdout : '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    const fresh = [...names].filter((n) => !have.includes(n))
    if (!fresh.length) continue
    await svnWithText(host, [...have, ...fresh].join('\n') + '\n', (f) => ['propset', 'svn:ignore', '-F', f, dir], cwd)
    for (const n of fresh) added.push(p.relative(cwd, p.join(dir, n)).replace(/\\/g, '/'))
  }
  return added
}

/** Appends "/path" lines to <cwd>/.gitignore, skipping ones already there. Returns the lines added. */
export async function ignoreGit(host: Host, cwd: string, files: readonly string[]): Promise<string[]> {
  const p = host.path
  const lines = safeFiles(host, cwd, files).map((abs) => '/' + p.relative(cwd, abs).replace(/\\/g, '/'))
  const file = p.join(cwd, '.gitignore')
  const text = (await host.readText(file)) ?? ''
  const have = new Set(text.split(/\r?\n/).map((s) => s.trim()))
  const fresh = [...new Set(lines)].filter((l) => !have.has(l) && !have.has(l.slice(1)))
  if (fresh.length) await host.appendText(file, (text && !text.endsWith('\n') ? '\n' : '') + fresh.join('\n') + '\n')
  return fresh
}
