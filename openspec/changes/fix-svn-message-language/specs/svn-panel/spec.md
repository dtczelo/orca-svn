## ADDED Requirements

### Requirement: Any svn client language
The plugin SHALL run svn with English messages whatever the user's locale or the svn client's language, without changing how file names are encoded.

#### Scenario: French svn client
- **WHEN** the svn client prints French messages by default and the user commits
- **THEN** the panel shows "Committed revision N" with the new revision

#### Scenario: Non-ASCII file names
- **WHEN** a changed file is named `é b.txt`
- **THEN** status, commit and diff still handle it
