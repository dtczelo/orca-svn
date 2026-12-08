import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { JsonValue } from 'orca'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { tempRepo } from './testRepo'
import { loopback, shPath } from './loopback'
import * as main from './worker'

main.options.watchDelayMs = 150

function host(path: string, hostId = 'local') {
  return mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: '', displayName: 'demo', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'w1', kind: 'folder', name: 'demo', path, branch: '', hostId }],
        truncated: false
      },
      'terminal.create': { terminalId: 't9' },
      'editor.open': { opened: true },
      'notifications.show': { delivered: true }
    }
  })
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

test('worker: state, commit selected files, diff in an editor tab', async () => {
  const { wc } = tempRepo()
  appendFileSync(join(wc, 'a.txt'), 'more\n')
  writeFileSync(join(wc, 'new.txt'), 'n\n')
  const h = host(wc)
  const worker = await mountWorker(main, { host: h })
  const state = (await worker.request('svn.state')) as { status: string; files: unknown[]; info: { revision: number } }
  assert.equal(state.status, 'ok')
  assert.equal(state.info.revision, 1)
  assert.equal(state.files.length, 2)

  const r = (await worker.request('svn.commit', { files: ['new.txt'], message: 'add new' })) as {
    revision: number
    message: string
    state: { files: { path: string }[] }
  }
  assert.equal(r.revision, 2)
  assert.equal(r.message, 'Committed revision 2.')
  assert.deepEqual(r.state.files.map((f) => f.path), ['a.txt'])

  const d = (await worker.request('svn.diff', { file: 'a.txt' })) as { path: string }
  assert.ok(d.path.endsWith('wc-a.txt.svndiff'))
  assert.deepEqual(h.callsOf('editor.open'), [{ workspaceId: 'w1', path: d.path }])
  assert.equal(h.callsOf('terminal.create').length, 0)
  await assert.rejects(worker.request('svn.diff', { file: '../x.txt' }), /outside the working copy/)
  await assert.rejects(worker.request('svn.commit', { files: ['a.txt'], message: '  ' }), /commit message/)
  await worker.deactivate()
})

test('worker: ignore to both .gitignore and svn:ignore', async () => {
  const { wc } = tempRepo()
  writeFileSync(join(wc, 'debug.log'), 'x\n')
  const worker = await mountWorker(main, { host: host(wc) })
  const r = (await worker.request('svn.ignore', { files: ['debug.log'], target: 'both' })) as {
    message: string
    state: { files: { path: string }[] }
  }
  assert.match(r.message, /\/debug\.log to \.gitignore/)
  assert.match(r.message, /debug\.log to svn:ignore/)
  assert.equal(readFileSync(join(wc, '.gitignore'), 'utf8'), '/debug.log\n')
  assert.equal(r.state.files.some((f) => f.path === 'debug.log'), false)
  const again = (await worker.request('svn.ignore', { files: ['debug.log'], target: 'both' })) as { message: string }
  assert.equal(again.message, 'Already in .gitignore. Already in svn:ignore.')
  await assert.rejects(worker.request('svn.ignore', { files: ['debug.log'], target: 'nope' }), /Bad ignore target/)
})

test('worker: not a working copy; a remote host without SSH settings', async () => {
  const { wc } = tempRepo()
  const notWc = join(wc, '..')
  let worker = await mountWorker(main, { host: host(notWc) })
  assert.equal(((await worker.request('svn.state')) as { status: string }).status, 'not-wc')
  await worker.deactivate()
  worker = await mountWorker(main, { host: host(wc, 'ssh:ssh-1') })
  assert.equal(((await worker.request('svn.state')) as { status: string }).status, 'needs-ssh-config')
  await worker.deactivate()
})

test('worker: svn missing is reported', async () => {
  const saved = main.options.runner
  main.options.runner = async () => {
    const { SvnError } = await import('./svn')
    throw new SvnError('The svn command-line client was not found.', 'missing')
  }
  try {
    const worker = await mountWorker(main, { host: host('/nowhere') })
    const s = (await worker.request('svn.state')) as { status: string; error: string }
    assert.equal(s.status, 'svn-missing')
    await worker.deactivate()
  } finally {
    main.options.runner = saved
  }
})

