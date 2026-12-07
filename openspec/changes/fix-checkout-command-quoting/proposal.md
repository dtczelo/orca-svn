## Why

The task-branch "checkout in a new folder" builds `svn checkout "<url>" "<folder>"` and runs it in
an Orca terminal (or shows it to paste). Both values were put between double quotes as they are.
Branch names come from the repository (`svn ls`), so anyone who can create a branch can name one
`x$(cmd)` or ``x`cmd` ``: bash and PowerShell expand that inside double quotes and run `cmd` on
the machine of whoever clicks "New workspace" on that branch. A `"` in the name closes the quote.

## What Changes

- `shellSafeUrl()` percent-encodes `$`, `` ` ``, `"`, `!`, `\` and line breaks in the URL (svn
  decodes them, so it is the same branch). `%` stays: URLs already use it.
- The folder goes through the existing `quoteArg()`: refused when it holds `"`, `` ` ``, `$`, `%`,
  `!` or a line break.
- `svn.taskBranchCheckout` reports the refusal as a message; `svn.taskBranchCreate` (the branch
  already exists by then) replaces the paste-ready command with a `#` comment explaining why.

## Capabilities

### New Capabilities
<!-- none -->

### Modified Capabilities
- `svn-panel`: adds a requirement for command lines given to a terminal.

## Impact

- `src/project.ts` (`shellSafeUrl`, `checkoutCommand`), `src/worker.ts` (two call sites), tests.
- Works the same for bash, PowerShell and cmd; no shell detection.
