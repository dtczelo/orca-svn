## 1. P1 — Host seam

- [x] 1.1 `src/host.ts`: `Host` interface, `RunResult`, `SvnRunner`, `IgnoreCheck`, `FolderWatch`, `SvnError`
- [x] 1.2 `src/localHost.ts`: `localHost(run?, ignored?)`, `defaultRunner`, `gitIgnored`, `svnEnv`
- [x] 1.3 `svn.ts` on `Host` (re-exports the old names); `svnWithText` for `-F` files; `saveDiff`/`ignoreGit` async via host file ops
- [x] 1.4 `project.ts` (`readConfig`, `checkoutFolder` async, `createBranch` message text), `merge.ts`, `history.ts` on `Host`
- [x] 1.5 `worker.ts`: `hostFor`/`target()`, caches/watcher/history keyed by host + path
- [x] 1.6 Tests: suite on `localHost`; posix path rules on Windows; `runWithText` temp file removed

## 2. P2 — SSH transport, read-only

- [x] 2.1 `src/ssh.ts`: target validation, `shq`, script builder (`{ exec </dev/null; … }`, `unset LC_ALL; LC_MESSAGES=C`), ssh env (`PROGRAMDATA`, `HOME`), `mapSshError`
- [x] 2.2 `SshHost`; workspace → target resolution (runtime ids from `readContext`, `ssh:` host ids); per-workspace config in `storage:own`
- [x] 2.3 Panel: "Configure SSH access" form, connection test, host badge, ssh error states
- [x] 2.4 Loopback transport tests (local `sh -s`) on real `svnadmin` repos

## 3. P3 — Remote write actions

- [x] 3.1 update, add, revert, resolve, markDeleted, commit (streamed progress), ignore
- [x] 3.2 switch with guard, task branches (checkout over ssh), merge requests
- [x] 3.3 Panel: full changes view on remote workspaces; diff and log controls hidden until P4
- [x] 3.4 Fix: the working-copy root is never git-ignored (git 2.7 + CRLF .gitignore)

## 4. P4 — Diffs and auto-refresh

- [x] 4.1 Remote `.svndiff` + `editor.open` (relative path)
- [x] 4.2 inotify watcher, polling fallback (network mounts); `workspace.changed` already refreshes
- [x] 4.3 `editor.save.before` hook for an immediate refresh on save (manifest `contributes.hooks`: needs a new approval)

## 5. P5 — Performance

- [x] 5.1 Persistent ssh sessions (up to 3 per target) with queue and reconnect
- [x] 5.2 Batched `info + status + head`: dropped, a warm round trip is ~7 ms; a refresh now takes about what `svn status` takes on the VM

## 6. P6 — Hardening and release

- [x] 6.1 Security review of `ssh.ts`, `sshSession.ts`, `sshHost.ts`; harden `normalizeRepoPath`, `checkoutFolder`, diff writes (no symbolic links)
- [x] 6.2 README: Remote workspaces (setup, differences, security, remote machine requirements)
- [x] 6.3 SVN: Show log on a remote workspace points to the SVN History panel
- [ ] 6.4 Version and release notes: left to the maintainer's release process