test('worker: file edits outside .svn refresh the panel', async () => {
  const { wc } = tempRepo()
  const worker = await mountWorker(main, { host: host(wc) })
  await worker.request('svn.state')
  await wait(400)
  const before = worker.posts.length
  appendFileSync(join(wc, 'a.txt'), 'edit\n')
  await wait(1500)
  const posts = worker.posts.slice(before).filter((p) => p.event === 'svn.changed')
  assert.ok(posts.length >= 1)
  const last = posts[posts.length - 1].payload as { files: { path: string; status: string }[] }
  assert.deepEqual(last.files, [{ path: 'a.txt', status: 'modified' }])
  await worker.deactivate()
})

test('worker: commit a missing file; mark as deleted and restore', async () => {
  const { wc } = tempRepo()
  writeFileSync(join(wc, 'b.txt'), 'b\n')
  const worker = await mountWorker(main, { host: host(wc) })
  await worker.request('svn.add', { files: ['b.txt'] })
  await worker.request('svn.commit', { files: ['b.txt'], message: 'add b' })

  // Restore brings a missing file back.
  rmSync(join(wc, 'a.txt'))
  let s = (await worker.request('svn.state')) as { files: { path: string; status: string }[] }
  assert.deepEqual(s.files, [{ path: 'a.txt', status: 'missing' }])
  const restored = (await worker.request('svn.revert', { files: ['a.txt'] })) as { state: { files: unknown[] } }
  assert.deepEqual(restored.state.files, [])
  assert.equal(readFileSync(join(wc, 'a.txt'), 'utf8'), 'one\n')

  // Mark as deleted schedules it (D) and keeps it gone.
  rmSync(join(wc, 'a.txt'))
  const marked = (await worker.request('svn.markDeleted', { files: ['a.txt'] })) as { message: string; state: { files: unknown[] } }
  assert.equal(marked.message, 'Marked 1 file as deleted.')
  assert.deepEqual(marked.state.files, [{ path: 'a.txt', status: 'deleted' }])
  assert.equal(existsSync(join(wc, 'a.txt')), false)

  // A missing file goes in one commit together with a modified one.
  rmSync(join(wc, 'b.txt'))
  appendFileSync(join(wc, 'new.txt'), 'n\n')
  s = (await worker.request('svn.state')) as { files: { path: string; status: string }[] }
  assert.deepEqual(s.files.find((f) => f.path === 'b.txt'), { path: 'b.txt', status: 'missing' })
  const r = (await worker.request('svn.commit', { files: ['a.txt', 'b.txt', 'new.txt'], message: 'remove a and b' })) as {
    revision: number
    state: { files: unknown[] }
  }
  assert.equal(r.revision, 3)
  assert.deepEqual(r.state.files, [])
  const log = execFileSync('svn', ['log', '-v', '-r', '3', '--xml'], { cwd: wc, encoding: 'utf8' })
  assert.match(log, /action="D"[^>]*>\/a\.txt/)
  assert.match(log, /action="D"[^>]*>\/b\.txt/)
  assert.match(log, /action="A"[^>]*>\/new\.txt/)
  await worker.deactivate()
})

