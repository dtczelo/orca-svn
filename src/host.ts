// The machine a working copy lives on. Everything that runs svn or touches the working copy's files
// goes through a Host, so the same svn/project/history code can drive a local working copy
// (LocalHost, src/localHost.ts) or one on another machine. No imports: svn.ts and the hosts share it.
import type { PlatformPath } from 'node:path'

export type RunResult = { stdout: string; stderr: string; code: number }
/** Runs `svn <args>` in `cwd`. `onOutput` (optional) receives stdout/stderr text as it arrives,
 *  for long commands such as commit. */
export type SvnRunner = (args: string[], cwd: string, timeoutMs: number, onOutput?: (text: string) => void) => Promise<RunResult>

/** Returns the subset of `paths` (relative to `cwd`) that git ignores. Empty when git is missing,
 *  `cwd` is not inside a git repo, or nothing matches; never throws. */
export type IgnoreCheck = (cwd: string, paths: readonly string[]) => Promise<Set<string>>

export type FolderWatch = { path: string; close(): void }

/** Thrown for every svn failure; `kind` drives the message the panel shows. */
export class SvnError extends Error {
  constructor(
    message: string,
    readonly kind: | 'missing' | 'not-wc' | 'auth' | 'out-of-date' | 'conflict' | 'timeout' | 'hook' | 'other'
      /** ssh itself failed (remote hosts): login refused, host key, network, ssh setup. */
      | 'ssh-auth' | 'ssh-hostkey' | 'ssh-unreachable' | 'ssh-config',
    readonly detail = ''
  ) {
    super(message)
  }
}

export interface Host {
  readonly kind: 'local' | 'ssh'
  /** Identifies the machine in caches and the watcher ("local", "ssh user@vm:22"). */
  readonly key: string
  /** Path rules of the machine (node:path locally, path.posix for a remote Unix host). */
  readonly path: PlatformPath
  run: SvnRunner
  /**
   * Runs svn with `text` in a private temporary file (commit messages, svn:ignore lists): `args`
   * gets that file's path. The file is gone when the promise settles.
   */
  runWithText(text: string, args: (file: string) => string[], cwd: string, timeoutMs: number, onOutput?: (text: string) => void): Promise<RunResult>
  gitIgnored: IgnoreCheck
  /** File contents as UTF-8, or null when the file does not exist or cannot be read. */
  readText(file: string): Promise<string | null>
  /** Writes (replaces) a UTF-8 file, creating its folder. */
  writeText(file: string, text: string): Promise<void>
  /** Appends to a UTF-8 file, creating it. */
  appendText(file: string, text: string): Promise<void>
  exists(file: string): Promise<boolean>
  /** True when `path` is a symbolic link (not followed); false when it is missing. */
  isLink(path: string): Promise<boolean>
  /** Deletes all but the `keep` newest files of `dir` whose name ends with one of `suffixes`. */
  pruneNewest(dir: string, suffixes: readonly string[], keep: number): Promise<void>
  /** Calls `onChange` once per burst of changes under `dir` (svn metadata ignored). */
  watch(dir: string, onChange: () => void, onError: (err: Error) => void, delayMs: number): FolderWatch
}
