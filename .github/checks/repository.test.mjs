// Intentionally uses only Node and Git. No package installation or lifecycle scripts.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path/posix'
import test from 'node:test'

const read = (path) => readFileSync(path, 'utf8')
const tracked = new Set(
  execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean),
)
const pkg = JSON.parse(read('package.json'))
const lock = JSON.parse(read('package-lock.json'))
const unwanted =
  /^(?:turns|wallet|conversations)\/|(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.dhakira|\.claude|\.codex|\.openclaw|node_modules|dist|recordings|corpus|coverage|private|\.dhakira-settings-.*|.*\.dhakira-backup-.*)(?:\/|$)|\.(?:jsonl|ndjson|har|db|log|pem|pfx|key|sqlite\w*|gguf|tgz|zip|tar(?:\.gz)?)$/i

test('reject recordings, credentials, generated bundles and linked files', () => {
  for (const path of [
    '.env.local',
    'a/.npmrc',
    'turns/entry.md',
    'x/raw.jsonl',
    'export.tgz',
    'store.sqlite3',
  ]) {
    assert.match(path, unwanted)
  }
  for (const path of tracked) {
    assert.doesNotMatch(path, unwanted)
    assert.ok(lstatSync(path).isFile(), 'only regular files may be published')
    assert.ok(!read(path).includes('<<<<<<< HEAD\n'), 'unresolved merge conflict')
  }
})

test('keep the installer, lockfile and documentation on one version', () => {
  const root = lock.packages['']
  for (const key of [
    'name',
    'version',
    'dependencies',
    'devDependencies',
    'engines',
    'bin',
    'license',
  ]) {
    assert.deepEqual(root[key], pkg[key], `lockfile drift: ${key}`)
  }
  assert.equal(lock.version, pkg.version)
  assert.equal(pkg.name, 'dhakira')
  assert.equal(pkg.bin.dhakira, 'dist/cli.js')
  const readme = read('README.md')
  assert.equal(
    readme.split('\n').find((line) => line && !line.startsWith('#') && !line.startsWith('[!')),
    pkg.description,
  )
  const fromSource = `git clone --depth 1 https://github.com/Abdull-g/${pkg.name}.git\ncd ${pkg.name}\nnpm ci\nnpm run build\nnpm link --ignore-scripts\ndhakira --version`
  const registry = `npm install -g ${pkg.name}@${pkg.version}\ndhakira --version`
  const install = pkg.private ? fromSource : registry
  assert.ok(readme.includes(install))
  assert.ok(!readme.includes(pkg.private ? 'npm install -g dhakira' : 'npm link --ignore-scripts'))
  const beforeInstall = readme.split(install)[0]
  for (const warning of [
    'command -v dhakira',
    'npm list -g dhakira --depth=0',
    '~/.dhakira/',
    'guides/handoff.md#upgrading',
  ]) {
    assert.ok(beforeInstall.includes(warning), `missing setup check: ${warning}`)
  }
  const guide = read('guides/handoff.md')
  assert.ok(guide.includes(pkg.private ? 'npm unlink -g dhakira' : 'npm uninstall -g dhakira'))
  if (!pkg.private) assert.ok(!guide.includes('npm link'))
  assert.ok(read('CHANGELOG.md').includes(`## ${pkg.version} ·`))
  assert.ok(pkg.files.includes('dist/'))
  for (const file of pkg.files) {
    if (file === 'dist/') continue
    assert.ok(
      [
        'LICENSE',
        'README.md',
        'SECURITY.md',
        'CHANGELOG.md',
        'CONTRIBUTING.md',
        'guides/handoff.md',
      ].includes(file),
    )
    assert.ok(tracked.has(file), `missing package document: ${file}`)
  }
})

test('check relative links, in-page navigation and public issue forms', () => {
  for (const path of tracked) {
    if (!path.endsWith('.md')) continue
    const text = read(path)
    for (const [, href] of text.matchAll(/\]\(([^)]+)\)/g)) {
      if (/^https?:\/\//.test(href)) {
        if (href.includes('/issues/new?template=')) {
          assert.ok(
            tracked.has(`.github/ISSUE_TEMPLATE/${new URL(href).searchParams.get('template')}`),
          )
        }
        continue
      }
      const [file, anchor] = href.split('#')
      const target = file ? join(dirname(path), file) : path
      assert.ok(tracked.has(target), `${path}: missing ${target}`)
      if (!anchor) continue
      const headings = Array.from(read(target).matchAll(/^#+ (.+)$/gm), ([, heading]) =>
        heading
          .toLowerCase()
          .replace(/[^\p{L}\p{N}_ -]/gu, '')
          .replaceAll(' ', '-'),
      )
      assert.ok(headings.includes(anchor), `${path}: missing #${anchor}`)
    }
  }
})
