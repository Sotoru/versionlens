import { watch, type FSWatcher } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { updatePrompt, PROMPT_MAX } from './agent'
import { detect, locate, npm, UPDATABLE, type Ecosystem, type Info } from './ecosystems'
import { addVulnerabilities } from './osv'
import type { Bump, Changelog, Dep, Release, Report, Status, Update } from './protocol'

export { rewrite, type Info } from './ecosystems'
export type Lookup = (name: string, signal: AbortSignal, eco: Ecosystem) => Promise<Info | null>

/** First x.y.z in a range such as `^1.2.3` or `>=1.2`; null for tags, git, file: and the like. */
export function baseVersion(spec: string): number[] | null {
  const m = /^[\^~>=<v\s]*(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(spec)
  return m ? [m[1], m[2], m[3]].map((n) => Number(n ?? 0)) : null
}

const cmp = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]

/** Newest stable version for each bump kind that is newer than the range base, like versionlens. */
export function suggest(spec: string, info: Info | null): Pick<Dep, 'suggestions' | 'status'> {
  const from = baseVersion(spec)
  if (!from || !info) return { suggestions: {}, status: 'unknown' }
  const best: Partial<Record<Bump, [number[], string]>> = {}
  const latest = info.latest && !info.latest.includes('-') ? baseVersion(info.latest) : null
  for (const v of info.versions) {
    if (v.includes('-')) continue
    const to = baseVersion(v)
    if (!to || cmp(to, from) <= 0 || (latest && cmp(to, latest) > 0)) continue
    const kind: Bump = to[0] > from[0] ? 'major' : to[1] > from[1] ? 'minor' : 'patch'
    if (!best[kind] || cmp(to, best[kind]![0]) > 0) best[kind] = [to, v]
  }
  const suggestions: Partial<Record<Bump, string>> = {}
  for (const k of ['patch', 'minor', 'major'] as const) if (best[k]) suggestions[k] = best[k]![1]
  const status: Status = suggestions.major ? 'major' : suggestions.minor ? 'minor' : suggestions.patch ? 'patch' : 'latest'
  return { suggestions, status }
}

