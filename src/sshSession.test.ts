// The persistent session transport, on a local `sh -s` (src/loopback.ts) in place of ssh.
import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { hasSh, loopbackSpawn, shPath } from './loopback'
import { FRAME, script, type Spawner, type SshTransport } from './ssh'
import { sessionTransport } from './sshSession'
import { sshHost } from './sshHost'
import * as svn from './svn'
import { hasSvn, tempRepo } from './testRepo'

const skip = !hasSh()
const vm = { target: 'vm' }

/** loopbackSpawn, counting the sessions started. */
function counting(): { spawner: Spawner; count: () => number } {
  let n = 0
  return {
    spawner: (c) => {
      n++
      return loopbackSpawn(c)
    },
    count: () => n
  }
}
const noOneShot: SshTransport = async () => {
  throw new Error('one-shot transport not expected')
}
const run = (t: SshTransport, body: string, timeoutMs = 10_000) => t(vm, script(body), timeoutMs)

test('session: one shell runs scripts in order, keeping stdout, stderr and exit codes apart', { skip }, async () => {
  const { spawner, count } = counting()
  const t = sessionTransport(spawner, noOneShot, undefined, 1)
  try {
    assert.deepEqual(await run(t, "printf 'out\\n'; printf 'err\\n' >&2; exit 3"), { stdout: 'out\n', stderr: 'err\n', code: 3 })
    // exit, trap and cd stay in the request's subshell: the session goes on.
    assert.deepEqual(await run(t, `cd /; trap 'echo bye' EXIT; printf '%s' "é€😀 ${FRAME} 1 0 0 0"`), { stdout: `é€😀 ${FRAME} 1 0 0 0bye\n`, stderr: '', code: 0 })
    const big = await run(t, "i=0; while [ $i -lt 2000 ]; do printf '%0500d\\n' $i; i=$((i+1)); done")
    assert.equal(big.stdout.length, 2000 * 501)
    // Calls made together are queued, answered in call order, on the same session.
    const many = await Promise.all([1, 2, 3, 4, 5].map((i) => run(t, `echo ${i}`)))
    assert.deepEqual(many.map((r) => r.stdout), ['1\n', '2\n', '3\n', '4\n', '5\n'])
    // Locale set once for the session; stdin is not the session's.
    assert.deepEqual(await run(t, 'echo "$LC_MESSAGES"; cat'), { stdout: 'C\n', stderr: '', code: 0 })
    assert.equal(count(), 1)
  } finally {
    t.close()
  }
})

test('session: calls made together run on up to three sessions, reused afterwards', { skip }, async () => {
  const { spawner, count } = counting()
  const t = sessionTransport(spawner, noOneShot)
  try {
    const t0 = Date.now()
    const r = await Promise.all([1, 2, 3].map((i) => run(t, `sleep 1; echo ${i}`)))
    assert.deepEqual(r.map((x) => x.stdout), ['1\n', '2\n', '3\n'])
    assert.ok(Date.now() - t0 < 2500, `took ${Date.now() - t0} ms`)
    await Promise.all([1, 2, 3, 4, 5, 6].map((i) => run(t, `echo ${i}`)))
    assert.equal(count(), 3)
  } finally {
    t.close()
  }
})

test('session: a timed-out script kills the session; the next call opens a new one', { skip }, async () => {
  const { spawner, count } = counting()
  const t = sessionTransport(spawner, noOneShot)
  try {
    await assert.rejects(run(t, 'sleep 5', 300), (e: unknown) => (e as { kind?: string }).kind === 'timeout')
    assert.deepEqual(await run(t, 'echo again'), { stdout: 'again\n', stderr: '', code: 0 })
    assert.equal(count(), 2)
  } finally {
    t.close()
  }
})

test('session: when ssh fails, the call gets its exit code and stderr, as without a session', { skip }, async () => {
  const failing: Spawner = () => ({
    child: spawn('sh', ['-c', 'echo "Permission denied (publickey)." >&2; exit 255'], { windowsHide: true }),
    bin: 'sh'
  })
  const t = sessionTransport(failing, noOneShot)
  const r = await run(t, 'echo never')
  assert.equal(r.code, 255)
  assert.match(r.stderr, /Permission denied \(publickey\)/)
  t.close()
})

test('session: closes when idle, reopens on demand; live output and watches go one-shot', { skip }, async () => {
  const { spawner, count } = counting()
  const oneShot: string[] = []
  const t = sessionTransport(spawner, async (_c, s) => (oneShot.push(s), { stdout: 'one-shot', stderr: '', code: 0 }), 50)
  try {
    await run(t, 'true')
    await new Promise((r) => setTimeout(r, 300))
    await run(t, 'true')
    assert.equal(count(), 2)
    assert.equal((await t(vm, 'x', 1000, () => {})).stdout, 'one-shot')
    assert.equal((await t(vm, 'y', 0)).stdout, 'one-shot')
    assert.equal((await t(vm, 'z', 1000, undefined, new AbortController().signal)).stdout, 'one-shot')
    assert.deepEqual(oneShot, ['x', 'y', 'z'])
    assert.equal(count(), 2)
  } finally {
    t.close()
  }
})

test('session: svn reads and a commit through one session', { skip: skip || !hasSvn() }, async () => {
  const { wc } = tempRepo()
  appendFileSync(join(wc, 'a.txt'), 'over a session\n')
  const { spawner, count } = counting()
  const t = sessionTransport(spawner, noOneShot)
  try {
    const host = sshHost(vm, t)
    const path = shPath(wc)
    const info = await svn.info(host, path)
    assert.equal(info.revision, 1)
    const files = await svn.status(host, path)
    assert.deepEqual(files.map((f) => `${f.status}:${f.path}`), ['modified:a.txt'])
    assert.equal(await svn.commit(host, path, ['a.txt'], 'Message with "quotes" and $(x)'), 2)
    assert.ok(count() <= 3)
  } finally {
    t.close()
  }
})

test('session: a session cut while idle is replaced, and the call retried once', { skip }, async () => {
  let n = 0
  // The first session answers once, then fails the next request with ssh's 255, as when the
  // network dropped it while idle and nothing noticed yet.
  const spawner: Spawner = (c) => {
    n++
    return n === 1 ? { child: spawn('sh', ['-c', 'head -n 6 >/dev/null; printf "@@orca-svn-frame 1 0 3 0\nok\n"; head -n 1 >/dev/null; exit 255'], { windowsHide: true }), bin: 'sh' } : loopbackSpawn(c)
  }
  const t = sessionTransport(spawner, noOneShot, undefined, 1)
  try {
    assert.equal((await run(t, 'echo first')).stdout, 'ok\n')
    assert.deepEqual(await run(t, 'echo second'), { stdout: 'second\n', stderr: '', code: 0 })
    assert.equal(n, 2)
  } finally {
    t.close()
  }
})
