# Version Lens for Orca

A sidebar panel for [Orca](https://www.onorca.dev) that reads the dependency file of the focused
workspace and shows which dependencies have newer versions, inspired by
[Version Lens for VS Code](https://marketplace.visualstudio.com/items?itemName=pflannery.vscode-versionlens).

| File | Ecosystem | Registry | Installed versions from |
| --- | --- | --- | --- |
| `package.json` | JavaScript | npm | `node_modules` |
| `pubspec.yaml` | Flutter, Dart | pub.dev | `pubspec.lock` |
| `Cargo.toml` | Rust | crates.io | `Cargo.lock` |
| `composer.json` | PHP | Packagist | `composer.lock` |

- **All, Major, Minor and Patch** tabs, and a search.
- **Update in place**: one press rewrites the version in the file, keeping `^` or `~` (and, in
  `pubspec.yaml` and `Cargo.toml`, the comments and layout). Run the install afterwards
  (`flutter pub get`, `cargo update`, `composer update`, or your npm tool).
- **Changelog**: opens the GitHub release notes (or the matching `CHANGELOG.md` sections)
  between your version and the new one, in an editor tab.
- **Linked packages** (npm only): packages that must move together (from their `peerDependencies`, or one
  family such as `@storybook/*` and `storybook`) share one row and update together.
- **Compatibility warnings**: an icon when a new version breaks another package's peer range,
  or needs a peer nothing here provides.
- **Known vulnerabilities** from [OSV.dev](https://osv.dev), in the installed and in the new
  version.
- **Status bar**: `↑ 12` updates and `⚠ 1` vulnerable installs; press to check again.

It checks again by itself when you switch workspace, a second after the dependency file or its
lockfile changes, and once an hour for new releases.

## Install

```sh
orca plugin install Sotoru/orca-versionlens
```

Orca asks you to approve it first. It needs:

- **Its own Node.js process** (`trusted-worker`): to read and write the dependency file and to call
  the registry, GitHub and OSV.dev.
- **`workspace:read`**: to find the focused workspace's folder.
- **`workspace:write`**: only to open a changelog file in an editor tab.
- **`agent:launch`**, **`terminal:read`**, **`terminal:send`**: only for "Update with agent". Orca
  can drop a launch prompt before the agent is ready, so the plugin waits for the agent's input
  box and types the prompt itself.
- **`settings:own`**: which agent to start.

## What it sends where

Package names and versions go to the registry (`registry.npmjs.org`, `pub.dev`, `crates.io` or
`repo.packagist.org`), `api.github.com`, `raw.githubusercontent.com` and `api.osv.dev`. Nothing
else leaves your machine.

## Limits

- Public registries only: `.npmrc` scopes, private pub servers and alternative Cargo registries are not read.
- One file per workspace: the first of `package.json`, `pubspec.yaml`, `Cargo.toml`, `composer.json`
  found at the root, else in the shallowest subfolder that has one (up to three levels down, skipping
  `node_modules`, `vendor`, `target`, `build`, `dist`, `out`, `coverage` and dot folders).
- `pubspec.yaml`: only `name: version` lines; `hosted:`, `git:`, `path:` and `sdk:` entries are skipped.
- `Cargo.toml`: `[dependencies]`, `[dev-dependencies]` and `[build-dependencies]` only; no
  `[dependencies.x]` tables, target-specific sections, renamed or workspace dependencies.
- Local workspaces only: a workspace on an SSH host is not read.
- In a monorepo, only the first package found, not every package.
- GitHub allows 60 unauthenticated requests an hour; each changelog opened uses up to two.
- Changelog files are written read-only to a Git-ignored folder: `node_modules/.cache/versionlens/`,
  `.dart_tool/versionlens/`, `target/versionlens/` or `vendor/versionlens/`.

## Develop

```sh
orca plugin dev watch . --check --json   # load this folder; asks for approval
orca plugin test . --json
orca plugin check . --json
```
