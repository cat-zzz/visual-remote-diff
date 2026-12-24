<div align="center">

# Visual Remote Diff

**Compare your local workspace with a remote SSH/SFTP directory directly in the VS Code sidebar**

Displays only differing files while preserving the folder hierarchy, and opens native diffs with **Remote on the left ↔ Local on the right**.

[![Version](https://img.shields.io/badge/version-0.2.2-blue.svg)](./package.json)
[![VS Code Engine](https://img.shields.io/badge/VS%20Code-%3E%3D1.95.0-007ACC.svg)](https://code.visualstudio.com/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9%2B-3178C6.svg?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Runtime Deps](https://img.shields.io/badge/runtime%20deps-ssh2%20only-2ea44f.svg)](./package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

English | [简体中文](./README.zh-CN.md)

[Why Visual Remote Diff](#why-visual-remote-diff) ·
[Features](#features) ·
[Installation](#installation) ·
[Quick Start](#quick-start) ·
[Configuration](#configuration) ·
[Usage](#usage) ·
[Architecture](#architecture) ·
[FAQ](#faq) ·
[Security and Limitations](#security-and-limitations) ·
[Development and Build](#development-and-build)

</div>

<p align="center">
  <img src="./docs/assets/demo.gif" alt="Visual Remote Diff Demo" width="840" />
</p>

---

## Why Visual Remote Diff

When you want to keep your full local toolchain (Git, AI coding assistants, local builds) while keeping files aligned with a remote Linux box or dev server, common workflows each have trade-offs:

| Aspect | Visual Remote Diff | VS Code Remote - SSH | Traditional SFTP Extensions |
| --- | --- | --- | --- |
| **Workspace** | Keeps your local workspace and local tools | Switches the editor into a remote host window | Keeps your local workspace |
| **Diff Overview** | Dedicated sidebar diff tree showing only changed paths | No cross-machine workspace diff tree | File-by-file actions without a unified diff tree |
| **Diff Experience** | Native diff editor (Remote left ↔ Local right) | Remote-only editing | Manual per-file compare commands |
| **Sync Control** | Explicit upload/download with modal confirmation | Edits live directly on remote | Often auto-uploads on save |
| **Config Reuse** | Reads existing `.vscode/sftp.json` (including `profiles`) | Uses `~/.ssh/config` | Uses `sftp.json` |

---

## Features

- **Dedicated Diff Tree View**: Expands the workspace root by default while keeping subfolders collapsed on first load (preserving expand/collapse state across refreshes), with folder stats, file sizes, and timestamps in hover tooltips.
- **Native Diff & Remote Perspective**: Always places the remote file (`vrd-remote:/<relPath>`) on the left and the local file on the right, using empty placeholders for one-sided files along with your active file icon theme and Git decoration colors.
- **Fast Multi-Tier Comparison**: Skips hashing when size and `mtime` match within 2 seconds, falls back to streaming SHA-256 otherwise, optionally ignores CRLF/LF differences, and protects binary files (NUL byte in the first 8 KB) from false matches.
- **Live Incremental Updates**: Watches local files after the first scan, coalesces event bursts, and re-checks only the changed paths (one remote `stat` per path, hashes cached by size + `mtime`). Only the affected tree nodes and decorations are refreshed, so a save updates the sidebar in place instead of re-running a full scan. Large bursts (e.g. `git checkout`) automatically fall back to a single full scan, and window focus re-validates the current diff set. An optional low-frequency remote sweep (off by default) discovers files added or deleted on the remote side.
- **Drop-In `sftp.json` Compatibility**: Supports JSONC comments, trailing commas, and multi-environment `profiles`, or works entirely via VS Code settings when no `sftp.json` exists.
- **Safe Bidirectional Sync**: Upload or download individual files or entire folders recursively (preserving timestamps with progress and cancellation), and explicitly delete `remoteOnly` files on the remote host with confirmation—removing synced or deleted entries from the tree in memory without re-scanning the entire workspace.
- **Built-in Remote SSH Terminal**: Open an interactive `xterm-256color` SSH terminal directly from the project root's inline terminal icon (or via `Remote Diff: Open Remote Terminal`). Runs over a dedicated `ssh2` connection reusing your `sftp.json`/settings auth and host key fingerprint verification, automatically `cd`s into the resolved `remotePath`, handles streaming UTF-8 decoding and window resizing, and stays alive across config edits.
- **Minimal & Resilient**: `ssh2` is the sole runtime dependency (custom zero-dependency glob matcher and JSONC parser), backed by lazy connections, automatic reconnects, 15s SSH keepalive, and 60s SFTP operation timeouts.

---

## Installation

### Option 1: Prebuilt VSIX (Recommended)

Download the latest `visual-remote-diff-<version>.vsix` from [GitHub Releases](https://github.com/cat-zzz/visual-remote-diff/releases) (no Node.js required):

- **VS Code UI**: Open the Extensions view `...` menu, choose **Install from VSIX...**, and select the downloaded `.vsix` file.
- **CLI**:
  ```bash
  code --install-extension visual-remote-diff-0.2.2.vsix
  ```

### Option 2: Build from Source

Requires **VS Code `^1.95.0`** and **Node.js `20+`**:

```bash
git clone https://github.com/cat-zzz/visual-remote-diff.git
cd visual-remote-diff
npm install
npm run package
# Output: build/<YYYYMMDD>/visual-remote-diff-0.2.2.vsix
code --install-extension build/<YYYYMMDD>/visual-remote-diff-0.2.2.vsix
```

---

## Quick Start

1. Open your local project folder in VS Code.
2. Create `.vscode/sftp.json` at the workspace root (or reuse an existing SFTP extension configuration):

   ```jsonc
   {
     // Supports // and /* */ comments plus trailing commas
     "host": "192.168.1.10",
     "port": 22,
     "username": "dev",
     "privateKeyPath": "~/.ssh/id_ed25519",
     "remotePath": "/home/dev/my-project",
     "ignore": ["**/*.log"]
   }
   ```

   - For password authentication, replace `privateKeyPath` with `"password": "..."` (`keyboard-interactive` is also supported).
   - For SSH Agent authentication, omit key and password fields (Unix systems fall back to `SSH_AUTH_SOCK`; on Windows set `"agent"`, see [FAQ](#faq)).

   <details>
   <summary>Multi-environment <code>profiles</code> example</summary>

   ```jsonc
   {
     "port": 22,
     "username": "dev",
     "privateKeyPath": "~/.ssh/id_ed25519",
     "defaultProfile": "staging",
     "profiles": {
       "staging": {
         "host": "10.0.1.20",
         "remotePath": "/srv/staging/my-project"
       },
       "production": {
         "host": "10.0.2.30",
         "remotePath": "/srv/prod/my-project",
         "hostFingerprint": "SHA256:xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
       }
     }
   }
   ```

   > Top-level fields act as defaults and are overridden by the selected profile. Switch profiles via `visualRemoteDiff.profile`.

   </details>

3. Click the **Remote Diff** icon in the Activity Bar (auto-scans 300ms after activation by default, then updates live from file events), or trigger the refresh button / `Remote Diff: Refresh` command.
4. Expand the tree and click any differing file to open the native diff editor.

> [!TIP]
> If no config file exists yet, click **Open / Create Configuration** in the view welcome screen to scaffold `.vscode/sftp.json`, or configure everything directly under `visualRemoteDiff.connection.*` settings.

---

## Configuration

### `sftp.json` File

When `visualRemoteDiff.sftpJsonPath` is empty, the extension searches these paths relative to the workspace root in order:

1. `.vscode/sftp.json`
2. `sftp.json`
3. `.sftp.json`
4. `.vscode/sftp.jsonc`
5. `sftp.jsonc`

#### Supported Fields

| Field | Required | Default | Description |
| --- | :---: | --- | --- |
| `host` | Yes | — | SSH hostname or IP address |
| `port` | No | `22` | SSH port (`1`–`65535`) |
| `username` | Yes | — | SSH login username |
| `password` | No | — | SSH password (supports standard password & `keyboard-interactive`) |
| `privateKeyPath` | No | — | Private key path, supports `~`; relative paths resolve against workspace root first, then config directory |
| `passphrase` | No | — | Passphrase for an encrypted private key |
| `remotePath` | No | `""` | Remote root path; empty or `~` resolves to the user home directory, `~/xxx` is supported |
| `ignore` | No | `[]` | Additional glob ignore patterns |
| `profiles` / `defaultProfile` | No | — | Named profile overrides and default profile name; overridden by `visualRemoteDiff.profile` |
| `hostFingerprint` | No | — | Expected SSH host key fingerprint (`SHA256:...` or `MD5:...`) |
| `agent` | No | — | SSH Agent socket or named pipe path |

Other SFTP extension fields (such as `name`, `watcher`, `uploadOnSave`, `syncOption`) are safely ignored.

#### Precedence

- **Connection fields**: Non-empty fields in `sftp.json` take precedence; missing fields fall back to `visualRemoteDiff.connection.*` (and `visualRemoteDiff.hostFingerprint`), then defaults.
- **Ignore patterns**: Merged in order: `built-in defaults (when useDefaultIgnores is true)` → `sftp.json ignore` → `visualRemoteDiff.ignore`. Later `!` negation rules override earlier rules.

---

### Extension Settings

Core settings under `visualRemoteDiff.*`:

| Setting | Default | Scope | Description |
| --- | --- | --- | --- |
| `visualRemoteDiff.sftpJsonPath` | `""` | `resource` | Custom config path (`~`, workspace-relative, or absolute); empty uses default lookup order |
| `visualRemoteDiff.profile` | `""` | `resource` | Profile name when using `profiles` in `sftp.json`; empty uses `defaultProfile` or the first profile |
| `visualRemoteDiff.workspaceFolder` | `""` | `window` | Target workspace folder name/path in multi-root workspaces; empty picks the first folder with `sftp.json`, or the first folder |
| `visualRemoteDiff.hostFingerprint` | `""` | `resource` | Expected remote host key fingerprint (`SHA256:...` or `MD5:...`); empty accepts any host key and logs it |
| `visualRemoteDiff.connectTimeoutMs` | `15000` | `resource` | SSH connection timeout in milliseconds (`1000`–`600000`) |
| `visualRemoteDiff.ignore` | `[]` | `resource` | Additional ignore glob patterns; supports `!` negation |
| `visualRemoteDiff.useDefaultIgnores` | `true` | `resource` | Enable built-in default ignore list |
| `visualRemoteDiff.concurrency` | `6` | `resource` | Concurrent remote directory scan limit (`1`–`32`) |
| `visualRemoteDiff.compareConcurrency` | `4` | `resource` | Concurrent file content comparison limit (`1`–`32`) |
| `visualRemoteDiff.ignoreLineEndings` | `true` | `resource` | Ignore CRLF vs LF line-ending differences for text files (automatically skipped for binary files) |
| `visualRemoteDiff.fastFilter` | `true` | `resource` | Skip SHA-256 hashing when size matches and `mtime` differs by ≤ 2 seconds |
| `visualRemoteDiff.maxCompareFileSizeMB` | `16` | `resource` | Files larger than this limit (MB) are compared only by size and `mtime`; `0` disables the limit |
| `visualRemoteDiff.followDirectorySymlinks` | `false` | `resource` | Follow directory symlinks during scans (uses `realpath` cycle detection; use with caution) |
| `visualRemoteDiff.autoRefresh` | `true` | `window` | Run one scan after extension activation (live watching starts after this scan) |
| `visualRemoteDiff.watch.enabled` | `true` | `window` | Watch local files and update the diff tree incrementally |
| `visualRemoteDiff.watch.debounceMs` | `300` | `window` | Quiet period (ms) for coalescing file events before re-checking changed paths |
| `visualRemoteDiff.watch.focusRevalidate` | `true` | `window` | Re-check only the currently differing files when the window regains focus |
| `visualRemoteDiff.watch.remoteSweep.enabled` | `false` | `window` | Periodically sweep remote metadata to discover remote-side additions, changes and deletions |
| `visualRemoteDiff.watch.remoteSweep.mode` | `metadata` | `window` | `metadata` lists every remote directory (detects content changes); `structure` stats directories and lists only changed ones (cheaper, adds/deletes only) |
| `visualRemoteDiff.watch.remoteSweep.intervalMs` | `600000` | `window` | Base interval between remote sweeps; backs off up to 30 minutes while nothing changes |
| `visualRemoteDiff.watch.remoteSweep.maxIndexEntries` | `200000` | `window` | Disable the sweep when its metadata index would exceed this many entries |

<details>
<summary>Fallback connection settings when <code>sftp.json</code> is absent (<code>visualRemoteDiff.connection.*</code>, 8 settings)</summary>

| Setting | Default | Scope | Description |
| --- | --- | --- | --- |
| `visualRemoteDiff.connection.host` | `""` | `resource` | Fallback SSH hostname or IP |
| `visualRemoteDiff.connection.port` | `22` | `resource` | Fallback SSH port |
| `visualRemoteDiff.connection.username` | `""` | `resource` | Fallback SSH username |
| `visualRemoteDiff.connection.password` | `""` | `resource` | Fallback SSH password (stored in plain text in VS Code settings; prefer keys or SSH Agent) |
| `visualRemoteDiff.connection.privateKeyPath` | `""` | `resource` | Fallback private key path (`~` and workspace-relative paths supported) |
| `visualRemoteDiff.connection.passphrase` | `""` | `resource` | Fallback passphrase for encrypted private key |
| `visualRemoteDiff.connection.remotePath` | `""` | `resource` | Fallback remote root (`""` = home directory, `~/` supported) |
| `visualRemoteDiff.connection.agent` | `""` | `resource` | Fallback SSH Agent socket/pipe path; falls back to `SSH_AUTH_SOCK` when no password or key is set |

</details>

---

### Ignore Rules

Patterns apply identically to both local and remote scans using POSIX `/` relative paths:

- **No `/` in pattern** (e.g., `node_modules`, `*.log`, `.git`): matches files or directories of that name at any depth.
- **With `/` in pattern** (e.g., `src/**/*.map`): anchored to the root; supports `*`, `?`, `**`, `{a,b}`, `[abc]`, and `[!abc]`.
- **Trailing `/`** (e.g., `build/`): matches directories and their descendants only, never regular files of the same name.
- **Negation & comments**: prefix with `!` to un-ignore (last matching rule wins, e.g., `["*.log", "!keep.log"]`); blank lines and `#` comments are skipped.

<details>
<summary>Built-in 29 default ignore patterns (<code>DEFAULT_IGNORE_PATTERNS</code>)</summary>

```text
.git .svn .hg .vs .idea .vscode .claude .codex .cursor
node_modules bower_components __pycache__ .pytest_cache
.mypy_cache .ruff_cache .cache
build dist out debug release install
third_party third-party 3rdparty 3rd_party vendor target
.DS_Store
```

To compare a default-ignored directory (such as `install/`), add `"!install"` to `ignore` or set `visualRemoteDiff.useDefaultIgnores` to `false`.

</details>

---

## Usage

### Diff Statuses

| Status | Tree Decoration Color | Diff Editor (Left ↔ Right) | Available Actions |
| --- | --- | --- | --- |
| **Modified (`modified`)** | Git Modified | Remote file ↔ Local file | Open Diff, Upload, Download, Copy Remote Path, Open Local File |
| **Local Only (`localOnly`)** | Git Added | Empty ↔ Local file | Open Diff, Upload, Open Local File |
| **Remote Only (`remoteOnly`)** | Git Deleted | Remote file ↔ Empty | Open Diff, Download, Delete Remote, Copy Remote Path |

> [!NOTE]
> Diffs are opened via `vscode.diff` respecting your native VS Code diff layout preferences. Remote text is served through the read-only `vrd-remote:` virtual document scheme backed by a 64 MB in-memory LRU cache.

### Tree & Sync Actions

- **Click a file**: Opens the native diff editor. Remote files larger than 50 MB prompt you to download instead; binary files (NUL byte in the first 8 KB) offer upload/download actions instead of garbled text diffs.
- **File context / inline actions**:
  - **Upload** (`local -> remote`): creates missing remote parent directories automatically and preserves local `mtime` on a best-effort basis.
  - **Download** (`remote -> local`): supports cancellation, creates local parent directories automatically, and preserves remote `mtime` on a best-effort basis.
  - **Delete Remote**: available for `remoteOnly` files whose local copy was deleted; asks for confirmation before deleting the corresponding remote file.
  - **Copy Remote Path**: available for `modified` and `remoteOnly` files (`localOnly` files have no remote path).
  - **Open Local File**: available for `modified` and `localOnly` files.
- **Folder (including project root) inline actions**: Recursively upload or download all differing files under the folder (concurrency `4`, with progress, cancellation, and a failure summary showing up to 5 errors plus a log button). The **project root** also shows an **Open Remote Terminal** icon immediately to the left of **Upload to Remote** to open an interactive SSH shell in the remote root directory.
- **Per-window confirmation suppression**: Choosing the skip-confirmation button (`Upload & Don't Ask Again`, `Download & Don't Ask Again`, or `Delete & Don't Ask Again`) suppresses subsequent upload, download, and delete confirmations for the current VS Code window (shared across all three operations); reloading or opening a new window restores confirmations.
- **Status bar & config awareness**: Shows total diff count and status breakdown (click to refresh). Changes to `visualRemoteDiff.*` settings or `sftp.json` / `sftp.jsonc` cancel stale scans and prompt to refresh without closing already-open remote terminals.

### Commands

| Command ID | Description |
| --- | --- |
| `visualRemoteDiff.refresh` | Resolve configuration and run a full local/remote diff scan |
| `visualRemoteDiff.openConfig` | Open existing config file, or scaffold `.vscode/sftp.json` |
| `visualRemoteDiff.openRemoteTerminal` | Open an interactive remote SSH terminal in the resolved remote root directory |
| `visualRemoteDiff.showOutput` | Open the **Remote Diff** output channel (host fingerprints, timings, errors) |
| `visualRemoteDiff.cancel` | Cancel the active scan |

---

## Architecture

### Diff Classification Flow

```mermaid
flowchart TD
    A["Concurrent local & remote scan (with ignore rules)"] --> B{"Path exists on both sides?"}
    B -- "Local only" --> L["Mark localOnly"]
    B -- "Remote only" --> R["Mark remoteOnly"]
    B -- "Both sides" --> S{"Same file size?"}
    S -- "Yes" --> FF{"fastFilter enabled and mtime diff ≤ 2s?"}
    FF -- "Yes" --> EQ1["Treat as identical (hidden)"]
    FF -- "No" --> Z{"File size == 0?"}
    Z -- "Yes" --> EQ1
    Z -- "No" --> LIM1{"Exceeds maxCompareFileSizeMB?"}
    LIM1 -- "Yes" --> MT{"mtime diff ≤ 2s?"}
    MT -- "Yes" --> EQ1
    MT -- "No" --> M["Mark modified"]
    LIM1 -- "No" --> H1["Stream SHA-256 on both sides (strip CR for text if enabled)"]
    H1 -- "Same hash" --> EQ1
    H1 -- "Different hash" --> M
    S -- "No" --> LE{"ignoreLineEndings enabled and within size limit?"}
    LE -- "No" --> M
    LE -- "Yes" --> H2["Stream SHA-256 stripping CR (skipped for binary)"]
    H2 -- "Same hash" --> EQ2["Treat as identical (EOL only)"]
    H2 -- "Different hash" --> M
```

> After a successful upload, download, or remote deletion, the controller removes the affected paths from the in-memory tree, updates the status bar, and invalidates cached remote virtual documents **without triggering a full re-scan**.

<details>
<summary>Project source layout</summary>

```text
visual-remote-diff/
├─ src/
│  ├─ extension.ts           # Extension activation, command registration, watchers
│  ├─ controller.ts          # Session lifecycle, scan orchestration, diff, sync, 64 MB cache
│  ├─ scanner.ts             # Concurrent local/remote walkers, symlinks, tiered diff classification
│  ├─ diffIndex.ts           # In-memory diff state, per-path reconcile, hash cache
│  ├─ fileWatcher.ts         # Debounced local watcher (ignore + self-write filtering, storm fallback)
│  ├─ remoteSweep.ts         # Budgeted remote metadata sweep (T2): baseline index, cursor, backoff
│  ├─ ssh/remoteClient.ts    # Shared SSH handshake (connectSshClient) & ssh2 SFTP wrapper: lazy connect, fingerprint check, chunked I/O, hashing
│  ├─ ssh/remoteTerminal.ts  # Interactive vscode.Pseudoterminal over a dedicated ssh2 PTY shell
│  ├─ config.ts              # Config discovery, profiles merge, fallback settings
│  ├─ glob.ts                # Zero-dependency .gitignore-style glob matcher
│  ├─ jsonc.ts               # Zero-dependency JSONC (comments & trailing commas) parser
│  ├─ tree.ts & treeModel.ts # Sidebar tree view, Git decorations, folder stats, sorting
│  ├─ contentProvider.ts     # vrd-remote: virtual document & empty document provider
│  ├─ confirm.ts             # Per-window in-memory upload/download/delete confirmation policy
│  └─ types.ts & util.ts     # Core types, concurrency pool, binary detection, logger
├─ scripts/                  # Date-bucketed TypeScript build & VSIX packaging scripts
├─ test/                     # Unit tests (glob/jsonc/treeModel/confirm/i18n/scanner/diffIndex/treePatch/remoteSweep/remoteTerminal) & optional SFTP test
└─ media/                    # Activity Bar SVG icon
```

</details>

---

## FAQ

<details>
<summary><b>A modified file is missing from the diff tree</b></summary>

1. **Check ignore rules**: Verify the path is not matched by `DEFAULT_IGNORE_PATTERNS` (e.g., `build`, `dist`, `install`) or your `ignore` list. Use negation rules like `"!install"` to include them.
2. **Check `fastFilter`**: When file sizes match and `mtime` differs by ≤ 2 seconds, content hashing is skipped. Set `visualRemoteDiff.fastFilter` to `false` to always verify contents.
3. **Check file size limit**: Files larger than `visualRemoteDiff.maxCompareFileSizeMB` (default `16` MB) are checked by size and `mtime` only; set it to `0` to disable the limit.

</details>

<details>
<summary><b>How do I use OpenSSH Agent on Windows?</b></summary>

Windows does not set `SSH_AUTH_SOCK`. If you run the Windows OpenSSH Authentication Agent service, configure the named pipe explicitly in `sftp.json` or `visualRemoteDiff.connection.agent`:

```json
{
  "host": "192.168.1.10",
  "username": "dev",
  "agent": "\\\\.\\pipe\\openssh-ssh-agent",
  "remotePath": "/home/dev/my-project"
}
```

</details>

<details>
<summary><b>Connection errors or host key fingerprint mismatch</b></summary>

1. Run `Remote Diff: Show Log` (`visualRemoteDiff.showOutput`) to inspect the **Output → Remote Diff** log.
2. Each handshake logs the server's key fingerprint (`SHA256:...`). If `hostFingerprint` is configured and you trust the server, update it with the logged fingerprint.

</details>

<details>
<summary><b>How to speed up scans on large repositories?</b></summary>

- Add generated assets, logs, and data directories to `ignore` to reduce remote `readdir` calls.
- Keep `visualRemoteDiff.fastFilter` set to `true`.
- Tune `visualRemoteDiff.concurrency` (default `6`) and `visualRemoteDiff.compareConcurrency` (default `4`) to match your server and network throughput.

</details>

<details>
<summary><b>Why didn't clicking a file open a text diff?</b></summary>

- **Binary files**: If the first 8 KB contain a `NUL` (`0x00`) byte, the extension avoids rendering garbled text and offers upload/download actions instead.
- **Large remote files**: Remote files larger than `50 MB` are not loaded into the diff editor; a prompt lets you download the file locally instead.

</details>

---

## Security and Limitations

### Security

> [!WARNING]
> Plain-text `password` or `passphrase` fields are stored directly in `.vscode/sftp.json` or VS Code settings. **Always add `.vscode/sftp.json` to `.gitignore`** and prefer passphrase-free keys or an SSH Agent.

- **Host key verification**: Every SSH connection logs the remote `SHA256:...` fingerprint to **Output → Remote Diff**. Setting `hostFingerprint` enforces strict verification (`SHA256:` or `MD5:`) and aborts on mismatch.
- **Remote path sanitization**: Remote entries named `.`, `..`, or containing `/`, `\`, or `\0` are skipped during scanning.
- **Untrusted workspaces**: `untrustedWorkspaces.supported` is `true` in `package.json`; the extension never modifies local or remote files without explicit user sync actions.

### Limitations

- Compares files only (and resolved file symlinks); empty directories are not shown.
- Does not compare file permissions (`mode`) or ownership (`uid`/`gid`), and upload/download sync never automatically deletes extra files on either side (remote deletion is only performed explicitly on `remoteOnly` files via **Delete Remote** with confirmation).
- Directory symlinks are not followed by default (`visualRemoteDiff.followDirectorySymlinks`).
- Remote text is decoded as `UTF-8`.
- `remotePath` must exist and be readable on the remote host.
- Multi-root workspaces compare one folder at a time (`visualRemoteDiff.workspaceFolder`); `virtualWorkspaces` is not supported.
- After the first scan, a workspace watcher tracks local changes. Remote-side changes are re-checked for files that already differ (on window focus and when opening a diff). Remote additions and deletions are only discovered when `visualRemoteDiff.watch.remoteSweep.enabled` is on (or after a manual refresh). Config changes are picked up for `sftp.json` / `sftp.jsonc`; editing a file named `.sftp.json` still requires a manual refresh.

---

## Development and Build

### Scripts

```bash
npm install          # Install dependencies
npm run compile      # Compile TypeScript to build/<YYYYMMDD>/
npm run watch        # Watch and rebuild incrementally
npm test             # Compile and run unit tests (glob, jsonc, treeModel, confirm, i18n, scanner, diffIndex, treePatch, remoteSweep, remoteTerminal)
npm run package      # Build VSIX into build/<YYYYMMDD>/
```

### Date-Bucketed Build Output

```text
build/
├─ extension.js            # Stable bootstrap loading the newest dated build
└─ 20261208/               # Daily compiled JS, source maps, and VSIX
   ├─ extension.js
   ├─ controller.js
   └─ visual-remote-diff-0.2.2.vsix
```

- `package.json` `main` always points to `./build/extension.js`, so pressing **F5** launches the Extension Development Host directly.
- Build scripts generate `.vscodeignore.generated` so only the current day's build folder is packaged into the `.vsix`.

### Optional SFTP End-to-End Integration Test

`test/integration.test.js` runs against a real SSH/SFTP server (skipped by default):

```bash
# macOS / Linux (Bash / zsh)
VRD_INTEGRATION=1 npm run test:integration
```

```powershell
# Windows PowerShell
$env:VRD_INTEGRATION="1"; npm run test:integration
```

Environment variables (defaults target `127.0.0.1:2222`):

| Variable | Default | Description |
| --- | --- | --- |
| `VRD_SSH_HOST` | `127.0.0.1` | Test SSH host |
| `VRD_SSH_PORT` | `2222` | Test SSH port |
| `VRD_SSH_USER` | `user` | Test SSH username |
| `VRD_SSH_KEY` | `.test-tmp/client_key` | Test private key path |
| `VRD_SSH_REMOTE_BASE` | `~/.cache/vrd-it-<runId>` | Remote temporary test root |

---

## Contributing & License

Issues and Pull Requests are welcome via [GitHub Issues](https://github.com/cat-zzz/visual-remote-diff/issues) and [Pull Requests](https://github.com/cat-zzz/visual-remote-diff/pulls).

Licensed under the [MIT License](./LICENSE).
