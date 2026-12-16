## ADDED Requirements

### Requirement: Remote working copies
When the focused workspace's working copy is on another machine (a paired Orca runtime or an `ssh:` workspace), the plugin SHALL run svn and read or write the working copy's files on that machine over SSH, with the same panel features as for a local working copy, using that machine's path rules. Until an SSH target is configured or reachable, the panel SHALL say what is missing instead of showing local data.

#### Scenario: Remote workspace without SSH access configured
- **WHEN** the focused workspace is on a paired Orca runtime and no SSH target is configured for it
- **THEN** the panel offers to configure SSH access and runs no svn command

#### Scenario: SSH settings are tested, then saved per remote repository
- **WHEN** the user enters an SSH target (a ~/.ssh/config Host or user@host), tests it and saves it
- **THEN** the test reports the remote svn version, whether the folder is a working copy and the helper tools present, and the target is saved for that repository without any password

#### Scenario: A target that ssh could read as an option is refused
- **WHEN** the SSH target starts with "-" or contains spaces or control characters
- **THEN** the plugin refuses it and never starts ssh with it

#### Scenario: Working on a remote working copy
- **WHEN** a remote workspace has SSH settings and its folder is a working copy
- **THEN** the panel shows its changes, revision, the server revision and SVN History, marks the workspace "SSH · <target>", and update, commit, revert, add, resolve, ignore, switch, task branches and merge requests run svn on that machine

#### Scenario: New workspace for a remote task branch
- **WHEN** the user picks "New workspace" for a task branch of a remote working copy
- **THEN** the plugin checks the branch out on the remote machine next to the working copy (Orca refuses terminals there) and says which folder to add as a project

#### Scenario: Remote diffs
- **WHEN** the user opens a diff (a changed file, a history revision or a merge request) in a remote workspace
- **THEN** the plugin writes the .svndiff on the remote machine inside the workspace and opens it in the SVN Diff editor by workspace-relative path

#### Scenario: Remote auto-refresh
- **WHEN** files of a remote working copy change
- **THEN** the panel refreshes within a couple of seconds when inotifywait is on the machine and the folder is not a network mount, and otherwise every 30 s; a dropped watch session falls back to polling and reconnects, and no watcher outlives its ssh session

#### Scenario: "Path to svn" holds a folder
- **WHEN** the path to svn in the SSH settings is a folder, such as the working copy
- **THEN** saving refuses a path ending in "/", and the connection test names the field instead of reporting the workspace as not a working copy

#### Scenario: ssh fails
- **WHEN** ssh exits 255 (login refused, unknown host key, unreachable host)
- **THEN** the panel shows what failed and how to fix it, with Retry and SSH settings, and never accepts a host key by itself

#### Scenario: Remote paths on a Windows desktop
- **WHEN** the working copy is `/opt/wc` on a Linux VM and Orca runs on Windows
- **THEN** paths are checked and joined with posix rules (`/opt/wc/dir/a.txt`), never as `C:\opt\wc\dir\a.txt`
