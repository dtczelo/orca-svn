// SshHost on the loopback transport (src/loopback.ts): the real remote scripts on real repos.
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { shq, type SshTransport } from './ssh'
import { hasSh, loopback, scripts, shPath } from './loopback'
import { probe, sshHost, watchRemote, watchRetryMs } from './sshHost'
import * as svn from './svn'
import { hasSvn, tempRepo } from './testRepo'

const skip = !hasSh() || !hasSvn()

const host = () => sshHost({ target: 'loopback' }, loopback)

test('sshHost: info, status and a commit message with quotes, $() and unicode', { skip }, async () => {
  const { wc } = tempRepo()
  const h = host()
  const cwd = shPath(wc)
  appendFileSync(join(wc, 'a.txt'), 'more\n')
  // Git for Windows' sh does not convert a path argument containing ' for svn.exe; on a real VM
  // every argument arrives verbatim.
  const odd = process.platform === 'win32' ? 'new $(x) ü.txt' : "it's $(x) ü.txt"
  writeFileSync(join(wc, odd), 'n\n')
  const info = await svn.info(h, cwd)
  assert.equal(info.revision, 1)
  const files = await svn.status(h, cwd)
  assert.deepEqual(files.map((f) => `${f.status} ${f.path}`).sort(), ['modified a.txt', `unversioned ${odd}`])

  const message = `Fix "quotes", it's $(rm -rf /) and \`ticks\`\nsecond line ünïcødé\n`
  const rev = await svn.commit(h, cwd, ['a.txt', odd], message, [odd])
  assert.equal(rev, 2)
  const log = execFileSync('svn', ['log', '-r', '2', '--xml', wc], { encoding: 'utf8' }).replace(/\r\n/g, '\n')
  assert.ok(log.includes('Fix "quotes", it\'s $(rm -rf /) and `ticks`\nsecond line ünïcødé'), log)
  assert.deepEqual(await svn.status(h, cwd), [])
  // The temp file of the message is gone.
  const last = scripts.filter((s) => s.includes('mktemp')).pop() ?? ''
  assert.match(last, /trap 'rm -f "\$f"' EXIT/)
})

test('sshHost: file operations', { skip }, async () => {
  const local = mkdtempSync(join(tmpdir(), 'orca-svn-ssh-'))
  const dir = shPath(local)
  const h = host()
  const f = `${dir}/sub dir/it's.txt`
  assert.equal(await h.exists(f), false)
  assert.equal(await h.readText(f), null)
  await h.writeText(f, 'one $HOME\n')
  await h.appendText(f, 'two ü\n')
  assert.equal(await h.readText(f), 'one $HOME\ntwo ü\n')
  assert.equal(await h.exists(f), true)
  for (let i = 0; i < 5; i++) {
    await h.writeText(`${dir}/d/r${i}.svndiff`, `${i}`)
    const t = Date.now() / 1000 - (10 - i) * 60
    utimesSync(join(local, 'd', `r${i}.svndiff`), t, t)
  }
  await h.writeText(`${dir}/d/keep.txt`, 'x')
  await h.pruneNewest(`${dir}/d`, ['.svndiff'], 2)
  assert.deepEqual(await Promise.all([0, 1, 2, 3, 4].map((i) => h.exists(`${dir}/d/r${i}.svndiff`))), [false, false, false, true, true])
  assert.equal(await h.exists(`${dir}/d/keep.txt`), true)
})

test('sshHost: errors map to the same kinds as locally', { skip }, async () => {
  const { wc } = tempRepo()
  const h = host()
  await assert.rejects(svn.info(h, '/no/such/folder'), (e: unknown) => e instanceof svn.SvnError && e.kind === 'not-wc')
  await assert.rejects(svn.info(h, shPath(join(wc, '..'))), (e: unknown) => e instanceof svn.SvnError && e.kind === 'not-wc')
  const noSvn = sshHost({ target: 'loopback', svn: '/no/svn' }, loopback)
  await assert.rejects(svn.info(noSvn, shPath(wc)), (e: unknown) => e instanceof svn.SvnError && e.kind === 'missing')
  const refused: SshTransport = async () => ({ stdout: '', stderr: 'u@vm: Permission denied (publickey).\r\n', code: 255 })
  await assert.rejects(svn.info(sshHost({ target: 'u@vm' }, refused), '/w'), (e: unknown) => e instanceof svn.SvnError && e.kind === 'ssh-auth')
})

test('sshHost: .gitignore matches in a plain svn checkout', { skip: skip || !hasGit() }, async () => {
  const { wc } = tempRepo()
  writeFileSync(join(wc, '.gitignore'), '*.log\n')
  writeFileSync(join(wc, 'debug.log'), 'x\n')
  const h = host()
  const hit = await h.gitIgnored(shPath(wc), ['debug.log', 'a.txt', ".gitignore"])
  assert.deepEqual([...hit], ['debug.log'])
})

