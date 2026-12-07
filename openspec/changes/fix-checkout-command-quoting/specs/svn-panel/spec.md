## ADDED Requirements

### Requirement: Safe terminal command lines
A command line the plugin runs in a terminal or offers to paste SHALL double-quote each argument and SHALL NOT let a shell (bash, PowerShell or cmd) expand or end the quotes: characters a shell expands inside double quotes SHALL be percent-encoded in URLs and SHALL make the plugin refuse a local path.

#### Scenario: Branch named with command substitution
- **WHEN** the repository has a branch `^/branches/app/x$(touch pwned)` and the user opens it as a new checkout
- **THEN** the terminal receives `svn checkout "…/x%24(touch pwned)" "<folder>"` and no command runs

#### Scenario: Unsafe checkout folder
- **WHEN** the checkout folder would contain `$`, a backtick, `"`, `%`, `!` or a line break
- **THEN** the plugin shows an error instead of opening a terminal
