// One entry per dependency file Version Lens reads: how to list its dependencies, rewrite them,
// find what is installed, and ask its registry for versions.
import { access, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Update } from './protocol'

export type Info = { latest: string | null; versions: string[]; peers: Record<string, Record<string, string>> }
/** A dependency as the manifest writes it; `at` is where its version starts on line `line`. */
export type Entry = { section: string; name: string; current: string; line?: number; at?: number }

export type Ecosystem = {
  manifest: string
  /** Shown as "Checking pub.dev…" and linked from changelogs. */
  registry: string
  /** OSV.dev's name for the ecosystem. */
  osv: string
  /** A Git-ignored folder for changelog files. */
  cacheDir: string
  /** The install command to suggest, null when it depends on the tool (npm, pnpm, yarn…). */
  install: (text: string) => string | null
  outdated: (text: string) => string
  page: (name: string) => string
  read: (text: string) => Entry[]
  write: (text: string, updates: Update[]) => string
  installed: (dir: string, names: string[]) => Promise<Map<string, string>>
  lookup: (name: string, signal: AbortSignal) => Promise<Info | null>
  /** The repository URL and, in a monorepo, the package's folder: for changelogs. */
  repo: (name: string, signal: AbortSignal) => Promise<{ url: string | null; directory: string | null }>
}

/** Exact, ^ or ~ ranges: the only ones Version Lens rewrites. */
export const UPDATABLE = /^[\^~]?\d+(\.\d+){0,2}$/

/** `^1.2.3` + `2.0.0` → `^2.0.0`. */
export function rewrite(spec: string, version: string): string {
  return (/^[\^~]?/.exec(spec)?.[0] ?? '') + version
}

const plain = (v: string) => /^\d+(\.\d+){0,2}$/.test(v)
const json = async <T>(url: string, signal: AbortSignal, headers: Record<string, string> = {}): Promise<T | null> => {
  const res = await fetch(url, { headers, signal })
  return res.ok ? ((await res.json()) as T) : null
}
/** `https://github.com/flutter/packages/tree/main/packages/go_router` → `packages/go_router`. */
const treeDir = (url: string | null | undefined) => (url && /\/tree\/[^/]+\/(.+?)\/?$/.exec(url)?.[1]) || null
const readText = (file: string) => readFile(file, 'utf8').catch(() => '')

/** Rewrites only the version text of each updated line, so comments and layout stay as written. */
function writeLines(read: (text: string) => Entry[]) {
  return (text: string, updates: Update[]) => {
    const lines = text.split('\n')
    const entries = read(text)
    for (const u of updates) {
      const e = entries.find((x) => x.section === u.section && x.name === u.name)
      if (!e || e.line === undefined || !UPDATABLE.test(e.current) || !plain(u.version)) continue
      const l = lines[e.line]
      lines[e.line] = l.slice(0, e.at) + l.slice(e.at).replace(e.current, rewrite(e.current, u.version))
    }
    return lines.join('\n')
  }
}