test('probe: reports svn, the folder and its working-copy root', { skip }, async () => {
  const { wc } = tempRepo()
  const p = await probe({ target: 'loopback' }, shPath(wc), loopback)
  assert.ok(p.svn, JSON.stringify(p))
  assert.match(p.svnVersion, /^1\.\d+/)
  assert.equal(p.folder, true)
  assert.ok(p.wcRoot.replace(/\\/g, '/').toLowerCase().endsWith('/wc'), p.wcRoot)
  const none = await probe({ target: 'loopback' }, '/no/such/folder', loopback)
  assert.equal(none.folder, false)
  assert.equal(none.wcRoot, '')
  // The working copy typed as the path to svn: not a runnable svn, flagged as a folder.
  const dir = await probe({ target: 'loopback', svn: shPath(wc) }, shPath(wc), loopback)
  assert.equal(dir.svn, '')
  assert.equal(dir.svnIsDir, true)
  assert.equal(p.svnIsDir, false)
  assert.equal(readFileSync(join(wc, 'a.txt'), 'utf8'), 'one\n')
})

function hasGit(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

// ---------- watch ----------
const vm = { target: 'vm' }
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until(cond: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await wait(25)
  }
}
const noError = (err: Error) => {
  throw err
}

test('watch: inotify lines are debounced into one refresh; close aborts the session', async () => {
  let signal: AbortSignal | undefined
  const t: SshTransport = (_c, _s, timeoutMs, out, sig) => {
    assert.equal(timeoutMs, 0)
    signal = sig
    out?.('orca-svn-watch: inotify\nx\nx\n')
    setTimeout(() => out?.('x\norca-svn-watch: alive\n'), 10)
    return new Promise((done) => sig?.addEventListener('abort', () => done({ stdout: '', stderr: '', code: 143 })))
  }
  let n = 0
  const w = watchRemote(t, vm, '/srv/wc', () => n++, noError, 60, 20)
  await until(() => n === 1)
  await wait(150)
  assert.equal(n, 1)
  w.close()
  assert.equal(signal?.aborted, true)
})

test('watch: without inotifywait on the VM it polls, and does not reconnect', async () => {
  let calls = 0
  const t: SshTransport = async (_c, _s, _m, out) => {
    calls++
    out?.('orca-svn-watch: poll no-inotifywait\n')
    return { stdout: '', stderr: '', code: 0 }
  }
  let n = 0
  const w = watchRemote(t, vm, '/srv/wc', () => n++, noError, 10, 20)
  await until(() => n >= 3)
  w.close()
  const seen = n
  await wait(80)
  assert.equal(n, seen)
  assert.equal(calls, 1)
})

test('watch: a dropped session polls until it reconnects, with backoff', async () => {
  let calls = 0
  const t: SshTransport = async () => {
    calls++
    return { stdout: '', stderr: 'Connection reset by peer\r\n', code: 255 }
  }
  let n = 0
  const w = watchRemote(t, vm, '/srv/wc', () => n++, noError, 10, 20)
  await until(() => n >= 2)
  assert.equal(calls, 1)
  w.close()
  assert.deepEqual([1, 2, 3, 4, 5].map(watchRetryMs), [5000, 10000, 20000, 40000, 60000])
})

test('watch: a missing folder is an error, not polling', async () => {
  const t: SshTransport = async () => ({ stdout: '', stderr: 'No such folder: /gone', code: 97 })
  const err = await new Promise<Error>((resolve) =>
    watchRemote(t, vm, '/gone', () => {
      throw new Error('no refresh expected')
    }, resolve, 10, 20)
  )
  assert.match(err.message, /\/gone does not exist on vm/)
})

const FAKE_INOTIFYWAIT = [
  '#!/bin/sh',
  '# Test stand-in: one line per "trigger" file, for 5 s at most.',
  'i=0',
  'while [ $i -lt 50 ]; do',
  '  if [ -e trigger ]; then rm -f trigger; echo x; fi',
  '  i=$((i+1)); sleep 0.1',
  'done',
  ''
].join('\n')

test('watch: the real watch script over the loopback, with a stand-in inotifywait', { skip: !hasSh() }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-svn-watch-'))
  const bin = mkdtempSync(join(tmpdir(), 'orca-svn-bin-'))
  writeFileSync(join(bin, 'inotifywait'), FAKE_INOTIFYWAIT, { mode: 0o755 })
  let up = false
  const t: SshTransport = (c, s, ms, out, sig) =>
    loopback(c, `PATH=${shq(shPath(bin))}:$PATH; export PATH\n${s}`, ms, (text) => {
      if (text.includes('orca-svn-watch: inotify')) up = true
      out?.(text)
    }, sig)
  let n = 0
  const w = watchRemote(t, vm, shPath(dir), () => n++, noError, 50, 60_000)
  await until(() => up)
  writeFileSync(join(dir, 'trigger'), '')
  await until(() => n === 1)
  w.close()
})
