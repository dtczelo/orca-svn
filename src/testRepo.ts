// Test helper: a throwaway SVN repository with two checkouts.
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export function hasSvn(): boolean {
  try {
    execFileSync('svnadmin', ['--version', '--quiet'])
    return true
  } catch {
    return false
  }
}

/** A repo plus two checkouts (wc, other) of it. */
export function tempRepo(): { wc: string; other: string } {
  const base = mkdtempSync(join(tmpdir(), 'orca-svn-test-'))
  const repo = join(base, 'repo')
  execFileSync('svnadmin', ['create', repo])
  const url = pathToFileURL(repo).href
  const wc = join(base, 'wc')
  const other = join(base, 'other')
  execFileSync('svn', ['checkout', '-q', url, wc])
  writeFileSync(join(wc, 'a.txt'), 'one\n')
  execFileSync('svn', ['add', '-q', 'a.txt'], { cwd: wc })
  execFileSync('svn', ['commit', '-q', '-m', 'init'], { cwd: wc })
  execFileSync('svn', ['update', '-q'], { cwd: wc })
  execFileSync('svn', ['checkout', '-q', url, other])
  return { wc, other }
}

/** ^<prefix>/trunk/app (+ ^<prefix>/trunk/other) in a throwaway repo, checked out at app's trunk. */
export function layoutRepo(prefix = '') {
  const base = mkdtempSync(join(tmpdir(), 'orca-svn-task-'))
  const repo = join(base, 'repo')
  execFileSync('svnadmin', ['create', repo])
  const url = pathToFileURL(repo).href
  const seed = join(base, 'seed')
  const top = join(seed, ...prefix.split('/').filter(Boolean))
  mkdirSync(join(top, 'trunk', 'app'), { recursive: true })
  mkdirSync(join(top, 'trunk', 'other'), { recursive: true })
  mkdirSync(join(top, 'branches', 'app'), { recursive: true })
  mkdirSync(join(top, 'tags'))
  writeFileSync(join(top, 'trunk', 'app', 'a.txt'), 'one\n')
  writeFileSync(join(top, 'trunk', 'other', 'o.txt'), 'o\n')
  execFileSync('svn', ['import', '-q', '-m', 'layout', seed, url])
  const wc = join(base, 'app')
  execFileSync('svn', ['checkout', '-q', `${url}${prefix}/trunk/app`, wc])
  return { url, wc, base }
}

/** ^/trunk/app and a branch ^/branches/app/feature two commits ahead; `wc` is trunk, `bwc` the branch. */
export function featureRepo() {
  const base = mkdtempSync(join(tmpdir(), 'orca-svn-merge-'))
  const repo = join(base, 'repo')
  execFileSync('svnadmin', ['create', repo])
  const url = pathToFileURL(repo).href
  const seed = join(base, 'seed')
  mkdirSync(join(seed, 'trunk', 'app'), { recursive: true })
  mkdirSync(join(seed, 'branches', 'app'), { recursive: true })
  mkdirSync(join(seed, 'tags'))
  writeFileSync(join(seed, 'trunk', 'app', 'a.txt'), 'one\ntwo\nthree\n')
  execFileSync('svn', ['import', '-q', '-m', 'layout', seed, url])
  execFileSync('svn', ['copy', '-q', '-m', 'branch', `${url}/trunk/app`, `${url}/branches/app/feature`])
  const bwc = join(base, 'branch')
  execFileSync('svn', ['checkout', '-q', `${url}/branches/app/feature`, bwc])
  appendFileSync(join(bwc, 'a.txt'), 'four\n')
  execFileSync('svn', ['commit', '-q', '-m', 'add four'], { cwd: bwc })
  writeFileSync(join(bwc, 'b.txt'), 'b\n')
  execFileSync('svn', ['add', '-q', 'b.txt'], { cwd: bwc })
  execFileSync('svn', ['commit', '-q', '-m', 'add b'], { cwd: bwc })
  const wc = join(base, 'trunk')
  execFileSync('svn', ['checkout', '-q', `${url}/trunk/app`, wc])
  return { url, wc, bwc }
}