/** package.json and composer.json: JSON objects of name → range, rewritten keeping the indent. */
function jsonManifest(sections: string[], keep: (name: string) => boolean = () => true) {
  return {
    read: (text: string): Entry[] => {
      const pkg = JSON.parse(text) as Record<string, Record<string, unknown>>
      return sections.flatMap((section) =>
        Object.entries(pkg[section] ?? {}).flatMap(([name, current]) => (typeof current === 'string' && keep(name) ? [{ section, name, current }] : []))
      )
    },
    write: (text: string, updates: Update[]) => {
      const pkg = JSON.parse(text) as Record<string, Record<string, string>>
      for (const u of updates) {
        const spec = pkg[u.section]?.[u.name]
        if (typeof spec === 'string' && UPDATABLE.test(spec) && plain(u.version)) pkg[u.section][u.name] = rewrite(spec, u.version)
      }
      const indent = /^[ \t]+(?=")/m.exec(text)?.[0] ?? 2
      return JSON.stringify(pkg, null, indent) + (text.endsWith('\n') ? '\n' : '')
    }
  }
}

// ponytail: only `name: version` lines; hosted, git, path and sdk maps are skipped.
export function readPubspec(text: string): Entry[] {
  const out: Entry[] = []
  let section: string | null = null
  let indent = 0
  text.split('\n').forEach((l, line) => {
    const top = /^([\w-]+):/.exec(l)
    if (top) {
      section = top[1] === 'dependencies' || top[1] === 'dev_dependencies' ? top[1] : null
      indent = 0
      return
    }
    const m = section ? /^(\s+)([\w-]+):\s*(.*?)\s*(?:#.*)?$/.exec(l) : null
    if (!m) return
    indent ||= m[1].length
    if (m[1].length !== indent || !m[3]) return
    out.push({ section: section!, name: m[2], current: m[3].replace(/^(['"])(.*)\1$/, '$2'), line, at: l.indexOf(':') + 1 })
  })
  return out
}

const CARGO_SECTIONS = ['dependencies', 'dev-dependencies', 'build-dependencies']

// ponytail: `name = "1.0"` and inline `{ version = … }` only; `[dependencies.x]` tables, target-specific
// sections and renamed, path, git or workspace dependencies are skipped.
export function readCargo(text: string): Entry[] {
  const out: Entry[] = []
  let section: string | null = null
  text.split('\n').forEach((l, line) => {
    const h = /^\s*\[([^\]]+)\]/.exec(l)
    if (h) {
      section = CARGO_SECTIONS.includes(h[1].trim()) ? h[1].trim() : null
      return
    }
    const m = section ? /^\s*([\w-]+)\s*=\s*(?:"([^"]*)"|\{.*?\bversion\s*=\s*"([^"]*)")/.exec(l) : null
    if (!m || /\b(package|path|git|workspace)\s*=/.test(l)) return
    out.push({ section: section!, name: m[1], current: m[2] ?? m[3], line, at: m[2] !== undefined ? l.indexOf('=') + 1 : l.search(/\bversion\s*=/) })
  })
  return out
}

const npmJson = jsonManifest(['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'])
const REGISTRY = 'https://registry.npmjs.org/'
const npmName = (name: string) => REGISTRY + name.replace('/', '%2f')

export const npm: Ecosystem = {
  manifest: 'package.json',
  registry: 'npm',
  osv: 'npm',
  cacheDir: 'node_modules/.cache/versionlens',
  install: () => null,
  outdated: () => 'npm outdated',
  page: (name) => `https://www.npmjs.com/package/${name}`,
  ...npmJson,
  installed: async (dir, names) => {
    const found = await Promise.all(
      names.map(async (n) => [n, (JSON.parse((await readText(join(dir, 'node_modules', n, 'package.json'))) || '{}') as { version?: string }).version] as const)
    )
    return new Map(found.filter((f): f is [string, string] => !!f[1]))
  },
  // ponytail: always the public npm registry, ignoring .npmrc scopes and auth; read .npmrc when private packages matter.
  lookup: async (name, signal) => {
    const body = await json<{ 'dist-tags'?: { latest?: string }; versions?: Record<string, { peerDependencies?: Record<string, string> }> }>(npmName(name), signal, {
      accept: 'application/vnd.npm.install-v1+json'
    })
    if (!body) return null
    const versions = body.versions ?? {}
    const peers = Object.fromEntries(Object.entries(versions).map(([v, m]) => [v, m.peerDependencies ?? {}]))
    return { latest: body['dist-tags']?.latest ?? null, versions: Object.keys(versions), peers }
  },
  repo: async (name, signal) => {
    const r = (await json<{ repository?: string | { url?: string; directory?: string } }>(`${npmName(name)}/latest`, signal))?.repository
    return { url: typeof r === 'string' ? r : r?.url ?? null, directory: typeof r === 'object' ? r?.directory ?? null : null }
  }
}

type PubPackage = { latest?: { version: string; pubspec?: { repository?: string; homepage?: string } }; versions?: { version: string; retracted?: boolean }[] }
const pubPackage = (name: string, signal: AbortSignal) => json<PubPackage>(`https://pub.dev/api/packages/${name}`, signal, { accept: 'application/vnd.pub.v2+json' })
const usesFlutter = (text: string) => /^\s+sdk:\s*flutter\b/m.test(text)

export const pub: Ecosystem = {
  manifest: 'pubspec.yaml',
  registry: 'pub.dev',
  osv: 'Pub',
  cacheDir: '.dart_tool/versionlens',
  install: (text) => (usesFlutter(text) ? 'flutter pub get' : 'dart pub get'),
  outdated: (text) => (usesFlutter(text) ? 'flutter pub outdated' : 'dart pub outdated'),
  page: (name) => `https://pub.dev/packages/${name}`,
  read: readPubspec,
  write: writeLines(readPubspec),
  installed: async (dir) => {
    const lock = await readText(join(dir, 'pubspec.lock'))
    return new Map([...lock.matchAll(/^ {2}([\w-]+):\n(?: {4}.*\n)*? {4}version: "([^"]+)"/gm)].map((m) => [m[1], m[2]]))
  },
  lookup: async (name, signal) => {
    const b = await pubPackage(name, signal)
    return b && { latest: b.latest?.version ?? null, versions: (b.versions ?? []).filter((v) => !v.retracted).map((v) => v.version), peers: {} }
  },
  repo: async (name, signal) => {
    const spec = (await pubPackage(name, signal))?.latest?.pubspec
    const url = spec?.repository ?? spec?.homepage ?? null
    return { url, directory: treeDir(url) }
  }
}

// crates.io refuses requests without a User-Agent.
const CRATES = { 'user-agent': 'versionlens-orca-plugin (https://github.com/Sotoru/orca-versionlens)' }
type Crate = { crate?: { max_stable_version?: string; repository?: string }; versions?: { num: string; yanked: boolean }[] }

export const cargo: Ecosystem = {
  manifest: 'Cargo.toml',
  registry: 'crates.io',
  osv: 'crates.io',
  cacheDir: 'target/versionlens',
  install: () => 'cargo update',
  outdated: () => 'cargo outdated',
  page: (name) => `https://crates.io/crates/${name}`,
  read: readCargo,
  write: writeLines(readCargo),
  installed: async (dir) => {
    const lock = await readText(join(dir, 'Cargo.lock'))
    // ponytail: a crate locked at two versions reads as the first one.
    return new Map([...lock.matchAll(/^name = "([^"]+)"\nversion = "([^"]+)"/gm)].reverse().map((m) => [m[1], m[2]]))
  },
  lookup: async (name, signal) => {
    const b = await json<Crate>(`https://crates.io/api/v1/crates/${name}`, signal, CRATES)
    return b && { latest: b.crate?.max_stable_version ?? null, versions: (b.versions ?? []).filter((v) => !v.yanked).map((v) => v.num), peers: {} }
  },
  repo: async (name, signal) => {
    const url = (await json<Crate>(`https://crates.io/api/v1/crates/${name}`, signal, CRATES))?.crate?.repository ?? null
    return { url, directory: treeDir(url) }
  }
}

type Packagist = { packages?: Record<string, { version: string; source?: { url?: string } }[]> }
const packagist = (name: string, signal: AbortSignal) => json<Packagist>(`https://repo.packagist.org/p2/${name}.json`, signal)

export const composer: Ecosystem = {
  manifest: 'composer.json',
  registry: 'Packagist',
  osv: 'Packagist',
  cacheDir: 'vendor/versionlens',
  install: () => 'composer update',
  outdated: () => 'composer outdated --direct',
  page: (name) => `https://packagist.org/packages/${name}`,
  // `php`, `ext-json` and the like are the platform, not packages.
  ...jsonManifest(['require', 'require-dev'], (name) => name.includes('/')),
  installed: async (dir) => {
    const lock = JSON.parse((await readText(join(dir, 'composer.lock'))) || '{}') as Record<string, { name: string; version: string }[]>
    return new Map([...(lock.packages ?? []), ...(lock['packages-dev'] ?? [])].map((p) => [p.name, p.version.replace(/^v/, '')]))
  },
  lookup: async (name, signal) => {
    const list = (await packagist(name, signal))?.packages?.[name]
    return list ? { latest: null, versions: list.map((v) => v.version.replace(/^v/, '')), peers: {} } : null
  },
  repo: async (name, signal) => {
    // Packagist sends only what changes between versions: the newest one carries the source.
    const url = (await packagist(name, signal))?.packages?.[name]?.[0]?.source?.url ?? null
    return { url, directory: null }
  }
}

export const ECOSYSTEMS = [npm, pub, cargo, composer]

// ponytail: the first manifest found at the workspace root wins; a repo with two (Tauri, a Flutter
// app with JS tooling) shows only the first. Add a picker when that matters.
export async function detect(dir: string): Promise<Ecosystem | null> {
  for (const eco of ECOSYSTEMS) {
    if (await access(join(dir, eco.manifest)).then(() => true, () => false)) return eco
  }
  return null
}

const SKIP = /^(node_modules|vendor|target|build|dist|out|coverage)$|^\./

// ponytail: the shallowest folder with a manifest wins, the root first, then subfolders by name up to
// `depth` levels; a monorepo with several apps shows only the first. Add a picker when that matters.
/** The folder of the workspace's dependency file: the root, else the shallowest subfolder that has one. */
export async function locate(root: string, depth = 3): Promise<{ dir: string; eco: Ecosystem } | null> {
  let level = [root]
  for (let d = 0; d <= depth && level.length; d++) {
    for (const dir of level) {
      const eco = await detect(dir)
      if (eco) return { dir, eco }
    }
    const next: string[] = []
    for (const dir of level) {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
      for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) if (e.isDirectory() && !SKIP.test(e.name)) next.push(join(dir, e.name))
    }
    level = next
  }
  return null
}
