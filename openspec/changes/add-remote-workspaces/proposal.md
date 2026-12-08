## Why

The SVN panel only works on a working copy on the machine that runs Orca. Remote SVN
workspaces (paired Orca runtimes reached through an SSH tunnel, or `ssh:` workspaces) show
"Remote workspaces are not supported yet". The plugin worker always runs on the desktop
(plugins cannot run on a paired runtime), and the host API gives no command execution or file
access on a remote host, so the worker has to run svn on the VM itself, over SSH.

P0 spike findings: `docs/spike-ssh.md`.

## What Changes

- **P1 (done)** A `Host` seam (`src/host.ts`) under all svn and working-copy access: `run`,
  `runWithText` (temp file for `-F`), `gitIgnored`, file ops, `watch`, and the machine's `path`
  rules. `LocalHost` (`src/localHost.ts`) keeps today's behaviour. `svn.ts`, `project.ts`,
  `merge.ts`, `history.ts` take a `Host`; path checks take its path rules (posix paths work on
  Windows). The worker resolves a `Target` (workspace + host); caches, the watcher and the history
  cursor are keyed by host + path.
- **P2 (done)** `SshHost` over the system ssh client (one script on stdin per call, `BatchMode`, no
  shell on the desktop side), remote target configuration per workspace in the panel, connection
  test, read-only features (state, changes, behind, history, branches).
- **P3 (done)** Remote write actions (update, add, revert, resolve, commit with its message in a
  private temp file, ignore, switch, task branches with the checkout run on the VM, merge requests).
- **P4 (done)** Remote diffs in the SVN Diff editor (`editor.open` with a workspace-relative
  path) and auto-refresh: inotifywait over a long ssh session, polling every 30 s without it or
  on network mounts, Orca's `workspace.changed`, and the `editor.save.before` hook.
- **P5 (done)** Persistent ssh sessions (no ControlMaster on Win32-OpenSSH): a warm round trip
  drops from ~300 ms to ~7 ms; batching the state reads is not worth it after that.
- **P6 (done, but the release)** Security review and hardening, README. The version and release
  notes are left to the maintainer's release process.

## Out of scope

- Windows VMs over SSH, ssh password auth, `svn+ssh://` repositories needing agent forwarding.
- Hiding the SVN sidebar tabs outside SVN workspaces (no Orca API for it yet).

## Capabilities

### New Capabilities
<!-- none -->

### Modified Capabilities
- `svn-panel`: remote workspaces become supported.

## Impact

- P1: new `src/host.ts`, `src/localHost.ts`; refactor of `svn.ts`, `project.ts`, `merge.ts`,
  `history.ts`, `worker.ts`, `watch.ts`. No manifest or capability change.
- P2: new `src/ssh.ts`, `src/sshHost.ts`, `src/orcaCli.ts`; protocol: `needs-ssh-config` and
  `ssh-error` states, `host` tag, `svn.hostConfig.*` requests; panel SSH settings form. SSH
  settings live in the plugin's storage (`storage:own`, already granted). No manifest change.
- P4: manifest `contributes.hooks`: `editor.save.before` (onError `pass`). No new capability.
- P5: new `src/sshSession.ts`; the worker's default transport keeps persistent sessions.
- Depends on the fixes `fix-checkout-command-quoting` and `fix-svn-message-language`.