/** `git+https://github.com/o/r.git` (or `github:o/r`, `o/r`) → `o/r`; null when not on GitHub. */
export function githubRepo(repository: unknown): string | null {
  const url = typeof repository === 'string' ? repository : (repository as { url?: string } | null)?.url
  if (!url) return null
  const m = /github\.com[/:]([^/]+)\/([^/#]+?)(?:\.git)?(?:[/#].*)?$/.exec(url) ?? /^(?:github:)?([\w.-]+)\/([\w.-]+)$/.exec(url)
  return m ? `${m[1]}/${m[2]}` : null
}

type GhRelease = { tag_name: string; html_url: string; body: string | null; published_at: string | null; draft: boolean; prerelease: boolean }

/** Releases with from < version <= to; in a monorepo only the tags naming this package (`a@1.0.0`, `a-v1.0.0`). */
export function pickReleases(name: string, from: string, to: string, all: GhRelease[]): Release[] {
  const lo = baseVersion(from)
  const hi = baseVersion(to)
  if (!lo || !hi) return []
  const own = all.filter((r) => r.tag_name.startsWith(`${name}@`) || r.tag_name.startsWith(`${name}-v`))
  return (own.length ? own : all)
    .filter((r) => !r.draft && !r.prerelease)
    .flatMap((r) => {
      const version = /(\d+\.\d+\.\d+)$/.exec(r.tag_name)?.[1]
      const v = version ? baseVersion(version) : null
      if (!v || cmp(v, lo) <= 0 || cmp(v, hi) > 0) return []
      return [{ version: version!, url: r.html_url, body: (r.body ?? '').trim(), publishedAt: r.published_at ? Date.parse(r.published_at) : null, v }]
    })
    .sort((a, b) => cmp(b.v, a.v))
    .map(({ v: _v, ...r }) => r)
}

const MAX_RELEASES = 50

/** The CHANGELOG.md sections whose heading names a version in (from, to], newest first as written. */
export function sectionsInRange(md: string, from: string, to: string): string {
  const lo = baseVersion(from)
  const hi = baseVersion(to)
  if (!lo || !hi) return ''
  const out: string[] = []
  let keep = false
  let level = 0
  for (const line of md.split('\n')) {
    const h = /^(#{1,4})\s.*?v?(\d+\.\d+\.\d+)(?![\d-])/.exec(line)
    if (h && (!level || h[1].length <= level)) {
      const v = baseVersion(h[2])!
      level = h[1].length
      keep = cmp(v, lo) > 0 && cmp(v, hi) <= 0
    }
    if (keep) out.push(line)
  }
  return out.join('\n').trim()
}

/**
 * Some projects paste their whole CHANGELOG.md into every release: keep in each release only the
 * versions after the next older release (or `from`), so nothing repeats. Bodies without version
 * headings stay as they are.
 */
export function ownSections(releases: Release[], from: string): Release[] {
  return releases.map((r, i) => {
    const own = sectionsInRange(r.body, releases[i + 1]?.version ?? from, r.version)
    // The heading our document adds already names the version: drop the body's own.
    return own ? { ...r, body: own.replace(/^#{1,4}\s.*\n+/, '') } : r
  })
}

// shortcut: unauthenticated GitHub API (60 requests/hour) and only the newest 100 releases; add a token setting if that runs out.
export async function changelog(name: string, from: string, to: string, signal: AbortSignal, eco: Ecosystem = npm): Promise<Changelog> {
  const { url, directory: dir } = await eco.repo(name, signal).catch(() => ({ url: null, directory: null }))
  const repo = githubRepo(url)
  if (!repo) return { repo: null, releases: [], note: 'This package does not link a GitHub repository.' }
  const page = `https://github.com/${repo}`
  const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=100`, {
    headers: { accept: 'application/vnd.github+json' },
    signal
  })
  const releases = res.ok ? ownSections(pickReleases(name, from, to, (await res.json()) as GhRelease[]).slice(0, MAX_RELEASES), from) : []
  if (releases.some((r) => r.body)) return { repo: page, releases }

  // No release notes: many packages keep them only in CHANGELOG.md (in a monorepo, beside the package).
  const raw = await fetch(`https://raw.githubusercontent.com/${repo}/HEAD/${dir ? `${dir}/` : ''}CHANGELOG.md`, { signal })
  const sections = raw.ok ? sectionsInRange(await raw.text(), from, to) : ''
  if (sections) return { repo: page, releases: [], changelog: sections }
  const limited = res.status === 403 || res.status === 429
  return {
    repo: page,
    releases,
    note: limited ? 'GitHub rate limit reached; try again later.' : 'No release notes or CHANGELOG.md entries for these versions.'
  }
}

/** The changelog as one Markdown document to read in an editor tab. */
export function toMarkdown(name: string, from: string, to: string, log: Changelog, eco: Ecosystem = npm): string {
  const links = [`[${eco.registry}](${eco.page(name)})`, log.repo ? `[repository](${log.repo})` : null].filter(Boolean)
  const parts = [`# ${name}: ${from} → ${to}`, links.join(' · ')]
  for (const r of log.releases) {
    const date = r.publishedAt ? ` · ${new Date(r.publishedAt).toISOString().slice(0, 10)}` : ''
    parts.push(`---\n\n## [${r.version}](${r.url})${date}\n\n${r.body || '_No release notes._'}`)
  }
  if (log.changelog) parts.push(`---\n\n_From CHANGELOG.md_\n\n${log.changelog}`)
  if (log.note) parts.push(`> ${log.note}`)
  return parts.join('\n\n') + '\n'
}

/** Workspace-relative path for a changelog, in a folder Git and most tools ignore (node_modules/.cache, .dart_tool…). */
export function changelogPath(name: string, from: string, to: string, eco: Ecosystem = npm): string {
  return `${eco.cacheDir}/${name.replace(/^@/, '').replace(/\//g, '__')}-${from}-${to}.md`
}

/** The ecosystem of the workspace's dependency file; throws when it has none Version Lens reads. */
export async function ecosystemOf(dir: string): Promise<Ecosystem> {
  const eco = await detect(dir)
  if (!eco) throw new Error('No package.json, pubspec.yaml, Cargo.toml or composer.json in the workspace or its subfolders.')
  return eco
}

export async function check(dir: string, signal: AbortSignal, lookup: Lookup, osv?: Parameters<typeof addVulnerabilities>[2], eco?: Ecosystem): Promise<Report> {
  eco ??= await ecosystemOf(dir)
  const text = await readFile(join(dir, eco.manifest), 'utf8')
  const deps: Dep[] = eco.read(text).map(({ section, name, current }) => ({
      name,
      section,
      current,
      latest: null,
      suggestions: {},
      status: 'unknown' as Status,
      updatable: UPDATABLE.test(current),
      installed: null,
      peers: {},
      vulns: {}
    }))
  const lock = await eco.installed(dir, deps.map((d) => d.name)).catch(() => new Map<string, string>())
  const names = new Set(deps.map((d) => d.name))
  let next = 0
  const workers = Array.from({ length: 8 }, async () => {
    while (next < deps.length) {
      const dep = deps[next++]
      const floor = baseVersion(dep.current)
      dep.installed = lock.get(dep.name) ?? (floor && UPDATABLE.test(dep.current) ? floor.join('.') : null)
      if (!floor) continue
      const info = await lookup(dep.name, signal, eco).catch(() => null)
      dep.latest = info?.latest ?? null
      Object.assign(dep, suggest(dep.current, info))
      // Only the versions the panel compares, and only peers this package.json has: keeps answers small.
      for (const v of [dep.installed, ...Object.values(dep.suggestions)]) {
        const p = v ? info?.peers[v] : undefined
        const own = p ? Object.fromEntries(Object.entries(p).filter(([n]) => names.has(n))) : {}
        if (v && Object.keys(own).length) dep.peers[v] = own
      }
    }
  })
  await Promise.all(workers)
  await addVulnerabilities(deps, signal, osv, eco.osv).catch(() => {})
  return { path: dir, deps, manifest: eco.manifest, registry: eco.registry, install: eco.install(text), outdated: eco.outdated(text) }
}

/** Rewrites the dependency file in place; skips ranges it cannot rewrite. */
export async function apply(dir: string, updates: Update[]): Promise<void> {
  const eco = await ecosystemOf(dir)
  const file = join(dir, eco.manifest)
  await writeFile(file, eco.write(await readFile(file, 'utf8'), updates))
}

/**
 * Whether an agent's TUI is waiting for input. Each draws a prompt glyph at the start of its input
 * box (`❯` Claude Code, `›` Codex, `>` others) once it has loaded; a trust or login screen does not.
 */
export function agentReady(lines: string[]): boolean {
  const text = lines.join('\n')
  if (/trust (this|the) (folder|files)|do you trust|log ?in to|sign in to|select (a )?login/i.test(text)) return false
  return lines.some((l) => /^\s*[│|]?\s*[❯›>](\s|$)/.test(l))
}

type Wait = (ms: number) => Promise<void>
const pause: Wait = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * Orca's agent.launch can drop a prompt sent before the agent has registered
 * (`agent_launch_terminal_not_running_agent`), so the worker types it once the TUI is ready.
 */
export async function deliverPrompt(
  read: () => Promise<string[]>,
  send: (text: string) => Promise<boolean>,
  prompt: string,
  { timeoutMs = 60_000, everyMs = 500, wait = pause }: { timeoutMs?: number; everyMs?: number; wait?: Wait } = {}
): Promise<boolean> {
  for (let waited = 0; waited <= timeoutMs; waited += everyMs) {
    const lines = await read().catch(() => [] as string[])
    if (agentReady(lines)) return send(prompt)
    await wait(everyMs)
  }
  return false
}

/** `↑ 5 · ⚠ 1`: updates available and installed versions with known vulnerabilities. */
export function statusOf(r: Report) {
  if (r.error) return { text: 'Version Lens', tone: 'neutral' as const, tooltip: r.error }
  const outdated = r.deps.filter((d) => d.status === 'major' || d.status === 'minor' || d.status === 'patch')
  const majors = outdated.filter((d) => d.status === 'major').length
  const vulnerable = r.deps.filter((d) => d.installed && d.vulns[d.installed]?.length).length
  return {
    text: vulnerable ? `↑ ${outdated.length} · ⚠ ${vulnerable}` : `↑ ${outdated.length}`,
    tone: vulnerable ? ('danger' as const) : outdated.length ? ('warning' as const) : ('success' as const),
    tooltip: `Version Lens: ${outdated.length ? `${outdated.length} updates (${majors} major)` : 'every dependency is up to date'}${vulnerable ? `, ${vulnerable} installed with known vulnerabilities` : ''}. Press to check again.`
  }
}

/** Calls `onChange` a second after a dependency file or a lockfile changes, outside build folders. */
export function follow(root: string, onChange: () => void, delayMs = 1000): () => void {
  const files = /(^|[\\/])(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|pubspec\.(yaml|lock)|Cargo\.(toml|lock)|composer\.(json|lock))$/
  let timer: ReturnType<typeof setTimeout> | null = null
  let watcher: FSWatcher | null = null
  try {
    watcher = watch(root, { recursive: true }, (_, name) => {
      const n = name?.toString()
      if (!n || !files.test(n) || /(^|[\\/])(node_modules|\.git|\.dart_tool|build|target|vendor)([\\/]|$)/.test(n)) return
      if (timer) clearTimeout(timer)
      timer = setTimeout(onChange, delayMs)
    })
    watcher.on('error', () => watcher?.close())
  } catch {
    watcher = null
  }
  return () => {
    if (timer) clearTimeout(timer)
    watcher?.close()
  }
}

// The running worker's watcher and timer, closed when Orca stops it.
let stop = () => {}
export function deactivate() {
  stop()
}

export default function activate(orca: OrcaWorkerApi): void {
  // Cached for the worker's life so an update does not ask npm again; Refresh clears it.
  const cache = new Map<string, Promise<Info | null>>()
  const cached: Lookup = (name, signal, eco) => {
    const key = `${eco.registry}:${name}`
    if (!cache.has(key)) cache.set(key, eco.lookup(name, signal).catch(() => (cache.delete(key), null)))
    return cache.get(key)!
  }

  async function workspace(): Promise<{ id: string; path: string } | Report> {
    const ctx = await orca.host.call('workspace.readContext')
    if (!ctx?.workspaceId) return { path: null, deps: [], error: 'No workspace is focused.' }
    const { workspaces } = await orca.host.call('workspace.list')
    const ws = workspaces.find((w) => w.id === ctx.workspaceId)
    // shortcut: reads the path on the Orca host, so SSH workspaces fail; use terminal.create + cat for remote hosts.
    return ws ? { id: ws.id, path: ws.path } : { path: null, deps: [], error: 'Workspace not found.' }
  }
  /** The folder whose dependency file Version Lens reads: the workspace root or a subfolder. */
  const projectOf = async (root: string) => (await locate(root))?.dir ?? root

  async function run(signal: AbortSignal, before?: (dir: string) => Promise<void>): Promise<Report> {
    const ws = await workspace()
    if (!('id' in ws)) return publish(ws)
    track(ws.path)
    try {
      const dir = await projectOf(ws.path)
      await before?.(dir)
      return publish(await check(dir, signal, cached))
    } catch (e) {
      return publish({ path: ws.path, deps: [], error: (e as Error).message })
    }
  }

  async function publish(r: Report): Promise<Report> {
    await orca.host.call('statusBar.update', { id: 'versionlens', visible: true, ...statusOf(r) }).catch(() => {})
    return r
  }

  // Checks by itself on package.json or lockfile edits and once an hour, telling open panels.
  let watching = ''
  let unfollow = () => {}
  let auto: AbortController | null = null
  async function background(fresh = false) {
    if (fresh) cache.clear()
    auto?.abort()
    const ctl = (auto = new AbortController())
    const r = await run(ctl.signal).catch(() => null)
    if (r && !ctl.signal.aborted) orca.panels.post('deps.updated', r)
  }
  function track(path: string) {
    if (path === watching) return
    unfollow()
    watching = path
    unfollow = follow(path, () => void background())
    stop = () => (unfollow(), clearInterval(hourly), auto?.abort())
  }
  // New releases appear on npm without any file changing.
  const hourly = setInterval(() => void background(true), 60 * 60_000)
  stop = () => (clearInterval(hourly), auto?.abort())
  orca.events.on('workspace.changed', () => void workspace().then((ws) => ('id' in ws && ws.path !== watching ? background() : undefined)).catch(() => {}))
  orca.commands.register('versionlens.check', async () => {
    cache.clear()
    const r = await run(new AbortController().signal)
    orca.panels.post('deps.updated', r)
    return r.error ?? statusOf(r).tooltip
  })

  orca.panels.handle('deps.check', async (input, { signal }) => {
    if (input?.fresh) cache.clear()
    return run(signal)
  })
  orca.panels.handle('deps.update', async ({ updates }, { signal }) => run(signal, (dir) => apply(dir, updates)))
  /** The prompt from the same check the panel shows, so the agent gets what the person sees. */
  async function promptFor(signal: AbortSignal): Promise<{ id: string; prompt: string }> {
    const ws = await workspace()
    if (!('id' in ws)) throw Object.assign(new Error(ws.error), { code: 'unavailable' })
    const report = await check(await projectOf(ws.path), signal, cached)
    if (!report.deps.some((d) => d.status === 'major' || d.status === 'minor' || d.status === 'patch')) {
      throw Object.assign(new Error('Everything is up to date.'), { code: 'invalid' })
    }
    return { id: ws.id, prompt: updatePrompt(report).slice(0, PROMPT_MAX) }
  }

  orca.panels.handle('deps.agentPrompt', async (_input, { signal }) => ({ prompt: (await promptFor(signal)).prompt }))
  orca.panels.handle('deps.askAgent', async (_input, { signal }) => {
    const { id, prompt } = await promptFor(signal)
    const ws = { id }
    const agent = String((await orca.settings.get('agent')) ?? 'claude')
    // No prompt here: Orca's own delivery can silently drop it (see deliverPrompt).
    const { terminalId } = await orca.host.call('agent.launch', { workspaceId: ws.id, agent })
    const { focused } = await orca.host.call('terminal.focus', { terminalId }).catch(() => ({ focused: false }))
    const sent = await deliverPrompt(
      async () => (await orca.host.call('terminal.read', { terminalId, maxLines: 60 })).lines,
      async (text) => (await orca.host.call('terminal.sendText', { terminalId, text, enter: true })).accepted,
      prompt
    )
    return { started: true, focused, sent }
  })
  orca.panels.handle('deps.openChangelog', async ({ name, from, to }, { signal }) => {
    const ws = await workspace()
    if (!('id' in ws)) throw Object.assign(new Error(ws.error), { code: 'unavailable' })
    const eco = await ecosystemOf(await projectOf(ws.path))
    const rel = changelogPath(name, from, to, eco)
    const file = join(ws.path, rel)
    await mkdir(dirname(file), { recursive: true })
    // shortcut: editor.open has no read-only flag, so the file is read-only on disk (0444) and a save fails; switch to the flag if Orca adds one.
    await rm(file, { force: true })
    await writeFile(file, toMarkdown(name, from, to, await changelog(name, from, to, signal, eco), eco), { mode: 0o444 })
    await orca.host.call('editor.open', { workspaceId: ws.id, path: rel })
    return { path: rel }
  })
}
