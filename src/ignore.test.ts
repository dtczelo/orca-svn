import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import * as svn from './svn'
import { matches } from './panel'
import { hasSvn, tempRepo } from './testRepo'

test('search matches path substrings, case-insensitively', () => {
  const f = { path: 'src/Foo/Bar.ts', status: 'modified' as const }
  assert.equal(matches(f, ''), true)
  assert.equal(matches(f, '  foo/b '), true)
  assert.equal(matches(f, 'baz'), false)
})

test('real repo: ignore to .gitignore and svn:ignore', { skip: !hasSvn() }, async () => {
  const { wc } = tempRepo()
  writeFileSync(join(wc, 'junk.log'), 'x')
  const host = svn.localHost()
  assert.deepEqual(await svn.ignoreGit(host, wc, ['junk.log']), ['/junk.log'])
  assert.deepEqual(await svn.ignoreGit(host, wc, ['junk.log']), [])
  assert.equal(readFileSync(join(wc, '.gitignore'), 'utf8'), '/junk.log\n')

  writeFileSync(join(wc, 'tmp.out'), 'x')
  assert.deepEqual(await svn.ignoreSvn(host, wc, ['tmp.out']), ['tmp.out'])
  assert.deepEqual(await svn.ignoreSvn(host, wc, ['tmp.out']), [])
  const files = await svn.status(host, wc, undefined, async () => new Set())
  assert.equal(files.some((f) => f.path === 'tmp.out'), false)
  await assert.rejects(svn.ignoreGit(host, wc, ['../escape']))
})
