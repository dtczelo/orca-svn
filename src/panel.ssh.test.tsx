import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { HostConfigInfo, SvnState } from './protocol'

const host = { kind: 'ssh' as const, label: 'vm.example', diffs: false, log: false }
const info = { url: 'svn://s/r/trunk', relativeUrl: '^/trunk', root: '/srv/wc', revision: 7, lastChangedRevision: 7, lastAuthor: 'jo' }
const needs: SvnState = { status: 'needs-ssh-config', workspace: 'vm work', files: [] }
const remoteOk: SvnState = { status: 'ok', workspace: 'vm work', host, info, files: [{ path: 'a.txt', status: 'modified' }, { path: 'n.txt', status: 'unversioned' }], behind: { head: 9 } }
const form: HostConfigInfo = { workspace: 'vm work', folder: '/srv/wc', scope: 'repo', config: null, aliases: ['vm.example', 'other'] }

test('remote workspace without SSH settings: the form tests, then saves the target', async () => {
  const calls: { name: string; input: unknown }[] = []
  const h = mockHost({
    requests: {
      'svn.state': needs,
      'svn.hostConfig.get': form,
      'svn.hostConfig.suggest': { suggestion: 'vm.example' },
      'svn.hostConfig.test': (input) => (calls.push({ name: 'test', input }), { ok: false, message: '/srv/wc is not an SVN working copy.', lines: ['Connected as ubuntu (Linux 4.4).', 'svn 1.9.3 at /usr/bin/svn'] }),
      'svn.hostConfig.set': (input) => (calls.push({ name: 'set', input }), remoteOk)
    }
  })
  const view = await mount(panel, { host: h })
  await view.settled()
  assert.ok(view.find({ text: 'SSH access' }) ?? view.find({ label: 'SSH access' }))
  // The guess from Orca's SSH setup fills the empty target.
  assert.ok(view.find({ text: 'Orca reaches this workspace through vm.example.' }))
  await view.type({ label: 'Port' }, 'abc')
  await view.press({ text: 'Test connection' })
  assert.ok(view.find({ text: 'The port must be a number from 1 to 65535.' }))
  await view.type({ label: 'Port' }, '2222', { replace: true })
  await view.press({ text: 'Test connection' })
  assert.deepEqual(calls[0], { name: 'test', input: { target: 'vm.example', port: 2222 } })
  assert.ok(view.find({ text: '/srv/wc is not an SVN working copy.' }) ?? view.find({ label: '/srv/wc is not an SVN working copy.' }))
  assert.ok(view.find({ text: 'svn 1.9.3 at /usr/bin/svn' }))
  await view.type({ label: 'Path to the svn program (optional)' }, '/opt/svn/bin/svn')
  await view.press({ text: 'Save' })
  assert.deepEqual(calls[1], { name: 'set', input: { target: 'vm.example', port: 2222, svn: '/opt/svn/bin/svn' } })
  // Saved: the remote changes view.
  assert.ok(view.find({ text: 'SSH · vm.example' }))
  assert.equal(view.find({ text: 'SSH access' }), null)
  await view.unmount()
})

test('remote workspace: commit and the other actions, no diff or log yet', async () => {
  const commits: unknown[] = []
  const view = await mount(panel, {
    host: mockHost({
      requests: {
        'svn.state': remoteOk,
        'svn.commit': (input) => (commits.push(input), { message: 'Committed revision 8.', state: { ...remoteOk, files: [] }, revision: 8 })
      }
    })
  })
  assert.ok(view.find({ text: 'SSH · vm.example' }))
  assert.ok(view.find({ text: 'diffs not available yet' }))
  assert.ok(view.find({ text: 'Working copy is at r7; the server has r9.' }))
  for (const text of ['Update to latest', 'Add all', 'Select all']) assert.ok(view.find({ text }), text)
  for (const label of ['Update', 'Revert a.txt', 'Add n.txt', 'SSH settings']) assert.ok(view.find({ label }), label)
  for (const label of ['Diff a.txt', 'Show log']) assert.equal(view.find({ label }), null, label)
  await view.toggle({ label: ' ' })
  await view.type({ label: 'Commit message' }, 'Remote fix')
  await view.press({ text: 'Commit 1 file' })
  assert.deepEqual(commits, [{ files: ['a.txt'], message: 'Remote fix' }])
  assert.ok(view.find({ text: 'Committed revision 8.' }))
  await view.unmount()
})

test('remote task branch: "New workspace" checks out on the VM', async () => {
  const s: SvnState = { ...remoteOk, files: [], where: { project: 'app', line: 'trunk' } }
  const view = await mount(panel, {
    host: mockHost({
      requests: {
        'svn.state': s,
        'svn.taskBranchInfo': { project: 'app', base: '^/branches/app', trunk: '^/trunk/app' },
        'svn.taskBranchCreate': {
          message: 'Created ^/branches/app/fix-x at r9 from ^/trunk/app.',
          name: 'fix-x',
          path: '^/branches/app/fix-x',
          lane: 'b:fix-x',
          revision: 9,
          checkout: { folder: '/srv/wc-fix-x', command: 'svn checkout "svn://s/r/branches/app/fix-x" "/srv/wc-fix-x"' },
          workspaceNote: 'No folder workspaces from plugins.'
        },
        'svn.taskBranchCheckout': { folder: '/srv/wc-fix-x', command: 'svn checkout X', ran: { host: 'vm.example', revision: 9 } }
      }
    })
  })
  await view.press({ text: 'New task branch…' })
  await view.type({ label: 'Short name' }, 'x thing')
  await view.press({ text: 'Create' })
  await view.press({ text: 'New workspace' })
  assert.ok(view.find({ text: 'Checked out on vm.example' }) ?? view.find({ label: 'Checked out on vm.example' }))
  assert.ok(view.find({ text: 'Revision 9 is in /srv/wc-fix-x. Add that folder to Orca as a project on the same host to work on it in its own workspace.' }))
  await view.unmount()
})

test('ssh errors explain themselves and lead back to the settings', async () => {
  const s: SvnState = { status: 'ssh-error', workspace: 'vm work', host, files: [], errorKind: 'ssh-hostkey', error: 'The host key of vm.example is unknown or has changed.' }
  const view = await mount(panel, {
    host: mockHost({ requests: { 'svn.state': s, 'svn.hostConfig.get': { ...form, config: { target: 'vm.example' } } } })
  })
  assert.ok(view.find({ text: 'Host key not trusted' }) ?? view.find({ label: 'Host key not trusted' }))
  assert.ok(view.find({ text: 'The host key of vm.example is unknown or has changed.' }))
  await view.press({ text: 'SSH settings' })
  assert.ok(view.find({ text: 'Forget' }))
  await view.press({ text: 'Cancel' })
  assert.ok(view.find({ text: 'Host key not trusted' }) ?? view.find({ label: 'Host key not trusted' }))
  await view.unmount()
})

test('sshSettings: trims, parses the port, drops empty fields', () => {
  assert.deepEqual(panel.sshSettings(' u@vm ', '', ' '), { target: 'u@vm' })
  assert.deepEqual(panel.sshSettings('vm', '22', '/usr/bin/svn'), { target: 'vm', port: 22, svn: '/usr/bin/svn' })
  assert.match(panel.sshSettings('', '', '') as string, /Enter an SSH target/)
  assert.match(panel.sshSettings('vm', '70000', '') as string, /port/)
})
