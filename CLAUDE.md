# CLAUDE.md

## What this is

An Orca plugin (repo root: `orca-plugin.json`, `src/`) adding an SVN sidebar panel: status, commit, update, revert, add, resolve, diff/log in a terminal. Built like `../Orca-openspec`. Development is tracked with OpenSpec (`openspec/`).

## Commands

No build step or package install; Orca transpiles TS/TSX.

```sh
orca plugin test .        # all *.test.ts(x); svn tests use a real repo from svnadmin create
orca plugin check .
orca plugin validate .
orca plugin types .       # regenerate .orca/types (gitignored)
orca plugin dev watch .
```

API reference: `orca skills get orca-plugin-authoring` and `.orca/types/`.

## Architecture

- `src/protocol.ts` declares every panel↔worker request/event. Add messages there first.
- `src/host.ts` defines `Host`: the machine a working copy is on (`run` svn, `runWithText` for `-F` temp files, file ops, `watch`, its `path` rules) plus `SvnError`. Nothing else may use `node:fs`, `tmpdir` or `execFile` for the working copy. `src/localHost.ts` is the local implementation (`execFile`, no shell; `svnEnv` forces English svn messages). `src/sshHost.ts` is the remote one: every operation is one POSIX sh script sent on the stdin of `ssh … /bin/sh -s`.
- `src/svn.ts` builds every svn call on a `Host`: always `--non-interactive`, XML parsing, error mapping to `SvnError.kind`, `resolveInside()` path guard (pass `host.path`: remote paths are posix even on Windows), commit message via `runWithText`.
- `src/ssh.ts` is the only module that writes shell: `shq` quoting, the script wrapper (`exec </dev/null`, `LC_MESSAGES=C`, never `LC_ALL=C`), target checks (no leading `-`), the Win32-OpenSSH binary and env (`PROGRAMDATA`), `mapSshError` (exit 255 → `ssh-*` kinds), the session preamble and request framing, the watch script. Never `StrictHostKeyChecking=no`, agent forwarding or stored passwords.
- `src/sshSession.ts` keeps up to three `sh -s` sessions per target open on the VM (Win32-OpenSSH has no ControlMaster): each script runs in a subshell, its output comes back framed by exit code and byte counts. Dead or timed-out sessions are replaced, idle ones close after 2 min, a session cut while idle gets one retry. Scripts with live output, an abort signal or no timeout (commit, watch) use a one-shot connection.
- `src/worker.ts` resolves the focused workspace (`readContext` + `workspace.list`; a paired runtime's workspace is only in `readContext`, id `<repoId>::/path`) to a `Target` (workspace + `Host`, `hostFor`; remote = `SshHost` from the SSH settings in `orca.storage`, `targets.<repoId>` or `hosts.<hostId>`; on remote, diffs are written on the VM and opened by workspace-relative path (`editor.open` refuses absolute ones there), `svn log` in a terminal is not available (`HostTag.log`), and a task-branch checkout runs on the VM because Orca refuses terminals there), single-flight state reads, debounced `host.watch` (`src/watch.ts` locally, ignores `.svn/`; remotely `watchRemote` in `sshHost.ts`: `inotifywait` over a long ssh session with a heartbeat, else polling every `options.sshPollMs`, also on network mounts). Caches and the watcher are keyed by `host.key` + path. Tests inject `options.runner` and `options.sshTransport`. `src/orcaCli.ts` guesses a remote workspace's ssh target from the `orca` CLI (best effort).
- Remote workspaces (in progress): OpenSpec change `add-remote-workspaces`; P0 spike findings in `docs/spike-ssh.md`.
- `src/panel.tsx` is a components panel (no DOM/hooks, atoms only); it only calls `plugin.request`.
- `src/taskName.ts` is the pure task-branch naming (feature-/fix- + slug) shared by panel and worker; no imports so the panel can load it.
- `src/project.ts` scopes branches per project in multi-project repos (`^/trunk/<p>`, `^/branches/<p>/<name>`, legacy `^/branches/<p>-<name>`), the switch guard (same project, no edited secret files) and new-branch paths. Override with `{"branchesPath": "^/branches/<p>"}` in `.orca-svn.json` (workspace) or `.svn/orca-svn.json`.
- `src/testRepo.ts` and `src/loopback.ts` (an `SshTransport` running the remote scripts in a local `sh -s`) are test helpers, not test files, so other tests can import them.
- Text inside components must be a single string (`{`r${n}`}`), or test `find({ text })` won't match.
