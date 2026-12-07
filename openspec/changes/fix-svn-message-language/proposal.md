## Why

The plugin reads svn's human-readable output: `Committed revision N`, `Updated to revision N`,
`out of date`, the `C    path` update lines. A localized svn client prints those in the user's
language: SlikSVN on a French Windows prints `Révision 2 propagée.` Commit and update then report
no revision, error mapping misses its patterns, and 7 tests fail on such a machine.

## What Changes

- `svnEnv()` builds svn's environment: `LC_MESSAGES=C` for English messages; `LC_ALL` (which
  would override it) is dropped and its value kept as `LC_CTYPE`, so file names keep their
  encoding. Never `LC_ALL=C`: svn then refuses non-ASCII file names.
- `defaultRunner` passes it to `execFile`.

## Capabilities

### New Capabilities
<!-- none -->

### Modified Capabilities
- `svn-panel`: adds a requirement that the plugin works whatever the svn client's language.

## Impact

- `src/svn.ts` (`svnEnv`, `defaultRunner`), tests. Same approach as svn-scm (VS Code).
