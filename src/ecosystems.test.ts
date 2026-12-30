import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { cargo, composer, detect, locate, pub, readCargo, readPubspec } from './ecosystems'
import { check } from './worker'

const PUBSPEC = `name: app
environment:
  sdk: ^3.5.0
dependencies:
  flutter:
    sdk: flutter
  http: ^1.2.0 # networking
  go_router: '14.2.0'
  local:
    path: ../local
dev_dependencies:
  flutter_lints: ^4.0.0
flutter:
  uses-material-design: true
`

test('reads pubspec.yaml version lines and skips sdk, path and git maps', () => {
  assert.deepEqual(readPubspec(PUBSPEC).map((e) => [e.section, e.name, e.current]), [
    ['dependencies', 'http', '^1.2.0'],
    ['dependencies', 'go_router', '14.2.0'],
    ['dev_dependencies', 'flutter_lints', '^4.0.0']
  ])
})

test('rewrites pubspec.yaml in place, keeping quotes and comments', () => {
  const out = pub.write(PUBSPEC, [
    { section: 'dependencies', name: 'http', version: '1.7.0' },
    { section: 'dependencies', name: 'go_router', version: '18.2.1' }
  ])
  assert.equal(out, PUBSPEC.replace('http: ^1.2.0', 'http: ^1.7.0').replace("'14.2.0'", "'18.2.1'"))
  assert.equal(pub.install(PUBSPEC), 'flutter pub get')
  assert.equal(pub.install('name: x\n'), 'dart pub get')
})

const CARGO = `[package]
name = "app"
version = "0.1.0"

[dependencies]
serde = { version = "1.0", features = ["derive"] }
tokio = "1.38"
local = { path = "../local" }
renamed = { package = "x", version = "1" }

[dev-dependencies]
insta = "~1.39.0"
`

test('reads and rewrites Cargo.toml without touching [package]', () => {
  assert.deepEqual(readCargo(CARGO).map((e) => [e.section, e.name, e.current]), [
    ['dependencies', 'serde', '1.0'],
    ['dependencies', 'tokio', '1.38'],
    ['dev-dependencies', 'insta', '~1.39.0']
  ])
  const out = cargo.write(CARGO, [
    { section: 'dependencies', name: 'serde', version: '1.0.230' },
    { section: 'dev-dependencies', name: 'insta', version: '1.41.0' }
  ])
  assert.equal(out, CARGO.replace('version = "1.0"', 'version = "1.0.230"').replace('"~1.39.0"', '"~1.41.0"'))
})

test('composer.json skips php and extensions', () => {
  const text = JSON.stringify({ require: { php: '^8.2', 'ext-json': '*', 'guzzlehttp/guzzle': '^7.8' } }, null, 4)
  assert.deepEqual(composer.read(text).map((e) => e.name), ['guzzlehttp/guzzle'])
  assert.match(composer.write(text, [{ section: 'require', name: 'guzzlehttp/guzzle', version: '7.9.0' }]), /"guzzlehttp\/guzzle": "\^7\.9\.0"/)
})

test('checks a Flutter project against its pubspec.lock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vl-pub-'))
  await writeFile(join(dir, 'pubspec.yaml'), PUBSPEC)
  await writeFile(join(dir, 'pubspec.lock'), 'packages:\n  http:\n    dependency: "direct main"\n    description:\n      name: http\n    source: hosted\n    version: "1.2.2"\n')
  assert.equal((await detect(dir))?.manifest, 'pubspec.yaml')
  const r = await check(dir, new AbortController().signal, async (n) => (n === 'http' ? { latest: '1.7.0', versions: ['1.2.2', '1.7.0'], peers: {} } : null), async () => ({ ok: false, json: async () => ({}) }))
  assert.equal(r.manifest, 'pubspec.yaml')
  assert.equal(r.install, 'flutter pub get')
  const http = r.deps.find((d) => d.name === 'http')!
  assert.deepEqual([http.installed, http.status, http.suggestions.minor], ['1.2.2', 'minor', '1.7.0'])
  assert.equal(await readFile(join(dir, 'pubspec.yaml'), 'utf8'), PUBSPEC)
})

test('finds the dependency file in the shallowest subfolder, skipping node_modules and dot folders', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vl-sub-'))
  for (const d of ['node_modules/x', '.cache', 'apps/web', 'a/b/c/d']) await mkdir(join(root, d), { recursive: true })
  await writeFile(join(root, 'node_modules/x/package.json'), '{}')
  await writeFile(join(root, '.cache/package.json'), '{}')
  await writeFile(join(root, 'a/b/c/d/Cargo.toml'), '')
  assert.equal(await locate(root), null, 'skips node_modules and dot folders, stops three levels down')
  await writeFile(join(root, 'apps/web/package.json'), '{}')
  const found = await locate(root)
  assert.deepEqual([found?.dir, found?.eco.manifest], [join(root, 'apps/web'), 'package.json'])
  await writeFile(join(root, 'package.json'), '{}')
  assert.equal((await locate(root))?.dir, root, 'the root wins')
})