test('worker: a deleted directory and the files in it are committable', async () => {
  const { wc } = tempRepo()
  mkdirSync(join(wc, 'session', 'ci'), { recursive: true })
  writeFileSync(join(wc, 'session', 'x.txt'), 'x\n')
  writeFileSync(join(wc, 'session', 'ci', 'y.txt'), 'y\n')
  mkdirSync(join(wc, 'hist'))
  writeFileSync(join(wc, 'hist', 'z.txt'), 'z\n')
  execFileSync('svn', ['add', '-q', 'session', 'hist'], { cwd: wc })
  execFileSync('svn', ['commit', '-q', '-m', 'dirs'], { cwd: wc })
  rmSync(join(wc, 'session'), { recursive: true })
  rmSync(join(wc, 'hist'), { recursive: true })
  const worker = await mountWorker(main, { host: host(wc) })
  const s = (await worker.request('svn.state')) as { files: { path: string; status: string }[] }
  const paths = s.files.map((f) => f.path).sort()
  assert.deepEqual(paths, ['hist', 'hist/z.txt', 'session', 'session/ci', 'session/ci/y.txt', 'session/x.txt'])
  assert.ok(s.files.every((f) => f.status === 'missing'))
  // Select all: the directories with the files inside them, in one commit.
  const r = (await worker.request('svn.commit', { files: paths, message: 'drop dirs' })) as { revision: number; state: { files: unknown[] } }
  assert.equal(r.revision, 3)
  assert.deepEqual(r.state.files, [])
  // A file inside a missing directory first, then the directory in a later commit.
  execFileSync('svn', ['update', '-q'], { cwd: wc })
  mkdirSync(join(wc, 'e'))
  writeFileSync(join(wc, 'e', 'g.txt'), 'g\n')
  writeFileSync(join(wc, 'e', 'h.txt'), 'h\n')
  execFileSync('svn', ['add', '-q', 'e'], { cwd: wc })
  execFileSync('svn', ['commit', '-q', '-m', 'add e'], { cwd: wc })
  rmSync(join(wc, 'e'), { recursive: true })
  const child = (await worker.request('svn.commit', { files: ['e/g.txt'], message: 'drop g' })) as { revision: number }
  assert.equal(child.revision, 5)
  const later = (await worker.request('svn.commit', { files: ['e', 'e/h.txt'], message: 'drop e' })) as { revision: number; state: { files: unknown[] } }
  assert.equal(later.revision, 6)
  assert.deepEqual(later.state.files, [])
  assert.equal(existsSync(join(wc, 'e')), false)
  // Ticking only the directory takes the files in it along.
  execFileSync('svn', ['update', '-q'], { cwd: wc })
  mkdirSync(join(wc, 'd'))
  writeFileSync(join(wc, 'd', 'f.txt'), 'f\n')
  execFileSync('svn', ['add', '-q', 'd'], { cwd: wc })
  execFileSync('svn', ['commit', '-q', '-m', 'add d'], { cwd: wc })
  execFileSync('svn', ['update', '-q'], { cwd: wc })
  rmSync(join(wc, 'd'), { recursive: true })
  const one = (await worker.request('svn.commit', { files: ['d'], message: 'drop d' })) as { revision: number; state: { files: unknown[] } }
  assert.equal(one.revision, 8)
  assert.deepEqual(one.state.files, [])
  await worker.deactivate()
})

test('worker: a slow commit reports waiting with what svn printed; hook refusals show the hook output', async () => {
  const { wc } = tempRepo()
  appendFileSync(join(wc, 'a.txt'), 'more\n')
  const saved = main.options.runner
  const savedWait = main.options.commitWaitMs
  main.options.commitWaitMs = 50
  let refuse = false
  main.options.runner = async (args, cwd, timeoutMs, onOutput) => {
    if (args.includes('commit')) {
      onOutput?.('Waiting for approval from the commit guard...\n')
      await wait(200)
      if (refuse)
        return { stdout: '', code: 1, stderr: 'svn: E165001: Commit blocked by pre-commit hook (exit code 1) with output:\nDenied: needs review\n' }
    }
    return saved(args, cwd, timeoutMs, onOutput)
  }
  try {
    const worker = await mountWorker(main, { host: host(wc) })
    const r = (await worker.request('svn.commit', { files: ['a.txt'], message: 'slow' })) as { revision: number }
    assert.equal(r.revision, 2)
    const progress = worker.posts.filter((p) => p.event === 'svn.commitProgress').map((p) => p.payload)
    assert.ok(progress.some((p) => JSON.stringify(p) === JSON.stringify({ waiting: true, text: 'Waiting for approval from the commit guard...' })), JSON.stringify(progress))
    appendFileSync(join(wc, 'a.txt'), 'again\n')
    refuse = true
    await assert.rejects(worker.request('svn.commit', { files: ['a.txt'], message: 'blocked' }), /Denied: needs review/)
    await worker.deactivate()
  } finally {
    main.options.runner = saved
    main.options.commitWaitMs = savedWait
  }
})

