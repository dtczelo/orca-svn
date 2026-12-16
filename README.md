<div align="center">

<img src="assets/icon.png" alt="SVN for Orca icon" width="112" height="112">

<h1>SVN for Orca</h1>

<p>
<b>Subversion in Orca's sidebar.</b><br>
See a working copy's changes, then update, commit, revert, add, resolve and diff from one SVN panel. Orca's built-in Source Control view stays git-only; SVN lives in this panel.
</p>

<p>
<a href="LICENSE"><img alt="Apache-2.0 licence" src="https://img.shields.io/badge/licence-Apache--2.0-6e7781?style=flat-square"></a>
<img alt="Requires Orca 1.4.259 or later" src="https://img.shields.io/badge/Orca-1.4.259%2B-3b82f6?style=flat-square">
<img alt="Windows supported" src="https://img.shields.io/badge/Windows-supported-2ea043?style=flat-square">
</p>

<p>
<a href="#install">Install</a> ·
<a href="#changes-and-commit">Changes and commit</a> ·
<a href="#history">History</a> ·
<a href="#diffs">Diffs</a> ·
<a href="#task-branches">Task branches</a> ·
<a href="#remote-workspaces">Remote workspaces</a> ·
<a href="#requirements">Requirements</a> ·
<a href="#develop">Develop</a>
</p>

<img src="assets/cover.png" width="830" alt="SVN for Orca: the SVN changes panel, the SVN History revision tree and the SVN Diff viewer side by side.">

<p><sub>The SVN changes panel, the SVN History revision tree and the SVN Diff viewer.</sub></p>

</div>

## Install

