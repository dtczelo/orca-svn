// The Host for a working copy on this machine: svn and git through execFile (no shell), files
// through node:fs, changes through fs.watch.
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { appendFile, lstat, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as nodePath from 'node:path'
import { SvnError, type Host, type IgnoreCheck, type SvnRunner } from './host'
import { watchFolder } from './watch'

const { dirname, join } = nodePath

/** GUI apps on macOS/Linux get launchd's minimal PATH (no Homebrew/MacPorts), so `svn` from a
 *  terminal can be invisible to Orca. Fall back to the usual install locations. */
const SVN_FALLBACKS = ['/opt/homebrew/bin/svn', '/usr/local/bin/svn', '/opt/local/bin/svn', '/usr/bin/svn']
let svnBin: string | undefined
function svnPath(): string {
  if (svnBin) return svnBin
  if (process.platform === 'win32') return (svnBin = 'svn')
  const dirs = (process.env.PATH ?? '').split(':').filter(Boolean)
  const onPath = dirs.map((d) => join(d, 'svn')).find((p) => existsSync(p))
  return (svnBin = onPath ?? SVN_FALLBACKS.find((p) => existsSync(p)) ?? 'svn')
}

/**
 * The environment for svn: English messages (the output parsers and error mapping match English
 * text, and a localized svn such as SlikSVN on a French Windows prints "Révision 2 propagée.").
 * LC_ALL would override LC_MESSAGES, so it is dropped, its value kept for LC_CTYPE so file names
 * keep their encoding. Never LC_ALL=C: svn then refuses non-ASCII file names.
 */
export function svnEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env }
  if (out.LC_ALL) {
    if (!out.LC_CTYPE) out.LC_CTYPE = out.LC_ALL
    delete out.LC_ALL
  }
  out.LC_MESSAGES = 'C'
  return out
}

export const defaultRunner: SvnRunner = (args, cwd, timeoutMs, onOutput) =>
  new Promise((done, fail) => {
    const child = execFile(
      svnPath(),
      args,
      { cwd, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true, encoding: 'utf8', env: svnEnv() },
      (err, stdout, stderr) => {
        if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
          fail(new SvnError('The svn command-line client was not found. Install it and make sure `svn` is on PATH (TortoiseSVN: enable "command line client tools").', 'missing'))
          return
        }
        if (err && (err as { killed?: boolean }).killed) {
          fail(new SvnError(`svn ${args[0]} timed out after ${Math.round(timeoutMs / 1000)} s.`, 'timeout'))
          return
        }
        const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1) : 0
        done({ stdout: String(stdout), stderr: String(stderr), code })
      }
    )
    if (onOutput) {
      child.stdout?.on('data', (d) => onOutput(String(d)))
      child.stderr?.on('data', (d) => onOutput(String(d)))
    }
  })

function checkIgnore(gitArgs: string[], cwd: string, input: string): Promise<{ out: string; code: number }> {
  return new Promise((done) => {
    const child = execFile(
      'git',
      [...gitArgs, 'check-ignore', '--no-index', '-z', '--stdin'],
      { cwd, timeout: 15_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, encoding: 'utf8' },
      (err, stdout) => {
        const c = err ? (err as { code?: unknown }).code : 0
        done({ out: String(stdout ?? ''), code: typeof c === 'number' ? c : -1 })
      }
    )
    child.stdin?.on('error', () => {})
    child.stdin?.end(input)
  })
}

/** Uses the enclosing git repo when there is one; otherwise a throwaway git dir with `cwd` as the
 *  work tree, so a .gitignore in a plain SVN checkout still counts. */
export const gitIgnored: IgnoreCheck = async (cwd, paths) => {
  if (!paths.length) return new Set()
  const input = paths.join('\0') + '\0'
  let r = await checkIgnore([], cwd, input)
  if (r.code !== 0 && r.code !== 1) {
    const dir = mkdtempSync(join(tmpdir(), 'orca-svn-git-'))
    try {
      const init = await new Promise<boolean>((ok) =>
        execFile('git', ['init', '-q', '--bare', dir], { windowsHide: true, timeout: 15_000 }, (e) => ok(!e))
      )
      if (!init) return new Set()
      r = await checkIgnore([`--git-dir=${dir}`, `--work-tree=${cwd}`], cwd, input)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  if (r.code !== 0) return new Set()
  return new Set(r.out.split('\0').filter(Boolean).map((p) => p.replace(/\\/g, '/')))
}

/** A Host for this machine. `run` and `ignored` are injection points for tests. */
export function localHost(run: SvnRunner = defaultRunner, ignored: IgnoreCheck = gitIgnored): Host {
  return {
    kind: 'local',
    key: 'local',
    path: nodePath,
    run,
    gitIgnored: ignored,
    async runWithText(text, args, cwd, timeoutMs, onOutput) {
      const dir = mkdtempSync(join(tmpdir(), 'orca-svn-'))
      try {
        const file = join(dir, 'text.txt')
        await writeFile(file, text, 'utf8')
        return await run(args(file), cwd, timeoutMs, onOutput)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
    async readText(file) {
      try {
        return await readFile(file, 'utf8')
      } catch {
        return null
      }
    },
    async writeText(file, text) {
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, text, 'utf8')
    },
    async appendText(file, text) {
      await appendFile(file, text, 'utf8')
    },
    async exists(file) {
      return existsSync(file)
    },
    async isLink(path) {
      try {
        return (await lstat(path)).isSymbolicLink()
      } catch {
        return false
      }
    },
    async pruneNewest(dir, suffixes, keep) {
      const names = (await readdir(dir)).filter((f) => suffixes.some((s) => f.endsWith(s)))
      const dated = await Promise.all(names.map(async (f) => ({ f, t: (await stat(join(dir, f))).mtimeMs })))
      for (const o of dated.sort((x, y) => y.t - x.t).slice(keep)) await rm(join(dir, o.f), { force: true })
    },
    watch: watchFolder
  }
}
