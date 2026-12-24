import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigError, resolveConfig, resolveConfigPathForEditing, sftpJsonTemplate } from './config';
import { OverwriteConfirmation, type ConfirmDirection, type OverwriteDirection } from './confirm';
import { RemoteContentProvider } from './contentProvider';
import { DiffIndex, type LocalChange } from './diffIndex';
import { LocalFileWatcher } from './fileWatcher';
import { IgnoreMatcher } from './glob';
import { t } from './i18n';
import { RemoteSweeper } from './remoteSweep';
import { RemoteDiffScanner } from './scanner';
import { RemoteClient } from './ssh/remoteClient';
import { RemoteTerminal } from './ssh/remoteTerminal';
import { entriesUnderFolder } from './treeModel';
import {
  DiffTreeDataProvider,
  FileItem,
  FolderItem,
  MessageItem,
  statusLabel,
  type DiffTreeNode,
} from './tree';
import type { DiffEntry, DiffPatch, ResolvedConfig, ScanResult } from './types';
import {
  errorMessage,
  formatBytes,
  isCancelledError,
  joinRemote,
  looksBinary,
  mapLimit,
  readFirstBytes,
  type Logger,
} from './util';

const LARGE_REMOTE_FILE = 50 * 1024 * 1024;
const REMOTE_TEXT_CACHE_BYTES = 64 * 1024 * 1024;
/** Batch size at which a full scan is cheaper than per-path revalidation. */
const WATCH_STORM_THRESHOLD = 250;
/** Minimum gap between full scans triggered by local change storms. */
const STORM_COOLDOWN_MS = 10_000;
/** Remote sweep limits: requests and wall-clock time per run. */
const REMOTE_SWEEP_RTT_BUDGET = 2000;
const REMOTE_SWEEP_TIME_BUDGET_MS = 10_000;
const REMOTE_SWEEP_CONTINUE_MS = 2_000;
const REMOTE_SWEEP_RETRY_MS = 60_000;
const REMOTE_SWEEP_MAX_INTERVAL_MS = 30 * 60_000;
/** Changed paths at which a remote sweep escalates to a full scan. */
const REMOTE_SWEEP_STORM_THRESHOLD = 250;

/**
 * Owns the remote session, the scan lifecycle and the tree/editor commands.
 */
export class RemoteDiffController implements vscode.Disposable {
  private config?: ResolvedConfig;
  private client?: RemoteClient;
  private clientKey = '';
  private remoteRoot?: string;
  private index?: DiffIndex;
  private watcher?: LocalFileWatcher;
  private watcherKey = '';
  private watchSource?: vscode.CancellationTokenSource;
  private watchPauseDepth = 0;
  private stormTimer?: NodeJS.Timeout;
  private stormCooldownUntil = 0;
  private sweeper?: RemoteSweeper;
  private sweepSource?: vscode.CancellationTokenSource;
  private sweepTimer?: NodeJS.Timeout;
  private sweepDueAt = 0;
  private sweepRunning = false;
  private sweepBackoffMs = 0;
  private windowFocused = vscode.window.state.focused;
  private busyOperations = 0;
  private lastRevalidateAt = 0;
  private readonly listeners: vscode.Disposable[] = [];
  private lastSummary = '';
  private scanSeq = 0;
  private scanSource?: vscode.CancellationTokenSource;
  private readonly remoteTextCache = new Map<string, string>();
  private readonly terminals = new Set<vscode.Terminal>();
  private invalidateRemoteDocument?: (relPath: string) => void;
  private disposed = false;
  /** Per-window overwrite confirmation policy; not persisted across windows. */
  private readonly overwriteConfirmation = new OverwriteConfirmation();

  constructor(
    private readonly treeView: vscode.TreeView<DiffTreeNode>,
    private readonly tree: DiffTreeDataProvider,
    private readonly statusBar: vscode.StatusBarItem,
    private readonly logger: Logger
  ) {
    this.treeView.description = t('Remote View');
    this.listeners.push(
      vscode.window.onDidChangeWindowState((state) => {
        this.windowFocused = state.focused;
        if (state.focused) {
          this.scheduleFocusRevalidation();
          this.maybeRunRemoteSweep();
        }
      }),
      this.treeView.onDidChangeVisibility(() => {
        if (this.treeView.visible) {
          this.scheduleFocusRevalidation();
          this.maybeRunRemoteSweep();
        }
      })
    );
  }