[Open it in Orca](https://orca.dev/plugins/jameslatajan/orca-svn) or run:

```sh
orca plugin install jameslatajan.svn
```

> [!NOTE]
> Needs Orca 1.4.259 or newer and the Subversion command-line client (`svn`) on PATH. With TortoiseSVN, re-run its installer and enable **command line client tools**. See [Requirements](#requirements).

## Changes and commit

<img align="right" width="320" src="assets/screenshot-changes.png" alt="SVN panel showing a conflicted file, modified, added and deleted files with checkboxes, a commit message and a warning that the server has newer revisions.">

The **SVN** sidebar panel for Subversion working copies shows:

- working-copy URL and revision;
- changed files grouped as Conflicted, Modified, Added, Deleted, Missing, Unversioned;
- tick files, write a message, **Commit** (unversioned files you tick are added first, and missing `!` files —
  deleted outside SVN — are `svn delete`d first, all in one commit);
- while a commit runs the button shows **Committing…** with a spinner; if it takes a while (a commit hook or
  approval step holding it), the panel says it is waiting and shows the last line svn or the hook printed.
  A refused commit shows the hook's message and keeps your message and ticks;
- **Update**, and per file **Diff** (opens in a terminal), **Add**, **Resolve**, **Revert** (with confirm);
  for missing files **Mark as deleted** (with confirm) and **Restore** (`svn revert` brings the file back);
- palette: SVN: Update, SVN: Commit…, SVN: New task branch…, SVN: Refresh, SVN: Show log;
- refreshes on workspace switch, after each action, and when files change (ignores `.svn/`).

<sub>Changes, conflicts and commit in the sidebar</sub>

<br clear="right">

## History

<img align="right" width="320" src="assets/screenshot-history.png" alt="SVN History panel drawing trunk and three branches as coloured lanes with branch points, a merge, tags, and details for revision r4184.">

Revision tree with branches, merges and tags.

<br clear="right">

## Diffs

<img align="right" width="320" src="assets/screenshot-diff.png" alt="SVN Diff editor tab showing three changed files as cards with old and new line numbers and green and red changed lines.">

Diffs open in a full editor tab.

<br clear="right">

## Task branches

One task, one branch: every change goes on a short-lived branch copied from the project's trunk, then back through
a [merge request](#merge-requests). **New task branch…** (or palette **SVN: New task branch…**) makes that one click
from any project working copy on `^/trunk/<project>` or one of its branches:

1. Pick **Feature** or **Fix**, type a short name and, optionally, a commit message for the copy. The name is
   slugified (`Kiosk printer!` → `fix-kiosk-printer`, at least 3 characters) and the full path is previewed, e.g.
   `^/branches/<project>/fix-kiosk-printer` (under the `branchesPath` override, or a prefix above
   trunk/branches/tags, when the repository has one).
2. **Create** copies the project's trunk at HEAD on the server (`svn copy`, even when you are on another branch).
3. Then either:
   - **Switch here**: switches this working copy, but only with no versioned local changes (unversioned files
     stay and never block). Blocking files are listed as in a merge request, with **Open diff**, **Revert**,
     **Revert all** and **Commit these first**; the list follows the working copy until it is clean.
   - **New workspace**: checks the branch out into a new folder next to this working copy
     (`<folder>-<branch>`, `-2`… if taken) in a terminal. Orca's plugin API can only create Git worktree
     workspaces, not open a new folder, so add that folder to Orca as a project afterwards; the panel shows the
     `svn checkout` command to copy and says why.

The new branch shows in **Switch branch…** and in the **Merge request…** list straight away.

## Merge requests

Review a branch and merge it into its trunk without typing `svn merge`:

1. Check out (or switch to) the project's trunk, with no local changes.
2. **Merge request…** → pick a branch → **Review** lists the commits trunk does not have yet
   (`svn mergeinfo --show-revs eligible`) and the files they touch. **Open diff** shows trunk → branch in a diff tab.
   If local changes block Accept, the review lists them (status letter + path; unversioned files never block)
   with **Open diff**, per-file **Revert** (or **Mark as deleted** / **Restore** for missing files) and **Revert all** (both confirm first), and **Commit these first**,
   which ticks them in the normal commit form. The review refreshes after a revert or commit.
3. **Accept merge** updates the working copy and runs `svn merge ^/branches/... .`. Conflicts land in the
   Conflicted list for **Resolve**.
4. Nothing is committed for you: the commit form is filled with `Merge <branch> into <trunk> (rA-rB, N commits)`
   and the merged files (including `.` for `svn:mergeinfo`) are ticked. Press **Commit** when satisfied, so any
   commit guard (e.g. an agent guard waiting for owner approval) still applies.

Branches come from the same project scoping as the switcher (`^/trunk/<p>` ↔ `^/branches/<p>/<name>`, legacy
`^/branches/<p>-<name>`, `branchesPath` override, and plain `<prefix>/trunk` layouts). Merge requests are local;
`MergeRequestRemote` in `src/merge.ts` is the seam for a future Assembla backend (not built).

## Remote workspaces

When a workspace's working copy is on another machine (an Orca SSH workspace, or a workspace of a paired
Orca server), the plugin runs `svn` on that machine over SSH, with your own SSH setup.

1. Focus the workspace. The panel asks for **SSH access**: a `Host` from `~/.ssh/config` or `user@host`, a port,
   and optionally the path to the svn program there (empty: `svn` from PATH). The plugin suggests the host Orca
   itself uses to reach that workspace.
2. **Test connection** reports the remote svn version, the working-copy root, the helper tools found and how the
   panel will refresh. **Save** keeps the settings per repository of the Orca server (or per Orca SSH host).
3. The whole panel then works as for a local working copy, with an **SSH · host** badge: changes, commit,
   update, revert, add, resolve, ignore, switch, task branches, merge requests, SVN History and diffs.

Differences from a local working copy:

- Orca opens no terminals in a remote workspace, so **SVN: Show log** points to the SVN History panel, and
  **New workspace** for a task branch runs `svn checkout` on the remote machine, next to the working copy. Add
  that folder to Orca as a project on the same host.
- Refresh: on file changes when `inotifywait` is on the remote machine. Otherwise, and on network mounts where
  edits made from other machines raise no events, every 30 s. Saving a file in Orca also refreshes it.

Security:

- Key authentication only. ssh runs in batch mode, so it never prompts, and the plugin stores no password.
- The host key must already be known: connect once with `ssh <host>` from a terminal. The plugin never accepts
  or changes host keys, and never forwards your agent.
- Every operation is a fixed `/bin/sh -s` with the script on stdin, and every value is quoted. Up to three
  sessions per host stay open while you work, and each closes after 2 minutes unused.

Requirements on the remote machine:

- Linux or another Unix with a POSIX `/bin/sh` (Windows machines are not supported), `svn` 1.9 or newer, `mktemp`.
- Optional: `timeout` (coreutils; stops svn there when it runs too long), `git` (`.gitignore` checks),
  `inotifywait` (package `inotify-tools`; refresh on file changes). On a very large working copy, raise
  `fs.inotify.max_user_watches` if needed.
- The repository login saved there: run `svn update` once on that machine.
- On this computer: the OpenSSH client (on Windows, the built-in **OpenSSH Client** optional feature).

## Requirements

- **Orca** 1.4.259 or newer (`engines.orca` in `orca-plugin.json`; developed and tested on Orca 1.4.263).
- **Subversion** command-line client 1.15.x or compatible (developed and tested on svn 1.15.0).
- The `svn` command-line client on PATH. With TortoiseSVN, re-run its installer and enable **command line client tools**.
- A saved login: run `svn update` once in a terminal and let it store your credentials. The plugin always runs `svn --non-interactive` and never asks for or stores passwords.
- For a working copy on another machine, see [Remote workspaces](#remote-workspaces).

## Develop

<details>
<summary>Commands</summary>

```sh
orca plugin types .      # generate .orca/types
orca plugin test .       # unit + real temp-repo tests (svnadmin needed)
orca plugin check .
orca plugin dev watch .  # load into the running Orca app
```

</details>
