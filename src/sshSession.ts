// Persistent ssh sessions per target: a few `sh -s` stay open on the VM and run the scripts sent
// to them, so a refresh no longer pays the ssh handshake for every svn call.
// Win32-OpenSSH has no ControlMaster, hence this. The shell text comes from src/ssh.ts.
import type { ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { SvnError, type RunResult } from './host'
import { FRAME, sessionPreamble, sessionRequest, spawnError, type Spawner, type SshConfig, type SshTransport } from './ssh'

/** A session closes after this long without a request. */
export const SESSION_IDLE_MS = 120_000
/** ssh's own stderr kept for error messages (the end of it). */
const STDERR_KEEP = 16_384

type Job = { script: string; timeoutMs: number; done: (r: RunResult) => void; fail: (e: Error) => void; retried?: boolean }

/** One open `sh -s`; runs one job at a time. `onEnd` fires once when the process is gone. */
function openSession(config: SshConfig, spawner: Spawner, onEnd: () => void) {
  const { child, bin } = spawner(config) as { child: ChildProcess; bin: string }
  let buf = Buffer.alloc(0)
  const errDecoder = new StringDecoder('utf8')
  let stderr = ''
  let ended = false
  let nextId = 1
  /** Requests answered: a session that served some and then fails was probably cut while idle. */
  let answered = 0
  let current: { id: number; job: Job; timer?: ReturnType<typeof setTimeout>; timedOut: boolean } | null = null

  const finish = (fn: () => void) => {
    const c = current
    current = null
    if (c?.timer) clearTimeout(c.timer)
    fn()
  }
  const parse = () => {
    if (!current) return
    const start = buf.indexOf(`${FRAME} `)
    if (start < 0) return
    const eol = buf.indexOf(0x0a, start)
    if (eol < 0) return
    const [, id, code, outLen, errLen] = buf.subarray(start, eol).toString('utf8').trim().split(' ')
    const o = Number(outLen)
    const e = Number(errLen)
    const body = eol + 1
    if (buf.length < body + o + e) return
    const stdout = buf.subarray(body, body + o).toString('utf8')
    const err = buf.subarray(body + o, body + o + e).toString('utf8')
    buf = buf.subarray(body + o + e)
    const job = current.job
    if (Number(id) !== current.id) return finish(() => job.fail(new SvnError('The ssh session got out of step; try again.', 'other')))
    answered++
    finish(() => job.done({ stdout, stderr: err, code: Number(code) }))
  }
  const end = (code: number | null, error?: Error) => {
    if (ended) return
    ended = true
    const c = current
    if (c)
      finish(() => {
        if (c.timedOut) c.job.fail(new SvnError(`The remote command timed out after ${Math.round(c.job.timeoutMs / 1000)} s.`, 'timeout'))
        else if (error) c.job.fail(error)
        // As the one-shot transport would answer: ssh's exit code and stderr (255 → ssh-* kinds).
        else c.job.done({ stdout: '', stderr: stderr + errDecoder.end(), code: code ?? 255 })
      })
    onEnd()
  }

  child.stdout?.on('data', (d: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, d]) : d
    parse()
  })
  child.stderr?.on('data', (d: Buffer) => {
    stderr = (stderr + errDecoder.write(d)).slice(-STDERR_KEEP)
  })
  child.on('error', (e: NodeJS.ErrnoException) => end(null, spawnError(e, bin)))
  child.on('close', (code) => end(code))
  child.stdin?.on('error', () => {})
  child.stdin?.write(sessionPreamble(), 'utf8')

  return {
    get ended() {
      return ended
    },
    get answered() {
      return answered
    },
    run(job: Job) {
      if (ended) return job.done({ stdout: '', stderr, code: 255 })
      const id = nextId++
      current = { id, job, timedOut: false }
      const c = current
      if (job.timeoutMs > 0)
        c.timer = setTimeout(() => {
          c.timedOut = true
          child.kill()
        }, job.timeoutMs)
      // Output a previous, killed request left behind is dropped by the id check.
      buf = Buffer.alloc(0)
      child.stdin?.write(sessionRequest(id, job.script), 'utf8')
    },
    close() {
      if (ended) return
      child.stdin?.end()
      const kill = setTimeout(() => child.kill(), 5_000)
      kill.unref?.()
    }
  }
}

/** Runs plain scripts through persistent sessions: up to `maxSessions` per target, so the
 *  reads a refresh makes together still run together; each session runs one script at a time.
 *  Scripts with live output, an abort signal or no timeout (commit, watch) go to `oneShot`.
 *  A session that dies or times out is replaced on demand; an idle one closes after `idleMs`. */
export function sessionTransport(
  spawner: Spawner,
  oneShot: SshTransport,
  idleMs = SESSION_IDLE_MS,
  maxSessions = 3
): SshTransport & { close(): void } {
  type Slot = { session: ReturnType<typeof openSession>; busy: boolean; idle?: ReturnType<typeof setTimeout> }
  type Pool = { queue: Job[]; slots: Slot[] }
  const pools = new Map<string, Pool>()
  const keyOf = (c: SshConfig) => JSON.stringify([c.target, c.port ?? null, c.svn ?? null])

  const pump = (config: SshConfig, pool: Pool) => {
    pool.slots = pool.slots.filter((s) => !s.session.ended)
    while (pool.queue.length) {
      let slot = pool.slots.find((s) => !s.busy)
      if (!slot) {
        if (pool.slots.length >= maxSessions) return
        slot = { session: openSession(config, spawner, () => {}), busy: false }
        pool.slots.push(slot)
      }
      if (slot.idle) clearTimeout(slot.idle)
      slot.idle = undefined
      const job = pool.queue.shift() as Job
      const s = slot
      s.busy = true
      const after = () => {
        s.busy = false
        if (!s.session.ended) {
          s.idle = setTimeout(() => {
            s.session.close()
            pool.slots = pool.slots.filter((x) => x !== s)
          }, idleMs)
          s.idle.unref?.()
        }
        pump(config, pool)
      }
      const warm = s.session.answered > 0
      s.session.run({
        ...job,
        done: (r) => {
          // ssh failed on a session that worked before (cut while idle): once more on a new one.
          if (r.code === 255 && warm && s.session.ended && !job.retried) {
            pool.queue.unshift({ ...job, retried: true })
            return after()
          }
          after()
          job.done(r)
        },
        fail: (e) => {
          after()
          job.fail(e)
        }
      })
    }
  }

  const transport = ((config, script, timeoutMs, onOutput, signal) => {
    if (onOutput || signal || timeoutMs <= 0) return oneShot(config, script, timeoutMs, onOutput, signal)
    return new Promise<RunResult>((done, fail) => {
      const key = keyOf(config)
      let pool = pools.get(key)
      if (!pool) pools.set(key, (pool = { queue: [], slots: [] }))
      pool.queue.push({ script, timeoutMs, done, fail })
      pump(config, pool)
    })
  }) as SshTransport & { close(): void }
  transport.close = () => {
    for (const pool of pools.values()) {
      for (const job of pool.queue.splice(0)) job.fail(new SvnError('The ssh session was closed.', 'other'))
      for (const slot of pool.slots) {
        if (slot.idle) clearTimeout(slot.idle)
        slot.session.close()
      }
      pool.slots = []
    }
    pools.clear()
  }
  return transport
}