  /** Current diff entries; owned by the index once a scan has completed. */
  private get entries(): DiffEntry[] {
    return this.index?.list() ?? [];
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /** Lets the controller refresh open virtual documents after a remote write. */
  setRemoteDocumentInvalidator(invalidate: (relPath: string) => void): void {
    this.invalidateRemoteDocument = invalidate;
  }

  /** Runs a full local/remote scan. `interactive` controls error notifications. */
  async refresh(interactive = true): Promise<void> {
    if (this.disposed) {
      return;
    }
    const seq = ++this.scanSeq;
    this.scanSource?.cancel();
    this.sweepSource?.cancel();
    this.clearStormTimer();
    const source = new vscode.CancellationTokenSource();
    this.scanSource = source;

    this.setStatus('$(sync~spin) Remote Diff', t('Scanning remote diff…'));
    this.treeView.message = t('Scanning local and remote…');

    try {
      const config = await resolveConfig();
      if (seq !== this.scanSeq) {
        return;
      }
      this.applyConfig(config);
      // Buffer local events for the duration of the scan so an edit made
      // mid-scan is replayed against the fresh result instead of being lost.
      this.startWatching(config);
      this.pauseWatching();
      const client = this.requireClient();

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: t('Remote Diff: Comparing local and remote'),
          cancellable: true,
        },
        async (progress, progressToken) => {
          const linked = new vscode.CancellationTokenSource();
          const listeners = [
            progressToken.onCancellationRequested(() => linked.cancel()),
            source.token.onCancellationRequested(() => linked.cancel()),
          ];
          try {
            const result = await new RemoteDiffScanner(config, client, this.logger).scan(
              linked.token,
              progress
            );
            if (seq === this.scanSeq) {
              this.applyResult(result);
            }
          } finally {
            for (const listener of listeners) {
              listener.dispose();
            }
            linked.dispose();
          }
        }
      );
    } catch (err) {
      if (seq !== this.scanSeq) {
        return;
      }
      if (isCancelledError(err) || source.token.isCancellationRequested) {
        this.logger.info(t('Scan cancelled'));
        this.treeView.message = undefined;
        if (this.entries.length === 0) {
          this.tree.setMessage(
            new MessageItem(
              t('Scan Cancelled'),
              t('Click refresh to scan again'),
              'circle-slash',
              t('This scan was cancelled.'),
              'visualRemoteDiff.refresh'
            )
          );
        }
        this.setStatus('$(circle-slash) Remote Diff', t('Scan cancelled. Click to refresh.'));
        return;
      }
      this.handleScanError(err, interactive);
    } finally {
      source.dispose();
      if (seq === this.scanSeq && this.scanSource === source) {
        this.scanSource = undefined;
      }
      this.resumeWatching();
    }
  }

  cancel(): void {
    this.scanSource?.cancel();
  }

  private applyConfig(config: ResolvedConfig): void {
    const key = JSON.stringify(config.connection);
    if (!this.client || key !== this.clientKey) {
      this.client?.dispose();
      this.client = new RemoteClient(config.connection, this.logger);
      this.clientKey = key;
      this.remoteRoot = undefined;
      this.remoteTextCache.clear();
    }
    this.config = config;
  }

  private applyResult(result: ScanResult): void {
    this.remoteRoot = result.remoteRoot;
    this.remoteTextCache.clear();
    this.lastSummary = [
      t('Local: {0} files', result.localFiles),
      t('Remote: {0} files', result.remoteFiles),
      t('Hashed: {0}', result.contentChecks),
      t('Time: {0}s', (result.durationMs / 1000).toFixed(1)),
    ].join(' · ');
    this.tree.setProjectName(this.config?.workspaceFolder.name ?? '');
    this.tree.setResult(result.entries, this.lastSummary);
    this.treeView.message = undefined;
    this.index?.dispose();
    const index = new DiffIndex({
      config: this.requireConfig(),
      client: this.requireClient(),
      logger: this.logger,
      remoteRoot: () => this.ensureRemoteRoot(),
      onChange: (patch) => {
        if (this.index === index) {
          this.applyPatch(patch);
        }
      },
      onRequestFullScan: (reason) => {
        if (this.index !== index) {
          return;
        }
        this.logger.warn(reason);
        if (!this.scanSource) {
          void this.refresh(false);
        }
      },
    });
    this.index = index;
    this.index.seed(result.entries);
    this.startWatching(this.requireConfig());
    this.seedRemoteSweep(result);
    this.updateStatusForEntries();
    this.logger.info(
      t(
        'Scan complete: {0} diffs (local {1}, remote {2}, hashed {3}, {4}ms, remote root {5})',
        result.entries.length,
        result.localFiles,
        result.remoteFiles,
        result.contentChecks,
        result.durationMs,
        result.remoteRoot
      )
    );
  }

  /** Applies watcher-driven changes to the tree, status bar and caches. */
  private applyPatch(patch: DiffPatch): void {
    if (this.disposed) {
      return;
    }
    this.tree.applyPatch(patch);
    this.updateStatusForEntries();

    for (const relPath of patch.remoteChanged) {
      this.remoteTextCache.delete(relPath);
      this.invalidateRemoteDocument?.(relPath);
    }
    if (patch.added.length > 0 || patch.removed.length > 0) {
      this.logger.info(
        t(
          'Live update: {0} added, {1} changed, {2} removed',
          patch.added.length,
          patch.updated.length,
          patch.removed.length
        )
      );
    }
  }

  private startWatching(config: ResolvedConfig): void {
    if (this.disposed || !config.watchEnabled) {
      this.stopWatching();
      return;
    }
    const key = JSON.stringify({
      root: config.workspaceFolder.uri.fsPath,
      ignore: config.ignorePatterns,
      debounceMs: config.watchDebounceMs,
    });
    if (this.watcher && this.watcherKey === key) {
      return;
    }
    this.stopWatching();
    this.watcherKey = key;
    this.watchSource = new vscode.CancellationTokenSource();
    this.watcher = new LocalFileWatcher({
      root: config.workspaceFolder.uri.fsPath,
      matcher: new IgnoreMatcher(config.ignorePatterns),
      debounceMs: config.watchDebounceMs,
      stormThreshold: WATCH_STORM_THRESHOLD,
      onBatch: (changes) => {
        void this.handleLocalBatch(changes);
      },
      onStorm: (changes) => {
        this.handleStorm(changes.length);
      },
    });
    this.logger.info(t('Watching for local changes'));
  }

  private stopWatching(): void {
    this.watchPauseDepth = 0;
    this.clearStormTimer();
    this.stormCooldownUntil = 0;
    this.watchSource?.cancel();
    this.watchSource?.dispose();
    this.watchSource = undefined;
    this.watcher?.dispose();
    this.watcher = undefined;
    this.watcherKey = '';
  }

  private pauseWatching(): void {
    this.watchPauseDepth++;
    if (this.watchPauseDepth > 1) {
      return;
    }
    this.watcher?.pause();
    this.watchSource?.cancel();
  }

  private resumeWatching(): void {
    if (this.watchPauseDepth === 0) {
      return;
    }
    this.watchPauseDepth--;
    if (this.watchPauseDepth > 0 || !this.watcher) {
      return;
    }
    this.watchSource?.dispose();
    this.watchSource = new vscode.CancellationTokenSource();
    this.watcher?.resume();
    // Retry anything an interrupted batch had to leave behind.
    const index = this.index;
    if (index) {
      const token = this.watchSource.token;
      void index.reconcile([], token).catch((err) => {
        if (!isCancelledError(err)) {
          this.logger.warn(t('Live update failed: {0}', errorMessage(err)));
        }
      });
    }
  }

  /**
   * A burst of local changes (branch switch, dependency install) is cheaper to
   * absorb with one full scan than with hundreds of per-path checks. Repeated
   * storms are coalesced behind a cooldown so a long burst yields at most one
   * scan per cooldown window.
   */
  private handleStorm(count: number): void {
    const now = Date.now();
    if (now < this.stormCooldownUntil) {
      this.scheduleStormScan();
      return;
    }
    this.stormCooldownUntil = now + STORM_COOLDOWN_MS;
    this.clearStormTimer();
    this.logger.info(t('Large local change ({0} paths); running a full scan', count));
    void this.refresh(false);
  }

  private clearStormTimer(): void {
    if (this.stormTimer) {
      clearTimeout(this.stormTimer);
      this.stormTimer = undefined;
    }
  }

  private scheduleStormScan(): void {
    if (this.stormTimer || this.disposed) {
      return;
    }
    const delay = Math.max(0, this.stormCooldownUntil - Date.now());
    this.stormTimer = setTimeout(() => {
      this.stormTimer = undefined;
      if (!this.disposed && !this.scanSource) {
        this.stormCooldownUntil = Date.now() + STORM_COOLDOWN_MS;
        void this.refresh(false);
      }
    }, delay);
  }

  private async handleLocalBatch(changes: readonly LocalChange[]): Promise<void> {
    const index = this.index;
    const token = this.watchSource?.token;
    if (!index || !token || this.disposed) {
      return;
    }
    try {
      await index.reconcile(changes, token);
    } catch (err) {
      if (!isCancelledError(err)) {
        this.logger.warn(t('Live update failed: {0}', errorMessage(err)));
      }
    }
  }

  private scheduleFocusRevalidation(): void {
    const config = this.config;
    const index = this.index;
    const token = this.watchSource?.token;
    if (
      this.disposed ||
      this.watchPauseDepth > 0 ||
      !config?.watchEnabled ||
      !config.watchFocusRevalidate ||
      !index ||
      index.size === 0 ||
      !token ||
      token.isCancellationRequested
    ) {
      return;
    }
    const now = Date.now();
    if (now - this.lastRevalidateAt < 5000) {
      return;
    }
    this.lastRevalidateAt = now;
    void index.revalidate(token).catch((err) => {
      if (!isCancelledError(err)) {
        this.logger.warn(t('Live update failed: {0}', errorMessage(err)));
      }
    });
  }

  /** Creates the remote sweep baseline from the metadata captured by a scan. */
  private seedRemoteSweep(result: ScanResult): void {
    this.stopRemoteSweep();
    const config = this.config;
    if (!config?.remoteSweepEnabled || this.disposed) {
      return;
    }
    if (result.remoteFileMetadata.size === 0 && result.remoteDirMetadata.size === 0) {
      return;
    }
    this.sweeper = new RemoteSweeper({
      client: this.requireClient(),
      remoteRoot: () => this.ensureRemoteRoot(),
      matcher: new IgnoreMatcher(config.ignorePatterns),
      followDirectorySymlinks: config.followDirectorySymlinks,
      mode: config.remoteSweepMode,
      concurrency: Math.max(1, Math.min(6, config.concurrency)),
      maxIndexEntries: config.remoteSweepMaxIndexEntries,
      budgetRtts: REMOTE_SWEEP_RTT_BUDGET,
      budgetMs: REMOTE_SWEEP_TIME_BUDGET_MS,
      logger: this.logger,
    });
    this.sweeper.seed(result.remoteFileMetadata, result.remoteDirMetadata);
    this.scheduleRemoteSweep(config.remoteSweepIntervalMs);
    this.logger.info(
      t(
        'Remote sweep enabled ({0} mode, every {1}s)',
        config.remoteSweepMode,
        Math.round(config.remoteSweepIntervalMs / 1000)
      )
    );
  }

  private scheduleRemoteSweep(delayMs: number): void {
    if (!this.sweeper || this.disposed) {
      return;
    }
    this.clearSweepTimer();
    const delay = Math.max(0, delayMs);
    this.sweepDueAt = Date.now() + delay;
    this.sweepTimer = setTimeout(() => {
      this.sweepTimer = undefined;
      this.sweepDueAt = 0;
      void this.runRemoteSweep();
    }, delay);
  }

  /** Brings a due sweep forward when the window/view becomes active again. */
  private maybeRunRemoteSweep(): void {
    if (!this.sweeper || this.sweepRunning || this.disposed) {
      return;
    }
    if (Date.now() >= this.sweepDueAt) {
      this.scheduleRemoteSweep(500);
    }
  }

  private async runRemoteSweep(): Promise<void> {
    const config = this.config;
    const sweeper = this.sweeper;
    if (!sweeper || !config?.remoteSweepEnabled || this.disposed) {
      return;
    }
    if (
      this.sweepRunning ||
      this.scanSource ||
      this.watchPauseDepth > 0 ||
      this.busyOperations > 0 ||
      !this.windowFocused ||
      !this.treeView.visible
    ) {
      this.scheduleRemoteSweep(REMOTE_SWEEP_RETRY_MS);
      return;
    }

    this.sweepRunning = true;
    const source = new vscode.CancellationTokenSource();
    this.sweepSource = source;
    let nextDelay = config.remoteSweepIntervalMs;

    try {
      const result = await sweeper.run(source.token);
      if (this.disposed || this.sweeper !== sweeper || source.token.isCancellationRequested) {
        return;
      }
      this.logger.info(
        t(
          'Remote sweep: {0} changes, {1} directories, {2} requests, {3}ms',
          result.changed.length,
          result.directories,
          result.rtts,
          result.durationMs
        )
      );
      if (result.overflow) {
        this.logger.warn(
          t(
            'Remote sweep index exceeded {0} entries; disabling remote sweep',
            config.remoteSweepMaxIndexEntries
          )
        );
        this.stopRemoteSweep();
        return;
      }
      if (result.changed.length > 0) {
        this.sweepBackoffMs = config.remoteSweepIntervalMs;
        if (result.changed.length >= REMOTE_SWEEP_STORM_THRESHOLD) {
          this.logger.info(
            t('Large remote change ({0} paths); running a full scan', result.changed.length)
          );
          void this.refresh(false);
          return;
        }
        await this.applyRemoteChanges(result.changed, source.token);
      } else if (result.complete) {
        this.sweepBackoffMs = Math.min(
          Math.max(this.sweepBackoffMs * 2, config.remoteSweepIntervalMs),
          REMOTE_SWEEP_MAX_INTERVAL_MS
        );
      }
      nextDelay = result.complete
        ? Math.max(this.sweepBackoffMs, config.remoteSweepIntervalMs)
        : REMOTE_SWEEP_CONTINUE_MS;
    } catch (err) {
      if (!isCancelledError(err)) {
        this.logger.warn(t('Remote sweep failed: {0}', errorMessage(err)));
      }
      nextDelay = config.remoteSweepIntervalMs;
    } finally {
      source.dispose();
      if (this.sweepSource === source) {
        this.sweepSource = undefined;
      }
      this.sweepRunning = false;
    }

    if (!this.disposed && this.sweeper === sweeper) {
      this.scheduleRemoteSweep(nextDelay);
    }
  }

  private async applyRemoteChanges(
    paths: readonly string[],
    token: vscode.CancellationToken
  ): Promise<void> {
    const index = this.index;
    if (!index || this.disposed) {
      return;
    }
    try {
      await index.reconcile(paths, token);
    } catch (err) {
      if (!isCancelledError(err)) {
        this.logger.warn(t('Remote sweep failed: {0}', errorMessage(err)));
      }
    }
  }

  private stopRemoteSweep(): void {
    this.clearSweepTimer();
    this.sweepSource?.cancel();
    this.sweepSource?.dispose();
    this.sweepSource = undefined;
    this.sweeper = undefined;
    this.sweepDueAt = 0;
    this.sweepBackoffMs = 0;
    this.sweepRunning = false;
  }

  private clearSweepTimer(): void {
    if (this.sweepTimer) {
      clearTimeout(this.sweepTimer);
      this.sweepTimer = undefined;
    }
  }

  private handleScanError(err: unknown, interactive: boolean): void {
    const message = errorMessage(err);
    const isConfig = err instanceof ConfigError;
    const hint = err instanceof ConfigError ? err.hint : undefined;
    this.logger.error(t('Scan failed'), err);
    this.treeView.message = undefined;
    this.tree.setMessage(
      new MessageItem(
        isConfig ? t('Remote Not Configured') : t('Remote Scan Failed'),
        message,
        isConfig ? 'plug' : 'error',
        hint ? `${message}\n\n${hint}` : message,
        isConfig ? 'visualRemoteDiff.openConfig' : 'visualRemoteDiff.showOutput'
      )
    );
    this.setStatus(isConfig ? '$(plug) Remote Diff' : '$(alert) Remote Diff', message);
    if (!interactive) {
      return;
    }
    const openConfigLabel = t('Open Config');
    const showLogLabel = t('Show Log');
    const action = isConfig ? openConfigLabel : showLogLabel;
    void vscode.window.showErrorMessage(t('Remote Diff: {0}', message), action).then((choice) => {
      if (choice === openConfigLabel) {
        void this.openConfig();
      } else if (choice === showLogLabel) {
        this.logger.show();
      }
    });
  }

  private setStatus(text: string, tooltip: string): void {
    if (this.disposed) {
      return;
    }
    this.statusBar.text = text;
    this.statusBar.tooltip = tooltip;
  }

  private updateStatusForEntries(): void {
    const entries = this.entries;
    const count = entries.length;
    const live = this.watcher ? `\n${t('Live watch enabled')}` : '';
    if (count === 0) {
      this.setStatus('$(check) Remote Diff', t('Local and remote match.\n{0}', this.lastSummary) + live);
    } else {
      let modified = 0;
      let localOnly = 0;
      let remoteOnly = 0;
      for (const entry of entries) {
        if (entry.status === 'modified') {
          modified++;
        } else if (entry.status === 'localOnly') {
          localOnly++;
        } else {
          remoteOnly++;
        }
      }
      this.setStatus(
        `$(diff) Remote Diff: ${count}`,
        t(
          '{0} diffs (modified {1}, local-only {2}, remote-only {3})\n{4}',
          count,
          modified,
          localOnly,
          remoteOnly,
          this.lastSummary
        ) + live
      );
    }
  }

  private requireConfig(): ResolvedConfig {
    if (!this.config) {
      throw new ConfigError(t('No scan results yet. Refresh first.'));
    }
    return this.config;
  }

  private requireClient(): RemoteClient {
    if (!this.client) {
      throw new ConfigError(t('Not connected to remote. Refresh first.'));
    }
    return this.client;
  }

  private async ensureRemoteRoot(): Promise<string> {
    const config = this.requireConfig();
    if (!this.remoteRoot) {
      this.remoteRoot = await this.requireClient().resolveRoot(config.connection.remotePath);
    }
    return this.remoteRoot;
  }

  private localPath(config: ResolvedConfig, relPath: string): string {
    return path.join(config.workspaceFolder.uri.fsPath, ...relPath.split('/'));
  }

  /** Loader used by the virtual document provider. */
  async getRemoteText(relPath: string): Promise<string> {
    const cached = this.remoteTextCache.get(relPath);
    if (cached !== undefined) {
      return cached;
    }
    try {
      const root = await this.ensureRemoteRoot();
      const buffer = await this.requireClient().readFileBuffer(joinRemote(root, relPath));
      const text = buffer.toString('utf8');
      this.storeRemoteText(relPath, text);
      return text;
    } catch (err) {
      this.logger.error(t('Failed to read remote file: {0}', relPath), err);
      throw new Error(t('Cannot read remote file {0}: {1}', relPath, errorMessage(err)));
    }
  }

  private storeRemoteText(relPath: string, text: string): void {
    this.remoteTextCache.delete(relPath);
    this.remoteTextCache.set(relPath, text);
    let totalBytes = 0;
    for (const value of this.remoteTextCache.values()) {
      totalBytes += value.length * 2;
    }
    while (totalBytes > REMOTE_TEXT_CACHE_BYTES && this.remoteTextCache.size > 1) {
      const oldest = this.remoteTextCache.keys().next().value as string | undefined;
      if (oldest === undefined) {
        break;
      }
      const removed = this.remoteTextCache.get(oldest);
      this.remoteTextCache.delete(oldest);
      totalBytes -= (removed?.length ?? 0) * 2;
    }
  }

  async openDiff(item: FileItem): Promise<void> {
    let entry = item.entry;
    try {
      const config = this.requireConfig();
      // Cheap tier: re-check just this path so an open diff reflects the
      // current remote state without waiting for the next focus pass.
      const index = this.index;
      const token = this.watchSource?.token;
      if (index && token && !token.isCancellationRequested) {
        try {
          await index.refreshPaths([entry.relPath], token);
        } catch {
          /* best effort; the cached entry is still usable */
        }
        entry = index.get(entry.relPath) ?? entry;
      }
      const needsRemote = entry.status !== 'localOnly';
      const needsLocal = entry.status !== 'remoteOnly';

      if (needsRemote) {
        if ((entry.remoteSize ?? 0) > LARGE_REMOTE_FILE) {
          await this.offerLargeRemoteFile(item);
          return;
        }
        const root = await this.ensureRemoteRoot();
        const remoteAbsolute = joinRemote(root, entry.relPath);
        const buffer = await this.requireClient().readFileBuffer(remoteAbsolute);
        if (looksBinary(buffer)) {
          await this.offerBinaryActions(item);
          return;
        }
        this.storeRemoteText(entry.relPath, buffer.toString('utf8'));
      }

      if (needsLocal) {
        const head = await readFirstBytes(this.localPath(config, entry.relPath), 8192);
        if (head && looksBinary(head)) {
          await this.offerBinaryActions(item);
          return;
        }
      }

      const localUri = needsLocal
        ? vscode.Uri.joinPath(config.workspaceFolder.uri, ...entry.relPath.split('/'))
        : RemoteContentProvider.emptyUri(entry.relPath);
      const remoteUri = needsRemote
        ? RemoteContentProvider.remoteUri(entry.relPath)
        : RemoteContentProvider.emptyUri(entry.relPath);
      const title = t('{0} ({1}) — Remote ↔ Local', entry.relPath, statusLabel(entry.status));
      await vscode.commands.executeCommand('vscode.diff', remoteUri, localUri, title, {
        preview: true,
      });
    } catch (err) {
      this.reportActionError(t('Failed to open diff'), err);
    }
  }

  private async offerLargeRemoteFile(item: FileItem): Promise<void> {
    const entry = item.entry;
    const downloadAction = t('Download to Local');
    const actions = entry.status === 'localOnly' ? [] : [downloadAction];
    const choice = await vscode.window.showWarningMessage(
      t('"{0}" is too large on remote ({1}) to open in the editor.', entry.relPath, formatBytes(entry.remoteSize)),
      ...actions
    );
    if (choice === downloadAction) {
      await this.download(item);
    }
  }

  private async offerBinaryActions(item: FileItem): Promise<void> {
    const entry = item.entry;
    const uploadAction = t('Upload to Remote');
    const downloadAction = t('Download to Local');
    const actions: string[] = [];
    if (entry.status !== 'remoteOnly') {
      actions.push(uploadAction);
    }
    if (entry.status !== 'localOnly') {
      actions.push(downloadAction);
    }
    const choice = await vscode.window.showWarningMessage(
      t('"{0}" appears to be binary and cannot be diffed as text.', entry.relPath),
      ...actions
    );
    if (choice === uploadAction) {
      await this.upload(item);
    } else if (choice === downloadAction) {
      await this.download(item);
    }
  }

  async upload(item: FileItem | FolderItem): Promise<void> {
    this.busyOperations++;
    try {
      await this.uploadItem(item);
    } finally {
      this.busyOperations--;
    }
  }

  private async uploadItem(item: FileItem | FolderItem): Promise<void> {
    if (item instanceof FolderItem) {
      await this.uploadFolder(item);
      return;
    }
    const entry = item.entry;
    try {
      const config = this.requireConfig();
      if (entry.status === 'remoteOnly') {
        void vscode.window.showInformationMessage(t('File does not exist locally. Use "Download to Local" instead.'));
        return;
      }
      const localAbsolute = this.localPath(config, entry.relPath);
      const root = await this.ensureRemoteRoot();
      const remoteAbsolute = joinRemote(root, entry.relPath);
      const confirmed = await this.confirmOverwrite(
        'upload',
        t('Overwrite remote file with local?\n\n{0}\n→ {1}', entry.relPath, remoteAbsolute),
        t('Upload')
      );
      if (!confirmed) {
        return;
      }
      const localStat = await fs.promises.stat(localAbsolute);
      const client = this.requireClient();
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: t('Remote Diff: Uploading {0}', entry.relPath),
          cancellable: false,
        },
        async () => {
          const data = await fs.promises.readFile(localAbsolute);
          await client.writeFile(remoteAbsolute, data);
          await client.utimes(remoteAbsolute, localStat.mtimeMs);
        }
      );
      this.remoteTextCache.delete(entry.relPath);
      this.invalidateRemoteDocument?.(entry.relPath);
      this.removeEntry(entry.relPath);
      this.logger.info(t('Uploaded {0} → {1}', entry.relPath, remoteAbsolute));
      void vscode.window.setStatusBarMessage(t('Uploaded: {0}', entry.relPath), 3000);
    } catch (err) {
      this.reportActionError(t('Upload failed'), err);
    }
  }

  async download(item: FileItem | FolderItem): Promise<void> {
    this.busyOperations++;
    try {
      await this.downloadItem(item);
    } finally {
      this.busyOperations--;
    }
  }

  private async downloadItem(item: FileItem | FolderItem): Promise<void> {
    if (item instanceof FolderItem) {
      await this.downloadFolder(item);
      return;
    }
    const entry = item.entry;
    try {
      const config = this.requireConfig();
      if (entry.status === 'localOnly') {
        void vscode.window.showInformationMessage(t('File does not exist on remote. Use "Upload to Remote" instead.'));
        return;
      }
      const localAbsolute = this.localPath(config, entry.relPath);
      const root = await this.ensureRemoteRoot();
      const remoteAbsolute = joinRemote(root, entry.relPath);
      const confirmed = await this.confirmOverwrite(
        'download',
        t('Overwrite local file with remote?\n\n{0}\n→ {1}', remoteAbsolute, entry.relPath),
        t('Download')
      );
      if (!confirmed) {
        return;
      }
      let cancelled = false;
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: t('Remote Diff: Downloading {0}', entry.relPath),
          cancellable: true,
        },
        async (progress, token) => {
          const client = this.requireClient();
          const buffer = await client.readFileBuffer(remoteAbsolute, token);
          if (token.isCancellationRequested) {
            cancelled = true;
            return;
          }
          progress.report({ message: t('Writing local file…') });
          await fs.promises.mkdir(path.dirname(localAbsolute), { recursive: true });
          this.watcher?.markSelfWrite(entry.relPath);
          await fs.promises.writeFile(localAbsolute, buffer);
          if (entry.remoteMtime !== undefined) {
            try {
              await fs.promises.utimes(localAbsolute, new Date(), new Date(entry.remoteMtime));
            } catch {
              /* best effort */
            }
          }
          this.watcher?.markSelfWrite(entry.relPath, 800);
        }
      );
      if (cancelled) {
        this.logger.info(t('Download cancelled: {0}', entry.relPath));
        return;
      }
      this.remoteTextCache.delete(entry.relPath);
      this.removeEntry(entry.relPath);
      this.logger.info(t('Downloaded {0} → {1}', remoteAbsolute, entry.relPath));
      void vscode.window.setStatusBarMessage(t('Downloaded: {0}', entry.relPath), 3000);
    } catch (err) {
      if (isCancelledError(err)) {
        this.logger.info(t('Download cancelled'));
        return;
      }
      this.reportActionError(t('Download failed'), err);
    }
  }

  /**
   * Deletes the remote copy of a file that no longer exists locally.
   * Always asks for confirmation, so accidental deletion needs an extra click.
   */
  async deleteRemote(item: FileItem): Promise<void> {
    this.busyOperations++;
    try {
      await this.deleteRemoteItem(item);
    } finally {
      this.busyOperations--;
    }
  }

  private async deleteRemoteItem(item: FileItem): Promise<void> {
    const entry = item.entry;
    try {
      if (entry.status !== 'remoteOnly') {
        void vscode.window.showInformationMessage(
          t('Only files missing locally can be deleted from remote.')
        );
        return;
      }
      this.requireConfig();
      const root = await this.ensureRemoteRoot();
      const remoteAbsolute = joinRemote(root, entry.relPath);
      const confirmed = await this.confirmOverwrite(
        'delete',
        t('Delete remote file?\n\n{0}\n\nThis cannot be undone.', remoteAbsolute),
        t('Delete Remote')
      );
      if (!confirmed) {
        return;
      }
      const client = this.requireClient();
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: t('Remote Diff: Deleting {0}', entry.relPath),
          cancellable: false,
        },
        async () => {
          await client.deleteFile(remoteAbsolute);
        }
      );
      this.remoteTextCache.delete(entry.relPath);
      this.invalidateRemoteDocument?.(entry.relPath);
      this.removeEntry(entry.relPath);
      this.logger.info(t('Deleted remote file: {0}', remoteAbsolute));
      void vscode.window.setStatusBarMessage(t('Deleted: {0}', entry.relPath), 3000);
    } catch (err) {
      this.reportActionError(t('Delete failed'), err);
    }
  }

  /**
   * Asks for overwrite confirmation unless the user chose `SKIP_CONFIRM_LABEL`.
   * The suppression is per direction and stored on this controller instance, so
   * it only lasts for the current VS Code window; new windows prompt again.
   */
  private async confirmOverwrite(
    direction: ConfirmDirection,
    message: string,
    confirmLabel: string
  ): Promise<boolean> {
    const wasSuppressed = this.overwriteConfirmation.suppressedFor(direction);
    const confirmed = await this.overwriteConfirmation.confirm(
      direction,
      message,
      confirmLabel,
      (text, okLabel, skipLabel) =>
        Promise.resolve(
          vscode.window.showWarningMessage(text, { modal: true }, okLabel, skipLabel)
        )
    );
    const isSuppressed = this.overwriteConfirmation.suppressedFor(direction);
    if (!wasSuppressed && isSuppressed) {
      this.logger.info(
        direction === 'upload'
          ? t('Upload confirmation suppressed for this window.')
          : direction === 'download'
            ? t('Download confirmation suppressed for this window.')
            : t('Delete confirmation suppressed for this window.')
      );
    } else if (wasSuppressed) {
      this.logger.info(
        direction === 'upload'
          ? t('Skipped upload confirmation in this window.')
          : direction === 'download'
            ? t('Skipped download confirmation in this window.')
            : t('Skipped delete confirmation in this window.')
      );
    }
    return confirmed;
  }

  private folderLabel(folder: FolderItem): string {
    return folder.model.relPath ? `${folder.model.relPath}/` : `${folder.model.name}/`;
  }

  /** Uploads every local-only / modified file below a folder (including itself). */
  private async uploadFolder(folder: FolderItem): Promise<void> {
    const label = this.folderLabel(folder);
    const candidates = entriesUnderFolder(this.entries, folder.model.relPath).filter(
      (entry) => entry.status !== 'remoteOnly'
    );
    if (candidates.length === 0) {
      void vscode.window.showInformationMessage(t('No local files to upload in "{0}".', label));
      return;
    }
    try {
      const config = this.requireConfig();
      const root = await this.ensureRemoteRoot();
      const confirmed = await this.confirmOverwrite(
        'upload',
        t(
          'Overwrite remote files with local?\n\n{0} differing files under {1} will be uploaded.',
          candidates.length,
          label
        ),
        t('Upload')
      );
      if (!confirmed) {
        return;
      }
      const failures: string[] = [];
      const uploadedPaths: string[] = [];
      let uploaded = 0;
      let cancelled = false;
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: t('Remote Diff: Uploading {0}', label),
          cancellable: true,
        },
        async (progress, token) => {
          const client = this.requireClient();
          try {
            await mapLimit(
              candidates,
              4,
              async (entry) => {
                try {
                  const localAbsolute = this.localPath(config, entry.relPath);
                  const remoteAbsolute = joinRemote(root, entry.relPath);
                  const stat = await fs.promises.stat(localAbsolute);
                  const data = await fs.promises.readFile(localAbsolute);
                  await client.writeFile(remoteAbsolute, data, token);
                  try {
                    await client.utimes(remoteAbsolute, stat.mtimeMs);
                  } catch {
                    /* best effort */
                  }
                  uploaded++;
                  uploadedPaths.push(entry.relPath);
                  this.remoteTextCache.delete(entry.relPath);
                  this.invalidateRemoteDocument?.(entry.relPath);
                  progress.report({
                    message: `${uploaded}/${candidates.length} ${entry.relPath}`,
                  });
                } catch (err) {
                  if (isCancelledError(err)) {
                    throw err;
                  }
                  failures.push(`${entry.relPath}: ${errorMessage(err)}`);
                }
              },
              token
            );
          } catch (err) {
            if (isCancelledError(err)) {
              cancelled = true;
              return;
            }
            throw err;
          }
        }
      );
      this.logger.info(t('Folder upload: {0}, {1}/{2} succeeded', label, uploaded, candidates.length));
      void vscode.window.setStatusBarMessage(
        cancelled ? t('Upload cancelled: {0} files', uploaded) : t('Upload complete: {0} files', uploaded),
        4000
      );
      if (failures.length > 0) {
        this.reportFolderFailures('upload', failures);
      }
      this.removeEntries(uploadedPaths);
    } catch (err) {
      this.reportActionError(t('Folder upload failed'), err);
    }
  }

  /** Downloads every remote-only / modified file below a folder (including itself). */
  private async downloadFolder(folder: FolderItem): Promise<void> {
    const label = this.folderLabel(folder);
    const candidates = entriesUnderFolder(this.entries, folder.model.relPath).filter(
      (entry) => entry.status !== 'localOnly'
    );
    if (candidates.length === 0) {
      void vscode.window.showInformationMessage(t('No remote files to download in "{0}".', label));
      return;
    }
    try {
      const config = this.requireConfig();
      const root = await this.ensureRemoteRoot();
      const confirmed = await this.confirmOverwrite(
        'download',
        t(
          'Overwrite local files with remote?\n\n{0} differing files under {1} will be downloaded.',
          candidates.length,
          label
        ),
        t('Download')
      );
      if (!confirmed) {
        return;
      }
      const failures: string[] = [];
      const downloadedPaths: string[] = [];
      let downloaded = 0;
      let cancelled = false;
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: t('Remote Diff: Downloading {0}', label),
          cancellable: true,
        },
        async (progress, token) => {
          const client = this.requireClient();
          try {
            await mapLimit(
              candidates,
              4,
              async (entry) => {
                try {
                  const localAbsolute = this.localPath(config, entry.relPath);
                  const remoteAbsolute = joinRemote(root, entry.relPath);
                  const buffer = await client.readFileBuffer(remoteAbsolute, token);
                  await fs.promises.mkdir(path.dirname(localAbsolute), { recursive: true });
                  this.watcher?.markSelfWrite(entry.relPath);
                  await fs.promises.writeFile(localAbsolute, buffer);
                  if (entry.remoteMtime !== undefined) {
                    try {
                      await fs.promises.utimes(
                        localAbsolute,
                        new Date(),
                        new Date(entry.remoteMtime)
                      );
                    } catch {
                      /* best effort */
                    }
                  }
                  this.watcher?.markSelfWrite(entry.relPath, 800);
                  downloaded++;
                  downloadedPaths.push(entry.relPath);
                  this.remoteTextCache.delete(entry.relPath);
                  progress.report({
                    message: `${downloaded}/${candidates.length} ${entry.relPath}`,
                  });
                } catch (err) {
                  if (isCancelledError(err)) {
                    throw err;
                  }
                  failures.push(`${entry.relPath}: ${errorMessage(err)}`);
                }
              },
              token
            );
          } catch (err) {
            if (isCancelledError(err)) {
              cancelled = true;
              return;
            }
            throw err;
          }
        }
      );
      this.logger.info(t('Folder download: {0}, {1}/{2} succeeded', label, downloaded, candidates.length));
      void vscode.window.setStatusBarMessage(
        cancelled ? t('Download cancelled: {0} files', downloaded) : t('Download complete: {0} files', downloaded),
        4000
      );
      if (failures.length > 0) {
        this.reportFolderFailures('download', failures);
      }
      this.removeEntries(downloadedPaths);
    } catch (err) {
      this.reportActionError(t('Folder download failed'), err);
    }
  }

  private reportFolderFailures(direction: OverwriteDirection, failures: readonly string[]): void {
    const sample = failures
      .slice(0, 5)
      .map((item) => `· ${item}`)
      .join('\n');
    const more = failures.length > 5 ? `\n${t('…and {0} more failed', failures.length - 5)}` : '';
    const joined = failures.join('\n');
    this.logger.warn(
      direction === 'upload'
        ? t('Folder upload failed for {0} files:\n{1}', failures.length, joined)
        : t('Folder download failed for {0} files:\n{1}', failures.length, joined)
    );
    const summary =
      direction === 'upload'
        ? t('Remote Diff: {0} files failed to upload.\n{1}{2}', failures.length, sample, more)
        : t('Remote Diff: {0} files failed to download.\n{1}{2}', failures.length, sample, more);
    const showLogLabel = t('Show Log');
    void vscode.window
      .showWarningMessage(summary, showLogLabel)
      .then((choice) => {
        if (choice === showLogLabel) {
          this.logger.show();
        }
      });
  }

  async copyRemotePath(item: FileItem): Promise<void> {
    try {
      if (item.entry.status === 'localOnly') {
        void vscode.window.showInformationMessage(t('This file exists locally only and has no remote path.'));
        return;
      }
      const root = await this.ensureRemoteRoot();
      const remotePath = joinRemote(root, item.entry.relPath);
      await vscode.env.clipboard.writeText(remotePath);
      void vscode.window.setStatusBarMessage(t('Copied remote path: {0}', remotePath), 3000);
    } catch (err) {
      this.reportActionError(t('Failed to copy remote path'), err);
    }
  }

  async openLocalFile(item: FileItem): Promise<void> {
    try {
      const config = this.requireConfig();
      if (item.entry.status === 'remoteOnly') {
        void vscode.window.showInformationMessage(t('File does not exist locally. Download it first.'));
        return;
      }
      const uri = vscode.Uri.file(this.localPath(config, item.entry.relPath));
      await vscode.window.showTextDocument(uri, { preview: true });
    } catch (err) {
      this.reportActionError(t('Failed to open local file'), err);
    }
  }

  async openRemoteTerminal(): Promise<void> {
    try {
      if (!this.config || !this.client) {
        const config = await resolveConfig();
        this.applyConfig(config);
      }
      const config = this.requireConfig();
      const remoteRoot = this.remoteRoot ?? (await this.ensureRemoteRoot());
      let terminal: vscode.Terminal | undefined;
      const pty = new RemoteTerminal({
        config: config.connection,
        remoteRoot,
        logger: this.logger,
        onClosed: () => {
          if (terminal) {
            this.terminals.delete(terminal);
          }
        },
      });
      const name = t('Remote: {0}', config.workspaceFolder.name || config.connection.host);
      terminal = vscode.window.createTerminal({
        name,
        pty,
        iconPath: new vscode.ThemeIcon('terminal'),
      });
      this.terminals.add(terminal);
      terminal.show(false);
    } catch (err) {
      this.reportActionError(t('Failed to open remote terminal'), err);
    }
  }

  async openConfig(): Promise<void> {
    try {
      if (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0) {
        const openFolderLabel = t('Open Folder');
        const openSettingsLabel = t('Open Settings');
        const choice = await vscode.window.showWarningMessage(
          t('Open a folder first to create .vscode/sftp.json.'),
          openFolderLabel,
          openSettingsLabel
        );
        if (choice === openFolderLabel) {
          await vscode.commands.executeCommand('vscode.openFolder');
        } else if (choice === openSettingsLabel) {
          await vscode.commands.executeCommand(
            'workbench.action.openSettings',
            'visualRemoteDiff.connection'
          );
        }
        return;
      }
      const target = await resolveConfigPathForEditing();
      const uri = vscode.Uri.file(target.path);
      if (!target.exists) {
        await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(target.path)));
        await vscode.workspace.fs.writeFile(uri, Buffer.from(sftpJsonTemplate(), 'utf8'));
      }
      const document = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(document, { preview: false });
      if (!target.exists) {
        void vscode.window.showInformationMessage(
          t('Created sftp.json template. Fill in host, username, and remotePath, then click Refresh.')
        );
      }
    } catch (err) {
      this.reportActionError(t('Failed to open config'), err);
    }
  }

  onConfigChanged(): void {
    // Invalidate any in-flight scan so its result (computed with the old
    // configuration) is never applied.
    const hadEntries = this.entries.length > 0;
    this.scanSeq++;
    this.scanSource?.cancel();
    this.scanSource = undefined;
    this.stopWatching();
    this.stopRemoteSweep();
    this.index?.dispose();
    this.index = undefined;
    this.client?.dispose();
    this.client = undefined;
    this.clientKey = '';
    this.remoteRoot = undefined;
    this.remoteTextCache.clear();
    if (this.disposed) {
      return;
    }
    if (!hadEntries) {
      this.tree.setMessage(
        new MessageItem(
          t('Config Changed'),
          t('Please refresh'),
          'refresh',
          t('Remote Diff config changed. Click to refresh.'),
          'visualRemoteDiff.refresh'
        )
      );
    }
    this.setStatus('$(refresh) Remote Diff', t('Config changed. Please refresh.'));
    if (hadEntries) {
      this.treeView.message = t('Config changed. Please refresh.');
    }
  }

  /** Removes freshly synced files locally instead of re-scanning the whole tree. */
  private removeEntries(relPaths: readonly string[]): void {
    if (relPaths.length === 0) {
      return;
    }
    this.index?.remove(relPaths);
    if (!this.index) {
      this.tree.setResult([], this.lastSummary);
      this.updateStatusForEntries();
    }
  }

  private removeEntry(relPath: string): void {
    this.removeEntries([relPath]);
  }

  private reportActionError(prefix: string, err: unknown): void {
    const message = `${prefix}: ${errorMessage(err)}`;
    this.logger.error(prefix, err);
    const showLogLabel = t('Show Log');
    void vscode.window.showErrorMessage(t('Remote Diff: {0}', message), showLogLabel).then((choice) => {
      if (choice === showLogLabel) {
        this.logger.show();
      }
    });
  }

  dispose(): void {
    this.disposed = true;
    this.stopWatching();
    this.stopRemoteSweep();
    this.index?.dispose();
    this.index = undefined;
    this.scanSource?.cancel();
    this.scanSource?.dispose();
    this.client?.dispose();
    this.client = undefined;
    this.remoteTextCache.clear();
    for (const terminal of this.terminals) {
      terminal.dispose();
    }
    this.terminals.clear();
    for (const listener of this.listeners) {
      listener.dispose();
    }
    this.listeners.length = 0;
  }
}
