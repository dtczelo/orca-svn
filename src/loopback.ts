// Test helper (not a test file): a "loopback" SSH transport that runs the remote scripts in a
// local `sh -s`, so tests exercise everything but the ssh hop itself on real svnadmin repos.
import { execFileSync, spawn } from 'node:child_process'
import { collect, type SshTransport } from './ssh'

export function hasSh(): boolean {
  try {
    execFileSync('sh', ['-c', 'true'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/** Every script sent, newest last, for assertions. */
export const scripts: string[] = []

export const loopback: SshTransport = (_config, script, timeoutMs, onOutput, signal) =>
  new Promise((done, fail) => {
    scripts.push(script)
    const child = spawn('sh', ['-s'], { windowsHide: true, env: process.env })
    collect(child, script, timeoutMs, onOutput, done, fail, 'sh', signal)
  })

/** The path a POSIX sh sees: C:\x\y is /c/x/y under Git for Windows; unchanged elsewhere. */
export const shPath = (p: string) =>
  process.platform === 'win32' ? p.replace(/^([A-Za-z]):[\\/]/, (_m, d: string) => `/${d.toLowerCase()}/`).replace(/\\/g, '/') : p
