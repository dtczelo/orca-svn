// Branch, switch and merge features on a remote working copy, through the loopback transport
// (src/loopback.ts): the real remote scripts against real svnadmin repositories.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import type { JsonValue } from 'orca'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { hasSh, loopbackSession, shPath } from './loopback'
import { featureRepo, hasSvn, layoutRepo } from './testRepo'
import * as main from './worker'

const skip = !hasSh() || !hasSvn()

/** A paired-runtime workspace at `path` (absent from workspace.list) with SSH settings saved. */
function remote(path: string) {
  const storage: Record<string, JsonValue> = { 'targets.repo1': { target: 'vm' } }
  return mockHost({
    storage,
    results: {
      'workspace.readContext': { workspaceId: `repo1::${path}`, branch: '', displayName: 'vm', terminals: [] },
      'workspace.list': { workspaces: [], truncated: false },
      'editor.open': { opened: true }
    }
  })
}

/** Runs with the loopback behind a persistent session, as the worker uses ssh by default. */
async function withLoopback(fn: () => Promise<void>): Promise<void> {
  const saved = { ...main.options }
  const t = loopbackSession()
  main.options.sshTransport = t
  try {
    await fn()
  } finally {
    t.close()
    Object.assign(main.options, saved)
  }
}

type Created = { name: string; path: string; lane: string; checkout: { folder: string; command: string } }
type Switched = { blockers: { path: string; status: string }[]; block?: string; result?: { message: string; state: { info: { relativeUrl: string } } } }

test('remote: task branch, switch guard, switch and plain branch creation', { skip }, () =>
  withLoopback(async () => {
    const { url, wc, base } = layoutRepo()
    const worker = await mountWorker(main, { host: remote(shPath(wc)) })
    assert.deepEqual(await worker.request('svn.taskBranchInfo'), { project: 'app', base: '^/branches/app', trunk: '^/trunk/app' })

    const c = (await worker.request('svn.taskBranchCreate', { type: 'fix', name: 'Kiosk printer', message: 'Start "kiosk" $(fix)' })) as Created
    assert.equal(c.path, '^/branches/app/fix-kiosk-printer')
    // Remote paths stay posix: the checkout goes next to the working copy on the VM.
    assert.equal(c.checkout.folder, `${shPath(base)}/app-fix-kiosk-printer`)
    const log = execFileSync('svn', ['log', '-l', '1', `${url}/branches/app/fix-kiosk-printer`], { encoding: 'utf8' })
    assert.match(log, /Start "kiosk" \$\(fix\)/)

    appendFileSync(join(wc, 'a.txt'), 'edit\n')
    const blocked = (await worker.request('svn.taskBranchSwitch', { lane: c.lane })) as Switched
    assert.deepEqual(blocked.blockers, [{ path: 'a.txt', status: 'modified' }])
    execFileSync('svn', ['revert', '-q', 'a.txt'], { cwd: wc })
    const ok = (await worker.request('svn.taskBranchSwitch', { lane: c.lane })) as Switched
    assert.match(ok.result?.message ?? '', /^Switched to fix-kiosk-printer/)
    assert.equal(ok.result?.state.info.relativeUrl, '^/branches/app/fix-kiosk-printer')

    // Back to trunk with the switcher; the guard refuses another project.
    const { targets } = (await worker.request('svn.branches')) as { targets: { id: string; current: boolean }[] }
    assert.ok(targets.find((t) => t.id === 'b:fix-kiosk-printer')?.current)
    assert.deepEqual(await worker.request('svn.switchCheck', { lane: 'trunk' }), {})
    const back = (await worker.request('svn.switch', { lane: 'trunk' })) as { message: string; state: { info: { relativeUrl: string } } }
    assert.equal(back.state.info.relativeUrl, '^/trunk/app')

    const b = (await worker.request('svn.branchCreate', { name: 'spike' })) as { path: string; message: string }
    assert.equal(b.path, '/branches/app/spike')

    // New workspace: no terminal in a remote workspace, the worker checks out on the VM itself.
    const co = (await worker.request('svn.taskBranchCheckout', { lane: c.lane })) as { terminalId?: string; folder: string; ran?: { host: string; revision: number | null } }
    assert.equal(co.terminalId, undefined)
    assert.equal(co.folder, `${shPath(base)}/app-fix-kiosk-printer`)
    assert.deepEqual(co.ran, { host: 'vm', revision: 3 })
    assert.ok(existsSync(join(base, 'app-fix-kiosk-printer', 'a.txt')))
    // A second checkout picks the next free folder.
    const again = (await worker.request('svn.taskBranchCheckout', { lane: c.lane })) as { folder: string }
    assert.equal(again.folder, `${shPath(base)}/app-fix-kiosk-printer-2`)
    await worker.deactivate()
  })
)

test('remote: merge request review and accept, then commit', { skip }, () =>
  withLoopback(async () => {
    const { wc } = featureRepo()
    const worker = await mountWorker(main, { host: remote(shPath(wc)) })
    const mr = (await worker.request('svn.mergeRequest', { lane: 'b:feature' })) as { commits: { message: string }[]; files: { path: string }[] }
    assert.deepEqual(mr.commits.map((c) => c.message), ['add b', 'add four'])
    const d = (await worker.request('svn.mergeDiff', { lane: 'b:feature' })) as { path: string }
    // .orca-svn-diffs under the loopback on Windows, where svn.exe reports the root as C:/… not /c/….
    assert.match(d.path, /^(\.svn\/orca-diffs|\.orca-svn-diffs)\/merge-feature\.svndiff$/)
    assert.match(readFileSync(join(wc, d.path), 'utf8'), /^# \^\/trunk\/app -> \^\/branches\/app\/feature\n[\s\S]*Index: a\.txt/)

    writeFileSync(join(wc, 'scratch.txt'), 'x\n')
    const r = (await worker.request('svn.mergeAccept', { lane: 'b:feature' })) as { conflicts: string[]; commitMessage: string; state: { files: { path: string; status: string }[] } }
    assert.deepEqual(r.conflicts, [])
    const changed = r.state.files.map((f) => `${f.status}:${f.path}`).sort()
    assert.ok(changed.includes('modified:a.txt') && changed.includes('added:b.txt') && changed.includes('modified:.'), changed.join(' '))
    assert.ok(existsSync(join(wc, 'b.txt')))

    const files = r.state.files.filter((f) => f.status !== 'unversioned').map((f) => f.path)
    const c = (await worker.request('svn.commit', { files, message: r.commitMessage })) as { revision: number }
    assert.equal(c.revision, 5)
    await assert.rejects(worker.request('svn.mergeAccept', { lane: 'b:feature' }), /Nothing to merge/)
    await worker.deactivate()
  })
)
