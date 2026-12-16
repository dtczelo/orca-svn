# Spike P0 — remote workspaces (2026-12-07)

Throwaway probe handlers in the worker (not kept), driven with
`orca plugin dev request . spike.<name> --data '<json>'` against the desktop Orca on Windows.

## Setup actually in use

The remote SVN workspaces are **not** `ssh:…` workspaces. They live in **paired Orca runtimes**
(`orcad` deployed on the VM, reached through an SSH tunnel). `orca environment list` shows, for
each runtime, `connectionDependency: "ssh-tunnel"` and `orcadDeployment.sshTargetId`. `orca host
list` maps that ssh target id to its name (the `~/.ssh/config` host).

Two test VMs, each with a paired runtime and a working copy:

| VM | svn | Notes |
|---|---|---|
| A | 1.9.3 | Old Ubuntu LTS, ext4, inotifywait, `/bin/sh` is dash, a non-English `LANG` |
| B | 1.14.5 | Its working copy is a **network mount (SMB) of VM A's working copy**; the VM's locale is not installed (svn prints LC_CTYPE warnings); no inotifywait, and inotify would not see edits made on VM A anyway |

## Results

| Spike | Result |
|---|---|
| S1 `workspace.list` / `project.list` | Runtime workspaces are **absent** (only `local`/null rows). `workspace.readContext` does return their id, `<repoId>::<absolute remote path>`. Seen from the runtime, `hostId` is `local`. SSH host ids are opaque (`ssh:ssh-<number>-<suffix>`), never `user@host`. |
| S2 `terminal.create` | **Refused**: `no workspace has this id`. `terminal.read` also needs `terminal:read` (not granted). `readContext.terminals` is `[]` for them. |
| S3 `editor.open` | **Works** with a workspace-relative path; absolute paths are refused (`path must be relative and inside the workspace`). A `.svndiff` written on the VM by ssh renders in the **SVN Diff** custom editor. |
| S4 ssh from the worker | `ssh` resolves to `C:\Windows\System32\OpenSSH\ssh.exe`. The worker env is stripped (no `PROGRAMDATA`, `HOME`, `ProgramFiles`…): Win32-OpenSSH then **exits 255 silently**, even for `-V`. With `PROGRAMDATA` added it works: key auth, no agent, ~350–700 ms per call. Git's `ssh.exe` cannot read an `IdentityFile` given as a Windows drive path. |
| S5 events | `workspace.changed` fires on focus changes with the remote id. `editor.save.before` fires for a save in the remote workspace with `workspaceId` and a **relative** `path`. `agent.tool.after` not tested (types say agents on SSH hosts are not hooked). |
| Plugins on the runtime | `orca plugin list --environment …`: "Plugin service is not available on this runtime" → the worker cannot run server-side. |

## Impact on the plan

(Section numbers refer to the implementation plan; the outcome is the OpenSpec change
`add-remote-workspaces`.)

- **§2.1/2.2 (hostFor)**: the main target is the runtime case, not `ssh:…`. A remote workspace is
  one whose `readContext.workspaceId` has no `workspace.list` row; its path is the part after `::`
  (undocumented format → guard it). Mapping it to an ssh target has no plugin API: per-workspace
  config in the panel (target picked from `~/.ssh/config` hosts), optionally pre-filled by asking
  the `orca` CLI (`environment list` → `orcadDeployment.sshTargetId` → `host list`). Keep `ssh:…`
  workspaces on the same `SshHost`.
- **§3.1**: spawn ssh with `PROGRAMDATA` (and `HOME`=`USERPROFILE`) restored; default binary =
  absolute System32 OpenSSH path. Map "exit 255 with empty stderr" to `ssh-config`.
- **§3.2**: wrap scripts in `{ exec </dev/null; …; }`; `unset LC_ALL; LC_MESSAGES=C`; strip
  `svn: warning: cannot set LC_CTYPE locale` lines from stderr. Target svn ≥ 1.9 (check options).
- **§5**: inotify viable on VM A (not on B's network mount); `editor.save.before` + `workspace.changed` usable as extra
  triggers (needs `contributes.hooks`, i.e. a new approval).
- **§6**: diff via `editor.open` with a relative path is confirmed. Plan B (terminal) is impossible:
  every feature that opens a terminal (`svn log`, task-branch checkout) needs another route for
  remote workspaces (run over ssh, or show in the History panel).