function remoteHost(path: string, storage: Record<string, JsonValue> = {}) {
  return mockHost({
    storage,
    results: {
      'workspace.readContext': { workspaceId: `repo1::${path}`, branch: '', displayName: 'vm work', terminals: [] },
      'workspace.list': { workspaces: [], truncated: false },
      'editor.open': { opened: true }
    }
  })
}

test('worker: remote workspace: SSH settings, read-only state over ssh, ssh errors', async () => {
  const { wc } = tempRepo()
  appendFileSync(join(wc, 'a.txt'), 'remote edit\n')
  const path = shPath(wc)
  const saved = { ...main.options }
  main.options.sshTransport = loopback
  main.options.suggestTarget = async (ref) => (ref.repoId === 'repo1' ? 'vm.example' : null)
  main.options.sshAliases = async () => ['vm.example', 'other']
  const h = remoteHost(path)
  try {
    const worker = await mountWorker(main, { host: h })
    let s = (await worker.request('svn.state')) as { status: string; workspace: string; host?: unknown }
    assert.equal(s.status, 'needs-ssh-config')
    assert.equal(s.workspace, 'vm work')
    assert.deepEqual(await worker.request('svn.hostConfig.get'), { workspace: 'vm work', folder: path, scope: 'repo', config: null, aliases: ['vm.example', 'other'] })
    assert.deepEqual(await worker.request('svn.hostConfig.suggest'), { suggestion: 'vm.example' })
    await assert.rejects(worker.request('svn.hostConfig.set', { target: '-oProxyCommand=calc' }), /cannot start with "-"/)
    await assert.rejects(worker.request('svn.commit', { files: ['a.txt'], message: 'x' }), /Set up SSH access/)

    const report = (await worker.request('svn.hostConfig.test', { target: 'vm.example' })) as { ok: boolean; message: string; lines: string[] }
    assert.equal(report.ok, true, JSON.stringify(report))
    assert.equal(report.message, 'Connection works.')

    const ok = (await worker.request('svn.hostConfig.set', { target: 'vm.example', port: 22 })) as {
      status: string
      host: unknown
      files: { path: string; status: string }[]
      info: { revision: number }
    }
    assert.equal(ok.status, 'ok')
    assert.deepEqual(ok.host, { kind: 'ssh', label: 'vm.example', diffs: true, log: false })
    assert.deepEqual(ok.files, [{ path: 'a.txt', status: 'modified' }])
    assert.equal(ok.info.revision, 1)
    assert.deepEqual(h.data().storage['targets.repo1'], { target: 'vm.example', port: 22 })

    // History and diffs: the .svndiff is written on the VM and opened by workspace-relative path.
    const graph = (await worker.request('svn.history')) as { revisions: { revision: number }[] }
    assert.deepEqual(graph.revisions.map((r) => r.revision), [1])
    const d = (await worker.request('svn.diff', { file: 'a.txt' })) as { path: string }
    // .orca-svn-diffs under the loopback on Windows, where svn.exe reports the root as C:/… not /c/….
    assert.match(d.path, /^(\.svn\/orca-diffs|\.orca-svn-diffs)\/wc-a\.txt\.svndiff$/)
    assert.deepEqual(h.callsOf('editor.open'), [{ workspaceId: `repo1::${path}`, path: d.path }])
    assert.match(readFileSync(join(wc, d.path), 'utf8'), /^# a\.txt: working copy vs BASE[\s\S]*\+remote edit/)
    const lane = (graph as unknown as { revisions: { lane: string }[] }).revisions[0].lane
    const r1 = (await worker.request('svn.openDiff', { lane, revision: 1 })) as { path: string }
    assert.match(r1.path, /^(\.svn\/orca-diffs|\.orca-svn-diffs)\/r1-.*\.svndiff$/)
    assert.match(readFileSync(join(wc, r1.path), 'utf8'), /^# r1 on /)

    main.options.sshTransport = async () => ({ stdout: '', stderr: 'Host key verification failed.\r\n', code: 255 })
    const bad = (await worker.request('svn.state')) as { status: string; errorKind: string; error: string; host: { label: string } }
    assert.equal(bad.status, 'ssh-error')
    assert.equal(bad.errorKind, 'ssh-hostkey')
    assert.match(bad.error, /ssh vm\.example/)
    assert.equal(bad.host.label, 'vm.example')

    s = (await worker.request('svn.hostConfig.clear')) as { status: string; workspace: string }
    assert.equal(s.status, 'needs-ssh-config')
    assert.equal(h.data().storage['targets.repo1'], undefined)
    await worker.deactivate()

    const local = await mountWorker(main, { host: host(wc) })
    await assert.rejects(local.request('svn.hostConfig.get'), /needs no SSH settings/)
    await local.deactivate()
  } finally {
    Object.assign(main.options, saved)
  }
})

test('worker: remote write actions over ssh: add, commit, revert, mark deleted, ignore, update', async () => {
  const { wc, other } = tempRepo()
  const saved = { ...main.options }
  main.options.sshTransport = loopback
  try {
    const worker = await mountWorker(main, { host: remoteHost(shPath(wc), { 'targets.repo1': { target: 'vm' } }) })
    writeFileSync(join(wc, 'b.txt'), 'b\n')
    let r = (await worker.request('svn.add', { files: ['b.txt'] })) as { message: string; state: { files: unknown[] } }
    assert.equal(r.message, 'Added 1 file.')
    assert.deepEqual(r.state.files, [{ path: 'b.txt', status: 'added' }])

    appendFileSync(join(wc, 'a.txt'), 'two\n')
    writeFileSync(join(wc, 'c.txt'), 'c\n')
    const c = (await worker.request('svn.commit', { files: ['a.txt', 'b.txt', 'c.txt'], message: 'remote "commit" $(x)\n\nbody ü' })) as {
      revision: number
      state: { files: unknown[] }
    }
    assert.equal(c.revision, 2)
    assert.deepEqual(c.state.files, [])
    const log = execFileSync('svn', ['log', '-r', '2', '--xml', wc], { encoding: 'utf8' }).replace(/\r\n/g, '\n')
    assert.ok(log.includes('remote "commit" $(x)\n\nbody ü'), log)

    appendFileSync(join(wc, 'a.txt'), 'oops\n')
    r = (await worker.request('svn.revert', { files: ['a.txt'] })) as { message: string; state: { files: unknown[] } }
    assert.deepEqual(r.state.files, [])
    assert.equal(readFileSync(join(wc, 'a.txt'), 'utf8').replace(/\r\n/g, '\n'), 'one\ntwo\n')

    rmSync(join(wc, 'c.txt'))
    r = (await worker.request('svn.markDeleted', { files: ['c.txt'] })) as { message: string; state: { files: unknown[] } }
    assert.deepEqual(r.state.files, [{ path: 'c.txt', status: 'deleted' }])
    await worker.request('svn.revert', { files: ['c.txt'] })

    writeFileSync(join(wc, 'debug.log'), 'x\n')
    r = (await worker.request('svn.ignore', { files: ['debug.log'], target: 'both' })) as { message: string; state: { files: unknown[] } }
    assert.match(r.message, /\/debug\.log to \.gitignore/)
    assert.match(r.message, /debug\.log to svn:ignore/)
    assert.equal(readFileSync(join(wc, '.gitignore'), 'utf8'), '/debug.log\n')

    // Someone else commits; the remote working copy updates to it.
    execFileSync('svn', ['update', '-q'], { cwd: other })
    appendFileSync(join(other, 'a.txt'), 'theirs\n')
    execFileSync('svn', ['commit', '-q', '-m', 'theirs'], { cwd: other })
    const u = (await worker.request('svn.update')) as { message: string }
    assert.match(u.message, /^Updated to revision \d+\./)
    assert.ok(readFileSync(join(wc, 'a.txt'), 'utf8').includes('theirs'))
    await worker.deactivate()
  } finally {
    Object.assign(main.options, saved)
  }
})

test('probeReport: a folder in "Path to svn" is named, not reported as "not a working copy"', () => {
  const base = { os: 'Linux', user: 'u', git: true, inotifywait: false, timeout: true, folder: true, wcRoot: '', fs: 'ext2/ext3' }
  const dir = main.probeReport({ ...base, svn: '', svnVersion: '', svnIsDir: true }, '/srv/wc')
  assert.equal(dir.ok, false)
  assert.match(dir.message, /"Path to svn" is a folder/)
  assert.ok(!/not an SVN working copy/.test(dir.message))
  const broken = main.probeReport({ ...base, svn: '/opt/svn', svnVersion: '', svnIsDir: false }, '/srv/wc')
  assert.match(broken.message, /does not answer svn --version/)
  assert.ok(!/not an SVN working copy/.test(broken.message))
  const notWc = main.probeReport({ ...base, svn: '/usr/bin/svn', svnVersion: '1.14.5', svnIsDir: false }, '/srv/wc')
  assert.match(notWc.message, /\/srv\/wc is not an SVN working copy/)
  const ok = main.probeReport({ ...base, svn: '/usr/bin/svn', svnVersion: '1.14.5', svnIsDir: false, wcRoot: '/srv/wc' }, '/srv/wc')
  assert.equal(ok.ok, true)
  assert.ok(ok.lines.includes('Auto-refresh: every 30 s (install inotify-tools on the VM to refresh on file changes)'), ok.lines.join(' | '))
  const watched = main.probeReport({ ...base, inotifywait: true, svn: '/usr/bin/svn', svnVersion: '1.9.3', svnIsDir: false, wcRoot: '/srv/wc' }, '/srv/wc')
  assert.ok(watched.lines.includes('Auto-refresh: on file changes (inotifywait)'))
  const smb = main.probeReport({ ...base, inotifywait: true, fs: 'smb2', svn: '/usr/bin/svn', svnVersion: '1.14.5', svnIsDir: false, wcRoot: '/srv/wc' }, '/srv/wc')
  assert.ok(smb.lines.some((l) => l.startsWith('Auto-refresh: every 30 s (network file system')), smb.lines.join(' | '))
})

test('worker: a save in a remote workspace refreshes it, and never holds the save', async () => {
  const { wc } = tempRepo()
  const path = shPath(wc)
  const saved = { ...main.options }
  main.options.sshTransport = loopback
  main.options.saveRefreshMs = 10
  try {
    const worker = await mountWorker(main, { host: remoteHost(path, { 'targets.repo1': { target: 'vm' } }) })
    await worker.request('svn.state')
    const before = worker.posts.length
    const decision = await worker.hooks.fire('editor.save.before', { workspaceId: `repo1::${path}`, path: 'a.txt', text: 'x' })
    assert.equal(decision.kind, 'continue')
    for (let i = 0; i < 200 && worker.posts.length === before; i++) await new Promise((r) => setTimeout(r, 25))
    assert.equal(worker.posts.at(-1)?.event, 'svn.changed')
    // A save elsewhere does nothing.
    const n = worker.posts.length
    await worker.hooks.fire('editor.save.before', { workspaceId: 'other::/x', path: 'b.txt', text: 'y' })
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(worker.posts.length, n)
    await worker.deactivate()
  } finally {
    Object.assign(main.options, saved)
  }
})

test('worker: svn log in a terminal points remote workspaces to the SVN History panel', async () => {
  const { wc } = tempRepo()
  const saved = { ...main.options }
  main.options.sshTransport = loopback
  try {
    const worker = await mountWorker(main, { host: remoteHost(shPath(wc), { 'targets.repo1': { target: 'vm' } }) })
    await assert.rejects(worker.request('svn.log'), /Orca does not open terminals there\. The SVN History panel shows the log\./)
    await worker.deactivate()
  } finally {
    Object.assign(main.options, saved)
  }
})
