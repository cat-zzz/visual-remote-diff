import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigError, resolveConfig, resolveConfigPathForEditing, sftpJsonTemplate } from './config';
import { OverwriteConfirmation, type OverwriteDirection } from './confirm';
import { RemoteContentProvider } from './contentProvider';
import { t } from './i18n';
import { RemoteDiffScanner } from './scanner';
import { RemoteClient } from './ssh/remoteClient';
import { entriesUnderFolder } from './treeModel';
import {
  DiffTreeDataProvider,
  FileItem,
  FolderItem,
  MessageItem,
  statusLabel,
  type DiffTreeNode,
} from './tree';
import type { DiffEntry, ResolvedConfig, ScanResult } from './types';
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

/**
 * Owns the remote session, the scan lifecycle and the tree/editor commands.
 */
export class RemoteDiffController implements vscode.Disposable {
  private config?: ResolvedConfig;
  private client?: RemoteClient;
  private clientKey = '';
  private remoteRoot?: string;
  private entries: DiffEntry[] = [];
  private lastSummary = '';
  private scanSeq = 0;
  private scanSource?: vscode.CancellationTokenSource;
  private readonly remoteTextCache = new Map<string, string>();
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
    this.entries = result.entries;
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
    const count = this.entries.length;
    if (count === 0) {
      this.setStatus('$(check) Remote Diff', t('Local and remote match.\n{0}', this.lastSummary));
    } else {
      const modified = this.entries.filter((entry) => entry.status === 'modified').length;
      const localOnly = this.entries.filter((entry) => entry.status === 'localOnly').length;
      const remoteOnly = this.entries.filter((entry) => entry.status === 'remoteOnly').length;
      this.setStatus(
        `$(diff) Remote Diff: ${count}`,
        t(
          '{0} diffs (modified {1}, local-only {2}, remote-only {3})\n{4}',
          count,
          modified,
          localOnly,
          remoteOnly,
          this.lastSummary
        )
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
    const entry = item.entry;
    try {
      const config = this.requireConfig();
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
        t('Overwrite Remote')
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
        t('Overwrite Local')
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
          await fs.promises.writeFile(localAbsolute, buffer);
          if (entry.remoteMtime !== undefined) {
            try {
              await fs.promises.utimes(localAbsolute, new Date(), new Date(entry.remoteMtime));
            } catch {
              /* best effort */
            }
          }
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
   * Asks for overwrite confirmation unless the user chose `SKIP_CONFIRM_LABEL`.
   * The suppression is per direction and stored on this controller instance, so
   * it only lasts for the current VS Code window; new windows prompt again.
   */
  private async confirmOverwrite(
    direction: OverwriteDirection,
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
          : t('Download confirmation suppressed for this window.')
      );
    } else if (wasSuppressed) {
      this.logger.info(
        direction === 'upload'
          ? t('Skipped upload confirmation in this window.')
          : t('Skipped download confirmation in this window.')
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
        t('Overwrite Remote')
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
        t('Overwrite Local')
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
    this.scanSeq++;
    this.scanSource?.cancel();
    this.scanSource = undefined;
    this.client?.dispose();
    this.client = undefined;
    this.clientKey = '';
    this.remoteRoot = undefined;
    this.remoteTextCache.clear();
    if (this.disposed) {
      return;
    }
    if (this.entries.length === 0) {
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
    if (this.entries.length > 0) {
      this.treeView.message = t('Config changed. Please refresh.');
    }
  }

  /** Removes freshly synced files locally instead of re-scanning the whole tree. */
  private removeEntries(relPaths: readonly string[]): void {
    if (relPaths.length === 0) {
      return;
    }
    const removed = new Set(relPaths);
    this.entries = this.entries.filter((entry) => !removed.has(entry.relPath));
    this.tree.setResult(this.entries, this.lastSummary);
    this.updateStatusForEntries();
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
    this.scanSource?.cancel();
    this.scanSource?.dispose();
    this.client?.dispose();
    this.client = undefined;
    this.remoteTextCache.clear();
  }
}
