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
- `src/host.ts` defines `Host`: the machine a working copy is on (`run` svn, `runWithText` for `-F` temp files, file ops, `watch`, its `path` rules) plus `SvnError`. Nothing else may use `node:fs`, `tmpdir` or `execFile` for the working copy. `src/localHost.ts` is the local implementation (`execFile`, no shell; `svnEnv` forces English svn messages).
- `src/svn.ts` builds every svn call on a `Host`: always `--non-interactive`, XML parsing, error mapping to `SvnError.kind`, `resolveInside()` path guard (pass `host.path`: remote paths are posix even on Windows), commit message via `runWithText`.
- `src/worker.ts` resolves the focused workspace (`readContext` + `workspace.list`) to a `Target` (workspace + `Host`, `hostFor`; remote = not supported yet), single-flight state reads, debounced `host.watch` (`src/watch.ts` locally, ignores `.svn/`). Caches and the watcher are keyed by `host.key` + path. Tests inject `options.runner`.
- Remote workspaces (in progress): OpenSpec change `remote-host-abstraction`; P0 spike findings in `docs/spike-ssh.md` on branch `spike/ssh`.
- `src/panel.tsx` is a components panel (no DOM/hooks, atoms only); it only calls `plugin.request`.
- `src/taskName.ts` is the pure task-branch naming (feature-/fix- + slug) shared by panel and worker; no imports so the panel can load it.
- `src/project.ts` scopes branches per project in multi-project repos (`^/trunk/<p>`, `^/branches/<p>/<name>`, legacy `^/branches/<p>-<name>`), the switch guard (same project, no edited secret files) and new-branch paths. Override with `{"branchesPath": "^/branches/<p>"}` in `.orca-svn.json` (workspace) or `.svn/orca-svn.json`.
- `src/testRepo.ts` is a test helper (not a test file) so other tests can import it.
- Text inside components must be a single string (`{`r${n}`}`), or test `find({ text })` won't match.
