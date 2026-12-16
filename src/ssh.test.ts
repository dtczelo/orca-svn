import { execFileSync, spawn } from 'node:child_process'
import { assert, test } from 'orca/testing'
import * as ssh from './ssh'

function hasSh(): boolean {
  try {
    execFileSync('sh', ['-c', 'true'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

const TRICKY = [
  'plain',
  'with space',
  "it's",
  'say "hi"',
  '$(touch pwned)',
  '`touch pwned`',
  'a; rm -rf x',
  'a | b & c',
  'line\nbreak',
  'tab\there',
  'ünïcødé 名前',
  '-starts-with-dash',
  "'",
  "''",
  '\\back\\slash',
  '$HOME ${PATH} $1 $@',
  '*?[a]',
  '!event'
]

test('shq: sh reads every quoted value back verbatim and runs nothing', { skip: !hasSh() }, () => {
  const line = `printf '%s\\0' ${TRICKY.map(ssh.shq).join(' ')}`
  const out = execFileSync('sh', ['-c', line], { encoding: 'utf8' })
  assert.deepEqual(out.split('\0').slice(0, -1), TRICKY)
})

test('script: English svn messages, file-name encoding kept, nothing after the block runs', { skip: !hasSh() }, async () => {
  const body = ['echo "msg=$LC_MESSAGES all=${LC_ALL-unset} ctype=${LC_CTYPE-unset}"', 'cat', 'echo done'].join('\n')
  const r = await new Promise<{ stdout: string; code: number }>((done, fail) => {
    const child = spawn('sh', ['-s'], { env: { ...process.env, LC_ALL: 'fr_FR.UTF-8', LC_CTYPE: '' } })
    ssh.collect(child, ssh.script(body) + 'echo TRAILING\n', 10_000, undefined, done, fail, 'sh')
  })
  assert.equal(r.code, 0)
  // LC_ALL moves to LC_CTYPE; `cat` reads /dev/null, not the script, and after the block sh reads
  // no further: nothing appended after it runs.
  assert.deepEqual(r.stdout.split('\n').filter(Boolean), ['msg=C all=unset ctype=fr_FR.UTF-8', 'done'])
})

test('svnLine: the temp-file mark becomes "$f" inside an argument, everything else is quoted', () => {
  const line = ssh.svnLine('/opt/svn bin/svn', ['commit', '-F', '@M@', '--x=@M@.txt', "it's"], 5_500, '@M@')
  assert.match(line, /timeout -s TERM 6 '\/opt\/svn bin\/svn' 'commit' '-F' ''"\$f"'' '--x='"\$f"'\.txt' 'it'\\''s'/)
})

test('checkConfig: refuses targets ssh could read as options', () => {
  assert.equal(ssh.checkConfig({ target: 'ubuntu@vm.example' }), null)
  assert.equal(ssh.checkConfig({ target: 'vm', port: 2222, svn: '/usr/bin/svn' }), null)
  assert.match(ssh.checkConfig({ target: '-oProxyCommand=calc' }) ?? '', /cannot start with "-"/)
  assert.match(ssh.checkConfig({ target: 'a b' }) ?? '', /spaces/)
  assert.match(ssh.checkConfig({ target: 'a\nb' }) ?? '', /spaces or control/)
  assert.match(ssh.checkConfig({ target: '' }) ?? '', /Enter an SSH target/)
  assert.match(ssh.checkConfig({ target: 'vm', port: 0 }) ?? '', /port/)
  assert.match(ssh.checkConfig({ target: 'vm', port: 1.5 }) ?? '', /port/)
  assert.match(ssh.checkConfig({ target: 'vm', svn: 'svn' }) ?? '', /absolute/)
  assert.match(ssh.checkConfig({ target: 'vm', svn: '/x\n' }) ?? '', /Bad path/)
  assert.match(ssh.checkConfig({ target: 'vm', svn: '/opt/wc/' }) ?? '', /not a folder/)
  assert.match(ssh.checkConfig(null) ?? '', /Enter an SSH target/)
  assert.deepEqual(ssh.normalizeConfig({ target: ' vm ', port: 22, svn: '', extra: 1 }), { target: 'vm', port: 22 })
})

test('sshArgs: batch mode, no forwarding, "--" before the target, a constant remote command', () => {
  const args = ssh.sshArgs({ target: 'u@vm', port: 2222 })
  assert.ok(args.includes('BatchMode=yes'))
  assert.ok(args.includes('ForwardAgent=no'))
  assert.ok(!args.some((a) => /StrictHostKeyChecking/i.test(a)))
  // No ssh escape character: a "~." line in a commit message stays text.
  assert.equal(args[args.indexOf('-e') + 1], 'none')
  assert.throws(() => ssh.shq('a\0b'), /NUL/)
  assert.deepEqual(args.slice(-5), ['-p', '2222', '--', 'u@vm', '/bin/sh -s'])
})

test('sshEnv: gives Win32-OpenSSH back PROGRAMDATA; sshBinary is the Windows OpenSSH client', () => {
  const env = ssh.sshEnv({ SystemDrive: 'D:', PATH: 'x' }, 'win32')
  assert.equal(env.PROGRAMDATA, 'D:\\ProgramData')
  assert.equal(ssh.sshEnv({ PROGRAMDATA: 'E:\\PD' }, 'win32').PROGRAMDATA, 'E:\\PD')
  assert.equal(ssh.sshBinary({ SystemRoot: 'C:\\WINDOWS' }, 'win32'), 'C:\\WINDOWS\\System32\\OpenSSH\\ssh.exe')
  assert.equal(ssh.sshBinary({}, 'linux'), 'ssh')
})

test('mapSshError: exit 255 becomes an actionable kind; other codes are not ssh errors', () => {
  const kind = (stderr: string) => ssh.mapSshError(stderr, 255, 'u@vm')?.kind
  assert.equal(kind('u@vm: Permission denied (publickey).'), 'ssh-auth')
  assert.equal(kind('Host key verification failed.'), 'ssh-hostkey')
  assert.equal(kind('@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@'), 'ssh-hostkey')
  assert.equal(kind('ssh: Could not resolve hostname vm: No such host is known.'), 'ssh-unreachable')
  assert.equal(kind('ssh: connect to host vm port 22: Connection timed out'), 'ssh-unreachable')
  assert.equal(kind('ssh: connect to host vm port 22: Connection refused'), 'ssh-unreachable')
  assert.equal(kind(''), 'ssh-config')
  assert.match(ssh.mapSshError('', 255, 'u@vm')?.message ?? '', /without a message/)
  assert.equal(kind('Bad configuration option: foo'), 'ssh-config')
  assert.equal(ssh.mapSshError('Permission denied', 1, 'u@vm'), null)
})

test('stripLocaleWarnings: drops the locale noise of a VM without the user locale, keeps real errors', () => {
  const noisy = [
    "svn: warning: cannot set LC_CTYPE locale",
    "svn: warning: environment variable LANG is fr_FR.UTF-8",
    "svn: warning: please check that your locale name is correct",
    "svn: E155007: '/x' is not a working copy",
    ''
  ].join('\n')
  assert.equal(ssh.stripLocaleWarnings(noisy), "svn: E155007: '/x' is not a working copy\n")
})

test('sshConfigHosts: concrete aliases only', () => {
  const text = 'Host *\n  User x\nHost vm1 vm2\n  HostName 10.0.0.1\nhost web-*.example !bad\nHost -oProxyCommand=x\n  Host  last\n'
  assert.deepEqual(ssh.sshConfigHosts(text), ['vm1', 'vm2', 'last'])
})
