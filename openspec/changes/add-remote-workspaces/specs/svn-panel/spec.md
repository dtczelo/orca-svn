## ADDED Requirements

### Requirement: Remote working copies
When the focused workspace's working copy is on another machine (a paired Orca runtime or an `ssh:` workspace), the plugin SHALL run svn and read or write the working copy's files on that machine over SSH, with the same panel features as for a local working copy, using that machine's path rules. Until an SSH target is configured or reachable, the panel SHALL say what is missing instead of showing local data.

#### Scenario: Remote workspace without SSH access configured
- **WHEN** the focused workspace is on a paired Orca runtime and no SSH target is configured for it
- **THEN** the panel offers to configure SSH access and runs no svn command

#### Scenario: Remote paths on a Windows desktop
- **WHEN** the working copy is `/opt/wc` on a Linux VM and Orca runs on Windows
- **THEN** paths are checked and joined with posix rules (`/opt/wc/dir/a.txt`), never as `C:\opt\wc\dir\a.txt`
